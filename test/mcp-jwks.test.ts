import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createKeyStore } from "../src/mcp/jwks.ts";

const MARKER = "MARKER-3b8d";
const URL_ = "https://test-team.cloudflareaccess.com/cdn-cgi/access/certs";
const HOUR = 3_600_000;
const STALE_MS = 48 * HOUR;

function b64(n: number): string {
  return Buffer.alloc(n, 7).toString("base64url");
}

/** A syntactically valid RSA public JWK (no verification happens here). */
function jwk(kid: string, over: Record<string, unknown> = {}) {
  return { kty: "RSA", kid, n: b64(256), e: "AQAB", ...over };
}

function jsonResponse(keys: unknown[], status = 200): Response {
  return new Response(JSON.stringify({ keys }), { status });
}

type FetchImpl = (url: unknown, init?: RequestInit) => Promise<Response>;

interface Setup {
  calls: Array<{ url: unknown; init: RequestInit | undefined }>;
  events: string[];
  clock: { t: number };
  setFetch(fn: FetchImpl): void;
  store: ReturnType<typeof createKeyStore>;
}

function setup(
  first: FetchImpl = async () => jsonResponse([jwk("k1")]),
): Setup {
  const calls: Setup["calls"] = [];
  const events: string[] = [];
  const clock = { t: 1_000_000_000 };
  let impl = first;
  const f = ((url: unknown, init?: RequestInit) => {
    calls.push({ url, init });
    return impl(url, init);
  }) as typeof fetch;
  const store = createKeyStore({
    url: URL_,
    fetch: f,
    now: () => clock.t,
    onLifecycle: (code) => events.push(code),
  });
  return {
    calls,
    events,
    clock,
    setFetch(fn) {
      impl = fn;
    },
    store,
  };
}

async function loadFails(s: Setup): Promise<Error & { code?: string }> {
  try {
    await s.store.load();
  } catch (e) {
    return e as Error & { code?: string };
  }
  assert.fail("load() should have rejected");
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

const failing: FetchImpl = async () => new Response("", { status: 500 });

describe("fetch rules", () => {
  it("passes exactly the built URL, redirect error and an abort signal", async () => {
    const s = setup();
    await s.store.load();
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0]?.url, URL_);
    assert.equal(s.calls[0]?.init?.redirect, "error");
    assert.ok(s.calls[0]?.init?.signal instanceof AbortSignal);
    assert.equal(s.store.has("k1"), true);
    assert.equal(s.store.isStale(), false);
  });

  it("refuses a URL that is not https without calling fetch", async () => {
    for (const url of [
      "http://test-team.cloudflareaccess.com/cdn-cgi/access/certs",
      "ftp://x/y",
      "not a url",
    ]) {
      const calls: unknown[] = [];
      const store = createKeyStore({
        url,
        fetch: (async (u: unknown) => {
          calls.push(u);
          return jsonResponse([jwk("k1")]);
        }) as typeof fetch,
        now: () => 1,
        onLifecycle: () => {},
      });
      await assert.rejects(store.load(), { code: "jwks.load_failed" });
      assert.equal(calls.length, 0);
    }
  });

  it("a rejected fetch (a redirect with redirect error) is a failed fetch", async () => {
    const s = setup(async () => {
      throw new TypeError(`fetch failed ${MARKER}`);
    });
    const e = await loadFails(s);
    assert.equal(e.code, "jwks.load_failed");
    assert.equal(e.message, "jwks.load_failed");
  });

  it("a fetch that throws synchronously is a failed fetch", async () => {
    const s = setup(() => {
      throw new Error(MARKER);
    });
    const e = await loadFails(s);
    assert.equal(e.code, "jwks.load_failed");
    assert.equal(e.message.includes(MARKER), false);
  });

  for (const status of [301, 302, 304, 400, 403, 404, 500, 503]) {
    it(`status ${status} is a failed fetch`, async () => {
      const s = setup(async () => {
        const body =
          status === 304 ? null : JSON.stringify({ keys: [jwk("a")] });
        return new Response(body, { status });
      });
      await assert.rejects(s.store.load(), { code: "jwks.load_failed" });
      assert.equal(s.store.has("a"), false);
    });
  }

  it("a body over 64 KiB is a failed fetch and is not read past the cap", async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(16 * 1024).fill(32);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const s = setup(async () => new Response(stream, { status: 200 }));
    await assert.rejects(s.store.load(), { code: "jwks.load_failed" });
    assert.equal(cancelled, true);
    // 4 chunks reach 64 KiB exactly; the 5th passes the cap. The stream
    // runs ahead by its high-water mark, so allow a small margin.
    assert.ok(pulls <= 7, `pulls ${pulls}`);
  });

  it("a body of exactly 64 KiB is accepted, one byte more is not", async () => {
    const json = JSON.stringify({ keys: [jwk("fit")] });
    const exact = json + " ".repeat(65536 - json.length);
    assert.equal(exact.length, 65536);
    const ok = setup(async () => new Response(exact, { status: 200 }));
    await ok.store.load();
    assert.equal(ok.store.has("fit"), true);
    const over = setup(async () => new Response(`${exact} `, { status: 200 }));
    await assert.rejects(over.store.load(), { code: "jwks.load_failed" });
  });

  it("does not trust Content-Type", async () => {
    const s = setup(
      async () =>
        new Response(JSON.stringify({ keys: [jwk("a")] }), {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
    );
    await s.store.load();
    assert.equal(s.store.has("a"), true);
  });

  const bad: Array<[string, () => Response]> = [
    ["invalid JSON", () => new Response("{not json", { status: 200 })],
    ["empty body", () => new Response("", { status: 200 })],
    ["a JSON array", () => new Response("[]", { status: 200 })],
    ["JSON null", () => new Response("null", { status: 200 })],
    ["no keys member", () => new Response("{}", { status: 200 })],
    ["keys not an array", () => new Response('{"keys":{}}', { status: 200 })],
    ["empty keys", () => jsonResponse([])],
    [
      "only non-RSA keys",
      () =>
        jsonResponse([{ kty: "EC", kid: "a", x: "x", y: "y", crv: "P-256" }]),
    ],
    [
      "keys without kid",
      () => jsonResponse([{ kty: "RSA", n: b64(256), e: "AQAB" }]),
    ],
    ["empty kid", () => jsonResponse([jwk("")])],
    ["kid over 128 characters", () => jsonResponse([jwk("k".repeat(129))])],
    ["non-string kid", () => jsonResponse([jwk("a", { kid: 5 })])],
    ["use enc", () => jsonResponse([jwk("a", { use: "enc" })])],
    ["alg RS384", () => jsonResponse([jwk("a", { alg: "RS384" })])],
    ["n missing", () => jsonResponse([{ kty: "RSA", kid: "a", e: "AQAB" }])],
    ["e not a string", () => jsonResponse([jwk("a", { e: 65537 })])],
    ["keys that are not objects", () => jsonResponse([1, "a", null, []])],
  ];
  for (const [name, make] of bad) {
    it(`${name} is a failed fetch`, async () => {
      const s = setup(async () => make());
      await assert.rejects(s.store.load(), { code: "jwks.load_failed" });
      assert.equal(s.store.has("a"), false);
    });
  }

  it("a kid of 128 characters, use sig and alg RS256 are kept", async () => {
    const long = "k".repeat(128);
    const s = setup(async () =>
      jsonResponse([
        jwk(long),
        jwk("sig", { use: "sig" }),
        jwk("alg", { alg: "RS256" }),
      ]),
    );
    await s.store.load();
    assert.equal(s.store.has(long), true);
    assert.equal(s.store.has("sig"), true);
    assert.equal(s.store.has("alg"), true);
  });

  it("keeps only the allowlisted JWK members", async () => {
    const extras = {
      d: MARKER,
      key_ops: ["encrypt"],
      x5u: `https://${MARKER}.example.test/k`,
      x5c: [MARKER],
      extra: MARKER,
    };
    const s = setup(async () =>
      jsonResponse([
        jwk("plain", extras),
        jwk("full", { ...extras, alg: "RS256", use: "sig" }),
      ]),
    );
    await s.store.load();
    const set = s.store.keySet() as unknown as { jwks(): { keys: object[] } };
    const keys = set.jwks().keys as Array<Record<string, unknown>>;
    assert.equal(keys.length, 2);
    const allowed = new Set(["kty", "kid", "n", "e", "alg", "use"]);
    for (const k of keys) {
      for (const member of Object.keys(k)) assert.ok(allowed.has(member));
      for (const member of ["kty", "kid", "n", "e"]) assert.ok(member in k);
    }
    const plain = keys.find((k) => k.kid === "plain") as Record<
      string,
      unknown
    >;
    const full = keys.find((k) => k.kid === "full") as Record<string, unknown>;
    assert.deepEqual(Object.keys(plain).sort(), ["e", "kid", "kty", "n"]);
    assert.deepEqual(Object.keys(full).sort(), [
      "alg",
      "e",
      "kid",
      "kty",
      "n",
      "use",
    ]);
    assert.equal(JSON.stringify(keys).includes(MARKER), false);
  });

  it("a mixed set keeps only the valid keys", async () => {
    const s = setup(async () =>
      jsonResponse([
        jwk("good1"),
        { kty: "EC", kid: "ec", x: "x", y: "y", crv: "P-256" },
        jwk("enc", { use: "enc" }),
        jwk("rs384", { alg: "RS384" }),
        { kty: "RSA", n: b64(256), e: "AQAB" },
        jwk("good2"),
      ]),
    );
    await s.store.load();
    assert.equal(s.store.has("good1"), true);
    assert.equal(s.store.has("good2"), true);
    for (const k of ["ec", "enc", "rs384"]) assert.equal(s.store.has(k), false);
  });

  it("a duplicated kid is dropped entirely, every copy", async () => {
    const s = setup(async () =>
      jsonResponse([jwk("dup"), jwk("one"), jwk("dup", { n: b64(255) })]),
    );
    await s.store.load();
    assert.equal(s.store.has("dup"), false);
    assert.equal(s.store.has("one"), true);
  });

  it("only duplicated kids is an empty set and a failed fetch", async () => {
    const s = setup(async () => jsonResponse([jwk("dup"), jwk("dup")]));
    await assert.rejects(s.store.load(), { code: "jwks.load_failed" });
  });

  it("keeps at most 16 keys", async () => {
    const keys = Array.from({ length: 20 }, (_, i) => jwk(`k${i}`));
    const s = setup(async () => jsonResponse(keys));
    await s.store.load();
    for (let i = 0; i < 16; i++) assert.equal(s.store.has(`k${i}`), true);
    for (let i = 16; i < 20; i++) assert.equal(s.store.has(`k${i}`), false);
  });

  it("duplicates are dropped before the cap: 17 keys with one pair keep 15", async () => {
    const keys = Array.from({ length: 16 }, (_, i) => jwk(`k${i}`));
    keys.push(jwk("k3"));
    assert.equal(keys.length, 17);
    const s = setup(async () => jsonResponse(keys));
    await s.store.load();
    assert.equal(s.store.has("k3"), false);
    let kept = 0;
    for (let i = 0; i < 16; i++) if (s.store.has(`k${i}`)) kept++;
    assert.equal(kept, 15);
  });

  it("a failed load leaves no keys and is stale", async () => {
    const s = setup(failing);
    await assert.rejects(s.store.load(), { code: "jwks.load_failed" });
    assert.equal(s.store.isStale(), true);
    assert.equal(typeof s.store.keySet(), "function");
  });
});

describe("fetch timeout", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it("a stall before headers fails at 5 s, not before", async () => {
    const s = setup(() => new Promise<Response>(() => {}));
    let settled = false;
    const p = s.store.load().catch((e: unknown) => {
      settled = true;
      return e as { code?: string };
    });
    await flush();
    mock.timers.tick(4999);
    await flush();
    assert.equal(settled, false);
    mock.timers.tick(1);
    const e = (await p) as { code?: string };
    assert.equal(e.code, "jwks.load_failed");
  });

  it("a stall mid-body fails at 5 s", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"keys":['));
      },
      cancel() {
        cancelled = true;
      },
    });
    let signal: AbortSignal | null | undefined;
    const s = setup(async (_u, init) => {
      signal = init?.signal;
      return new Response(stream, { status: 200 });
    });
    let settled = false;
    const p = s.store.load().catch((e: unknown) => {
      settled = true;
      return e as { code?: string };
    });
    await flush();
    mock.timers.tick(4999);
    await flush();
    assert.equal(settled, false);
    mock.timers.tick(1);
    const e = (await p) as { code?: string };
    assert.equal(e.code, "jwks.load_failed");
    assert.equal(signal?.aborted, true);
    await flush();
    assert.equal(cancelled, true);
  });

  it("a body that arrives as the timer fires is cancelled and never read", async () => {
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulls++;
          return new Promise<void>(() => {});
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const gateFetch = gate();
    const s = setup(async () => {
      await gateFetch.promise;
      return new Response(stream, { status: 200 });
    });
    let result: { code?: string } | undefined;
    const p = s.store.load().catch((e: unknown) => {
      result = e as { code?: string };
    });
    await flush();
    // The timer fires and the fetch resolves in the same tick.
    mock.timers.tick(5000);
    gateFetch.release();
    await p;
    assert.equal(result?.code, "jwks.load_failed");
    await flush();
    assert.equal(cancelled, true);
    assert.equal(pulls, 0, "the body was never read");
  });

  it("the timeout timer is cleared when the fetch settles first", async () => {
    let signal: AbortSignal | null | undefined;
    const s = setup(async (_u, init) => {
      signal = init?.signal;
      return jsonResponse([jwk("k1")]);
    });
    await s.store.load();
    mock.timers.tick(10_000);
    await flush();
    assert.equal(signal?.aborted, false);
  });

  it("the timeout timer is cleared after a failed fetch too", async () => {
    let signal: AbortSignal | null | undefined;
    const s = setup(async (_u, init) => {
      signal = init?.signal;
      return new Response("", { status: 500 });
    });
    await assert.rejects(s.store.load(), { code: "jwks.load_failed" });
    mock.timers.tick(10_000);
    await flush();
    assert.equal(signal?.aborted, false);
  });
});

describe("lifecycle", () => {
  it("load() rejects with code and message jwks.load_failed", async () => {
    const s = setup(failing);
    const e = await loadFails(s);
    assert.ok(e instanceof Error);
    assert.equal(e.code, "jwks.load_failed");
    assert.equal(e.message, "jwks.load_failed");
    assert.deepEqual(s.events, []);
  });

  it("unknown kid: ten concurrent callers share one fetch", async () => {
    const s = setup();
    await s.store.load();
    const g = gate();
    s.setFetch(async () => {
      await g.promise;
      return jsonResponse([jwk("k1"), jwk("k2")]);
    });
    const before = s.calls.length;
    const results = Array.from({ length: 10 }, () => s.store.refreshForKid());
    await flush();
    g.release();
    assert.deepEqual(await Promise.all(results), Array(10).fill("refreshed"));
    assert.equal(s.calls.length - before, 1);
    assert.equal(s.store.has("k2"), true);
  });

  it("a second unknown kid within 60 s is a cooldown with no fetch", async () => {
    const s = setup();
    await s.store.load();
    assert.equal(await s.store.refreshForKid(), "refreshed");
    const n = s.calls.length;
    s.clock.t += 59_999;
    assert.equal(await s.store.refreshForKid(), "cooldown");
    assert.equal(s.calls.length, n);
    s.clock.t += 1;
    assert.equal(await s.store.refreshForKid(), "refreshed");
    assert.equal(s.calls.length, n + 1);
  });

  it("a failed unknown-kid refresh answers failed and starts the cooldown", async () => {
    const s = setup();
    await s.store.load();
    s.setFetch(failing);
    assert.equal(await s.store.refreshForKid(), "failed");
    assert.equal(await s.store.refreshForKid(), "cooldown");
    assert.equal(s.store.has("k1"), true, "the last good set stays");
  });

  it("ten concurrent callers while the first fetch runs all join; none gets cooldown; the cooldown ends 60 s after the first call", async () => {
    const s = setup();
    await s.store.load();
    const g = gate();
    s.setFetch(async () => {
      await g.promise;
      return jsonResponse([jwk("k1")]);
    });
    const n = s.calls.length;
    const first = s.store.refreshForKid();
    await flush();
    s.clock.t += 30_000;
    const joiners = Array.from({ length: 10 }, () => s.store.refreshForKid());
    await flush();
    g.release();
    const all = await Promise.all([first, ...joiners]);
    assert.deepEqual(all, Array(11).fill("refreshed"));
    assert.equal(s.calls.length - n, 1);
    // 30 s after the first call; the cooldown is not extended by joiners.
    assert.equal(await s.store.refreshForKid(), "cooldown");
    s.clock.t += 29_999; // 59.999 s after the first call
    assert.equal(await s.store.refreshForKid(), "cooldown");
    s.clock.t += 1; // exactly 60 s after the first call
    assert.equal(await s.store.refreshForKid(), "refreshed");
    assert.equal(s.calls.length - n, 2);
  });

  describe("with mock timers", () => {
    beforeEach(() => {
      mock.timers.enable({ apis: ["setTimeout", "Date"] });
    });
    afterEach(() => {
      mock.timers.reset();
    });

    it("an unknown-kid refresh joining an hourly refresh starts the cooldown", async () => {
      const s = setup();
      await s.store.load();
      s.store.start();
      const g = gate();
      s.setFetch(async () => {
        await g.promise;
        return jsonResponse([jwk("k1"), jwk("k9")]);
      });
      const n = s.calls.length;
      mock.timers.tick(HOUR);
      await flush();
      assert.equal(s.calls.length - n, 1, "the hourly fetch is in flight");
      const joined = s.store.refreshForKid();
      await flush();
      assert.equal(s.calls.length - n, 1, "joined, no second fetch");
      g.release();
      assert.equal(await joined, "refreshed");
      assert.equal(s.store.has("k9"), true);
      assert.equal(await s.store.refreshForKid(), "cooldown");
      s.store.stop();
    });

    it("an hourly refresh joins an unknown-kid fetch in flight", async () => {
      const s = setup();
      await s.store.load();
      s.store.start();
      const g = gate();
      s.setFetch(async () => {
        await g.promise;
        return jsonResponse([jwk("k1")]);
      });
      const n = s.calls.length;
      // Start the unknown-kid fetch 1 s before the hourly timer, so its 5 s
      // timeout is still pending when the hourly timer fires.
      mock.timers.tick(HOUR - 1000);
      const pending = s.store.refreshForKid();
      await flush();
      mock.timers.tick(1000);
      await flush();
      assert.equal(s.calls.length - n, 1);
      g.release();
      assert.equal(await pending, "refreshed");
      s.store.stop();
    });

    it("an hourly refresh alone does not start the cooldown", async () => {
      const s = setup();
      await s.store.load();
      s.store.start();
      mock.timers.tick(HOUR);
      await flush();
      assert.equal(s.calls.length, 2);
      assert.equal(await s.store.refreshForKid(), "refreshed");
      s.store.stop();
    });

    it("refreshes every hour after start() and stops after stop()", async () => {
      const s = setup();
      await s.store.load();
      s.store.start();
      mock.timers.tick(HOUR - 1);
      await flush();
      assert.equal(s.calls.length, 1);
      mock.timers.tick(1);
      await flush();
      assert.equal(s.calls.length, 2);
      mock.timers.tick(HOUR);
      await flush();
      assert.equal(s.calls.length, 3);
      s.store.stop();
      mock.timers.tick(5 * HOUR);
      await flush();
      assert.equal(s.calls.length, 3);
    });

    it("start() twice does not double the timer", async () => {
      const s = setup();
      await s.store.load();
      s.store.start();
      s.store.start();
      mock.timers.tick(HOUR);
      await flush();
      assert.equal(s.calls.length, 2);
      s.store.stop();
    });

    it("an hourly refresh adds new keys", async () => {
      const s = setup();
      await s.store.load();
      s.store.start();
      s.setFetch(async () => jsonResponse([jwk("k1"), jwk("new")]));
      mock.timers.tick(HOUR);
      await flush();
      assert.equal(s.store.has("new"), true);
      s.store.stop();
    });

    it("a failed hourly refresh keeps the last good set", async () => {
      const s = setup();
      await s.store.load();
      s.store.start();
      s.setFetch(failing);
      mock.timers.tick(HOUR);
      await flush();
      assert.equal(s.store.has("k1"), true);
      assert.deepEqual(s.events, ["jwks.refresh_failed"]);
      s.store.stop();
    });

    it("jwks.stale is logged by the hourly timer when nobody asks", async () => {
      const s = setup();
      await s.store.load();
      s.store.start();
      s.setFetch(failing);
      s.clock.t += STALE_MS + 1;
      mock.timers.tick(HOUR);
      await flush();
      assert.equal(s.events.filter((e) => e === "jwks.stale").length, 1);
      assert.equal(s.store.isStale(), true);
      assert.equal(s.events.filter((e) => e === "jwks.stale").length, 1);
      s.store.stop();
    });
  });

  it("the hourly timer is unref'd: a process that only holds it exits", () => {
    const script = `
      import { createKeyStore } from ${JSON.stringify(
        new URL("../src/mcp/jwks.ts", import.meta.url).href,
      )};
      const store = createKeyStore({
        url: ${JSON.stringify(URL_)},
        fetch: async () => new Response(JSON.stringify({ keys: [{ kty: "RSA", kid: "a", n: "AQAB", e: "AQAB" }] }), { status: 200 }),
        now: () => Date.now(),
        onLifecycle: () => {},
      });
      await store.load();
      store.start();
    `;
    const r = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { timeout: 10_000, encoding: "utf8" },
    );
    assert.equal(r.error, undefined);
    assert.equal(r.status, 0, r.stderr);
  });

  describe("staleness and lifecycle codes", () => {
    it("is stale after 48 h from the last success, not before", async () => {
      const s = setup();
      await s.store.load();
      s.clock.t += STALE_MS;
      assert.equal(s.store.isStale(), false);
      s.clock.t += 1;
      assert.equal(s.store.isStale(), true);
    });

    it("staleness counts from the last success, not the last attempt", async () => {
      const s = setup();
      await s.store.load();
      s.clock.t += 47 * HOUR;
      s.setFetch(failing);
      assert.equal(await s.store.refreshForKid(), "failed");
      s.clock.t += HOUR + 1;
      assert.equal(s.store.isStale(), true);
    });

    it("a success moves the staleness window", async () => {
      const s = setup();
      await s.store.load();
      s.clock.t += 47 * HOUR;
      assert.equal(await s.store.refreshForKid(), "refreshed");
      s.clock.t += 47 * HOUR;
      assert.equal(s.store.isStale(), false);
    });

    it("jwks.stale is logged once, on the first isStale() call after 48 h", async () => {
      const s = setup();
      await s.store.load();
      s.clock.t += STALE_MS;
      assert.equal(s.store.isStale(), false);
      assert.deepEqual(s.events, []);
      s.clock.t += 1;
      assert.equal(s.store.isStale(), true);
      assert.equal(s.store.isStale(), true);
      assert.deepEqual(s.events, ["jwks.stale"]);
    });

    it("jwks.refresh_failed is logged at most once per 10 minutes", async () => {
      const s = setup();
      await s.store.load();
      s.setFetch(failing);
      const fail = async (advance: number) => {
        s.clock.t += advance;
        assert.equal(await s.store.refreshForKid(), "failed");
      };
      await fail(60_000); // t = 1 min: first failure, logged
      await fail(60_000); // 2 min
      await fail(60_000); // 3 min
      assert.deepEqual(s.events, ["jwks.refresh_failed"]);
      await fail(7 * 60_000); // 9 min after the first line
      assert.deepEqual(s.events, ["jwks.refresh_failed"]);
      await fail(60_000); // exactly 10 min after the first line
      assert.deepEqual(s.events, [
        "jwks.refresh_failed",
        "jwks.refresh_failed",
      ]);
    });

    it("jwks.refreshed is logged once after a failing period", async () => {
      const s = setup();
      await s.store.load();
      s.setFetch(failing);
      s.clock.t += 60_000;
      await s.store.refreshForKid();
      s.setFetch(async () => jsonResponse([jwk("k1")]));
      s.clock.t += 60_000;
      assert.equal(await s.store.refreshForKid(), "refreshed");
      s.clock.t += 60_000;
      assert.equal(await s.store.refreshForKid(), "refreshed");
      assert.deepEqual(s.events, ["jwks.refresh_failed", "jwks.refreshed"]);
    });

    it("jwks.refreshed follows jwks.stale once after recovery", async () => {
      const s = setup();
      await s.store.load();
      s.setFetch(failing);
      s.clock.t += STALE_MS + 1;
      assert.equal(s.store.isStale(), true);
      await s.store.refreshForKid();
      s.setFetch(async () => jsonResponse([jwk("k1")]));
      s.clock.t += 60_000;
      await s.store.refreshForKid();
      assert.equal(s.store.isStale(), false);
      assert.deepEqual(s.events, [
        "jwks.stale",
        "jwks.refresh_failed",
        "jwks.refreshed",
      ]);
      // A new outage logs stale again.
      s.clock.t += STALE_MS + 1;
      assert.equal(s.store.isStale(), true);
      assert.equal(s.events.filter((e) => e === "jwks.stale").length, 2);
    });

    it("a clean refresh logs nothing", async () => {
      const s = setup();
      await s.store.load();
      await s.store.refreshForKid();
      assert.deepEqual(s.events, []);
    });

    it("an onLifecycle that throws does not break the store", async () => {
      const store = createKeyStore({
        url: URL_,
        fetch: failing as unknown as typeof fetch,
        now: () => 1,
        onLifecycle: () => {
          throw new Error(MARKER);
        },
      });
      assert.equal(await store.refreshForKid(), "failed");
    });
  });

  describe("never rejects outside load()", () => {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => seen.push(reason);
    beforeEach(() => {
      seen.length = 0;
      process.on("unhandledRejection", listener);
    });
    afterEach(() => {
      process.off("unhandledRejection", listener);
    });

    const makers: Array<[string, FetchImpl]> = [
      [
        "throws synchronously",
        () => {
          throw new Error(MARKER);
        },
      ],
      ["rejects", () => Promise.reject(new Error(MARKER))],
    ];
    for (const [name, make] of makers) {
      it(`refreshForKid resolves failed when fetch ${name}`, async () => {
        const s = setup();
        await s.store.load();
        s.setFetch(make);
        assert.equal(await s.store.refreshForKid(), "failed");
        await flush();
        assert.deepEqual(seen, []);
      });

      it(`an un-awaited refreshForKid is safe when fetch ${name}`, async () => {
        const s = setup();
        await s.store.load();
        s.setFetch(make);
        void s.store.refreshForKid();
        await flush();
        await flush();
        assert.deepEqual(seen, []);
      });

      it(`the hourly timer is safe when fetch ${name}`, async () => {
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
        try {
          const s = setup();
          await s.store.load();
          s.store.start();
          s.setFetch(make);
          mock.timers.tick(HOUR);
          await flush();
          await flush();
          assert.deepEqual(seen, []);
          assert.deepEqual(s.events, ["jwks.refresh_failed"]);
          s.store.stop();
        } finally {
          mock.timers.reset();
        }
      });
    }

    it("a failed refresh carries no fetch error text to onLifecycle", async () => {
      const s = setup();
      await s.store.load();
      s.setFetch(() => Promise.reject(new Error(MARKER)));
      await s.store.refreshForKid();
      assert.equal(JSON.stringify(s.events).includes(MARKER), false);
    });
  });
});
