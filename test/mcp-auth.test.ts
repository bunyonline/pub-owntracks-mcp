import assert from "node:assert/strict";
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  mock,
} from "node:test";
import * as jose from "jose";
import {
  type AccessDeps,
  buildIssuer,
  buildJwksUrl,
  verifyAccess,
} from "../src/mcp/auth.ts";
import { createKeyStore } from "../src/mcp/jwks.ts";

const MARKER = "MARKER-a71c";
const TEAM = "test-team";
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const JWKS_URL = `${ISSUER}/cdn-cgi/access/certs`;
const AUD = "0123456789abcdef".repeat(4);
const OTHER_AUD = "fedcba9876543210".repeat(4);
const OWNER = "owner@example.test";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

type KeyPair = Awaited<ReturnType<typeof jose.generateKeyPair>>;

let kpA: KeyPair;
let kpB: KeyPair;
let jwkA: jose.JWK;
let jwkB: jose.JWK;

before(async () => {
  kpA = await jose.generateKeyPair("RS256", { extractable: true });
  kpB = await jose.generateKeyPair("RS256", { extractable: true });
  jwkA = { ...(await jose.exportJWK(kpA.publicKey)), kid: "kid-a" };
  jwkB = { ...(await jose.exportJWK(kpB.publicKey)), kid: "kid-b" };
});

interface Claims {
  [key: string]: unknown;
}

function goodClaims(over: Claims = {}): Claims {
  const sec = T0 / 1000;
  return {
    iss: ISSUER,
    aud: [AUD],
    sub: "user-sub-1",
    email: OWNER,
    iat: sec,
    exp: sec + 900,
    type: "app",
    ...over,
  };
}

async function sign(
  claims: Claims,
  opts: { key?: KeyPair; kid?: string | null; header?: Claims } = {},
): Promise<string> {
  const header: Record<string, unknown> = {
    alg: "RS256",
    ...(opts.kid === null ? {} : { kid: opts.kid ?? "kid-a" }),
    ...opts.header,
  };
  return await new jose.CompactSign(
    new TextEncoder().encode(JSON.stringify(claims)),
  )
    .setProtectedHeader(header as jose.CompactJWSHeaderParameters)
    .sign((opts.key ?? kpA).privateKey);
}

function enc(value: unknown): string {
  return Buffer.from(
    typeof value === "string" ? value : JSON.stringify(value),
  ).toString("base64url");
}

function headers(token: string | undefined): string[] {
  const raw = ["Host", "x", "Accept", "application/json"];
  if (token !== undefined) raw.push("Cf-Access-Jwt-Assertion", token);
  return raw;
}

interface Env {
  clock: { t: number };
  fetchCalls: unknown[];
  events: string[];
  setJwks(keys: jose.JWK[] | "fail"): void;
  deps: AccessDeps;
  store: ReturnType<typeof createKeyStore>;
}

async function env(
  initial: jose.JWK[] = [jwkA],
  over: Partial<AccessDeps> = {},
): Promise<Env> {
  const clock = { t: T0 };
  const fetchCalls: unknown[] = [];
  const events: string[] = [];
  let current: jose.JWK[] | "fail" = initial;
  const store = createKeyStore({
    url: JWKS_URL,
    fetch: (async (url: unknown) => {
      fetchCalls.push(url);
      if (current === "fail") return new Response("", { status: 500 });
      return new Response(JSON.stringify({ keys: current }), { status: 200 });
    }) as typeof fetch,
    now: () => clock.t,
    onLifecycle: (c) => events.push(c),
  });
  await store.load();
  return {
    clock,
    fetchCalls,
    events,
    setJwks(keys) {
      current = keys;
    },
    store,
    deps: {
      keyStore: store,
      issuer: ISSUER,
      audience: AUD,
      ownerEmail: OWNER,
      now: () => clock.t,
      ...over,
    },
  };
}

const OK = { ok: true } as const;
const TOKEN = { ok: false, kind: "token" } as const;

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

describe("issuer and JWKS URL", () => {
  it("are built from the team name", () => {
    assert.equal(
      buildIssuer("my-team"),
      "https://my-team.cloudflareaccess.com",
    );
    assert.equal(
      buildJwksUrl("my-team"),
      "https://my-team.cloudflareaccess.com/cdn-cgi/access/certs",
    );
  });
});

describe("valid tokens", () => {
  it("a valid token is ok", async () => {
    const e = await env();
    assert.deepEqual(
      await verifyAccess(headers(await sign(goodClaims())), e.deps),
      OK,
    );
  });
  it("the header name is matched case-insensitively", async () => {
    const e = await env();
    const t = await sign(goodClaims());
    assert.deepEqual(
      await verifyAccess(["cf-access-jwt-assertion", t], e.deps),
      OK,
    );
    assert.deepEqual(
      await verifyAccess(["CF-ACCESS-JWT-ASSERTION", t], e.deps),
      OK,
    );
  });
  it("aud as a string equal to the tag, and as an array containing it", async () => {
    const e = await env();
    assert.deepEqual(
      await verifyAccess(headers(await sign(goodClaims({ aud: AUD }))), e.deps),
      OK,
    );
    assert.deepEqual(
      await verifyAccess(
        headers(await sign(goodClaims({ aud: [OTHER_AUD, AUD] }))),
        e.deps,
      ),
      OK,
    );
  });
  it("an email differing only in case is ok", async () => {
    const e = await env();
    const t = await sign(goodClaims({ email: "Owner@Example.TEST" }));
    assert.deepEqual(await verifyAccess(headers(t), e.deps), OK);
  });
  it("expired within 30 s and not yet valid within 30 s are ok", async () => {
    const e = await env();
    const sec = T0 / 1000;
    assert.deepEqual(
      await verifyAccess(
        headers(await sign(goodClaims({ exp: sec - 29 }))),
        e.deps,
      ),
      OK,
    );
    assert.deepEqual(
      await verifyAccess(
        headers(await sign(goodClaims({ nbf: sec + 29 }))),
        e.deps,
      ),
      OK,
    );
  });
  it("uses the injected clock for the time checks", async () => {
    const e = await env();
    const t = await sign(goodClaims());
    assert.deepEqual(await verifyAccess(headers(t), e.deps), OK);
    e.clock.t = T0 + 901_000 + 30_000;
    assert.deepEqual(await verifyAccess(headers(t), e.deps), TOKEN);
  });
  it("a token header with jku, jwk, x5u and x5c causes no extra fetch", async () => {
    const e = await env();
    const t = await sign(goodClaims(), {
      header: {
        jku: `https://${MARKER}.example.test/jwks`,
        jwk: jwkB,
        x5u: `https://${MARKER}.example.test/cert`,
        x5c: [MARKER],
      },
    });
    const n = e.fetchCalls.length;
    assert.deepEqual(await verifyAccess(headers(t), e.deps), OK);
    assert.equal(e.fetchCalls.length, n);
    assert.deepEqual(e.fetchCalls, [JWKS_URL]);
  });
  it("an embedded jwk matching nothing in the cache does not authenticate", async () => {
    const e = await env();
    const t = await sign(goodClaims(), {
      key: kpB,
      kid: "kid-a",
      header: { jwk: jwkB },
    });
    assert.deepEqual(await verifyAccess(headers(t), e.deps), TOKEN);
    assert.deepEqual(e.fetchCalls, [JWKS_URL]);
  });
});

describe("structure faults", () => {
  async function fault(raw: string[]) {
    const e = await env();
    assert.deepEqual(await verifyAccess(raw, e.deps), TOKEN);
    assert.equal(e.fetchCalls.length, 1, "no refresh for a structure fault");
  }
  it("missing header", async () => {
    await fault(headers(undefined));
  });
  it("the CF_Authorization cookie is never read", async () => {
    await fault([
      "Cookie",
      `CF_Authorization=${await sign(goodClaims())}`,
      "Host",
      "x",
    ]);
  });
  it("empty header", async () => {
    await fault(headers(""));
  });
  it("two Cf-Access-Jwt-Assertion headers", async () => {
    const t = await sign(goodClaims());
    await fault(["Cf-Access-Jwt-Assertion", t, "cf-access-jwt-assertion", t]);
  });
  it("over 8 KiB", async () => {
    const t = await sign(goodClaims());
    const padded = `${t}${"A".repeat(8 * 1024 + 1 - t.length)}`;
    assert.equal(padded.length, 8 * 1024 + 1);
    await fault(headers(padded));
  });
  it("two parts, four parts, empty parts", async () => {
    const t = await sign(goodClaims());
    const [h, p, s] = t.split(".") as [string, string, string];
    await fault(headers(`${h}.${p}`));
    await fault(headers(`${h}.${p}.${s}.${s}`));
    await fault(headers(`${h}..${s}`));
    await fault(headers(`.${p}.${s}`));
    await fault(headers(`${h}.${p}.`));
    await fault(headers("..."));
  });
  it("bad base64url characters", async () => {
    const t = await sign(goodClaims());
    const [h, p, s] = t.split(".") as [string, string, string];
    await fault(headers(`${h}+.${p}.${s}`));
    await fault(headers(`${h}.${p}=.${s}`));
    await fault(headers(`${h}.${p}.${s}/`));
    await fault(headers(`${h} .${p}.${s}`));
    await fault(headers(`${h}.${p}.é${s}`));
  });
  it("header not JSON, not an object, or too long", async () => {
    const p = enc(goodClaims());
    await fault(headers(`${enc("{not json")}.${p}.sig`));
    await fault(headers(`${enc("[1]")}.${p}.sig`));
    await fault(headers(`${enc('"RS256"')}.${p}.sig`));
    await fault(headers(`${enc("null")}.${p}.sig`));
    await fault(
      headers(
        `${enc({ alg: "RS256", kid: "kid-a", pad: "x".repeat(1100) })}.${p}.sig`,
      ),
    );
  });
  for (const alg of ["HS256", "none", "RS384", "RS512", "PS256", "rs256", 5]) {
    it(`alg ${String(alg)}`, async () => {
      const p = enc(goodClaims());
      await fault(headers(`${enc({ alg, kid: "kid-a" })}.${p}.c2ln`));
    });
  }
  it("alg missing", async () => {
    const p = enc(goodClaims());
    await fault(headers(`${enc({ kid: "kid-a" })}.${p}.c2ln`));
  });
  it("kid missing, empty, not a string, or over 128 characters", async () => {
    const p = enc(goodClaims());
    for (const kid of [undefined, "", 5, null, ["a"], "k".repeat(129)]) {
      await fault(headers(`${enc({ alg: "RS256", kid })}.${p}.c2ln`));
    }
  });
  it("a kid of 128 characters passes the structure check", async () => {
    const e = await env();
    const t = await sign(goodClaims(), { kid: "k".repeat(128) });
    // Unknown kid: goes on to key state, not a structure fault.
    const r = await verifyAccess(headers(t), e.deps);
    assert.equal(e.fetchCalls.length, 2);
    assert.deepEqual(r, TOKEN);
  });
});

describe("claim faults", () => {
  async function fault(claims: Claims, opts: Parameters<typeof sign>[1] = {}) {
    const e = await env();
    assert.deepEqual(
      await verifyAccess(headers(await sign(claims, opts)), e.deps),
      TOKEN,
    );
    assert.equal(e.fetchCalls.length, 1);
  }
  it("a bad signature (another key, same kid)", async () => {
    await fault(goodClaims(), { key: kpB });
  });
  it("a tampered payload", async () => {
    const e = await env();
    const t = await sign(goodClaims());
    const [h, , s] = t.split(".") as [string, string, string];
    const forged = `${h}.${enc(goodClaims({ email: "evil@example.test" }))}.${s}`;
    assert.deepEqual(await verifyAccess(headers(forged), e.deps), TOKEN);
  });
  it("wrong iss, missing iss", async () => {
    await fault(goodClaims({ iss: "https://other.cloudflareaccess.com" }));
    await fault(goodClaims({ iss: `${ISSUER}/` }));
    await fault(goodClaims({ iss: undefined }));
  });
  it("aud without the tag (another app's tag), empty, missing", async () => {
    await fault(goodClaims({ aud: [OTHER_AUD] }));
    await fault(goodClaims({ aud: OTHER_AUD }));
    await fault(goodClaims({ aud: [] }));
    await fault(goodClaims({ aud: undefined }));
  });
  it("expired beyond 30 s, and exactly at the tolerance edge", async () => {
    const sec = T0 / 1000;
    await fault(goodClaims({ exp: sec - 31 }));
    await fault(goodClaims({ exp: sec - 30 }));
  });
  it("nbf in the future beyond 30 s", async () => {
    await fault(goodClaims({ nbf: T0 / 1000 + 31 }));
  });
  it("no exp", async () => {
    await fault(goodClaims({ exp: undefined }));
  });
  it("exp not a number", async () => {
    await fault(goodClaims({ exp: String(T0 / 1000 + 900) }));
  });
  it("no sub, empty sub, sub not a string", async () => {
    await fault(goodClaims({ sub: undefined }));
    await fault(goodClaims({ sub: "" }));
    await fault(goodClaims({ sub: 5 }));
  });
  it("no email, another email, email of another type", async () => {
    await fault(goodClaims({ email: undefined }));
    await fault(goodClaims({ email: "other@example.test" }));
    await fault(goodClaims({ email: `${OWNER}x` }));
    await fault(goodClaims({ email: ` ${OWNER}` }));
    await fault(goodClaims({ email: 5 }));
    await fault(goodClaims({ email: [OWNER] }));
    await fault(goodClaims({ email: null }));
  });
  it("an email that only Unicode case folding maps to the Owner's is a token fault", async () => {
    const owner = "luke@example.com";
    const e = await env([jwkA], { ownerEmail: owner });
    const good = await sign(goodClaims({ email: "LUKE@Example.com" }));
    assert.deepEqual(await verifyAccess(headers(good), e.deps), OK);
    for (const email of [
      "lu\u212Ae@example.com", // KELVIN SIGN
      "luke@example.com".replace("k", "\u212A"),
      "LUKE@EXAMPLE.COM".replace("K", "\u212A"),
      "luke@example.com".replace("e@", "\u0130@"), // dotted capital I
    ]) {
      const t = await sign(goodClaims({ email }));
      assert.deepEqual(
        await verifyAccess(headers(t), e.deps),
        TOKEN,
        JSON.stringify(email),
      );
    }
  });
  it("an email with whitespace, a control character or a non-ASCII character is a token fault", async () => {
    const e = await env([jwkA], { ownerEmail: "owner@example.test" });
    for (const email of [
      "owner@example.test\u0000",
      "owner@example.test\n",
      "owner@exampl\u00e9.test",
      "owner@example.test\u200b",
      "\u00f6wner@example.test",
    ]) {
      const t = await sign(goodClaims({ email }));
      assert.deepEqual(
        await verifyAccess(headers(t), e.deps),
        TOKEN,
        JSON.stringify(email),
      );
    }
  });
  it("a service-token-style JWT (no email) is a token fault", async () => {
    await fault({
      iss: ISSUER,
      aud: [AUD],
      sub: "",
      common_name: "abc.access",
      iat: T0 / 1000,
      exp: T0 / 1000 + 900,
      type: "app",
    });
    await fault({
      iss: ISSUER,
      aud: [AUD],
      sub: "svc",
      common_name: "abc.access",
      iat: T0 / 1000,
      exp: T0 / 1000 + 900,
    });
  });
  it("a payload that is not an object", async () => {
    const e = await env();
    const t = await new jose.CompactSign(new TextEncoder().encode("[1]"))
      .setProtectedHeader({ alg: "RS256", kid: "kid-a" })
      .sign(kpA.privateKey);
    assert.deepEqual(await verifyAccess(headers(t), e.deps), TOKEN);
  });
});

describe("key state", () => {
  it("a stale set: key_state, bucket false, for a valid kid, without a fetch", async () => {
    const e = await env();
    e.clock.t += 48 * HOUR + 1;
    const n = e.fetchCalls.length;
    const t = await sign(goodClaims({ exp: e.clock.t / 1000 + 900 }));
    assert.deepEqual(await verifyAccess(headers(t), e.deps), {
      ok: false,
      kind: "key_state",
      bucket: false,
    });
    await flush();
    assert.equal(e.fetchCalls.length, n);
  });

  it("a stale set with an unknown kid: key_state false and a refresh, not awaited", async () => {
    const e = await env();
    e.clock.t += 48 * HOUR + 1;
    const n = e.fetchCalls.length;
    // A stub key store: the refresh never settles, so the result proves
    // the request does not wait for it.
    let refreshCalls = 0;
    const stub = {
      keySet: () => e.store.keySet(),
      has: () => false,
      isStale: () => true,
      refreshForKid: () => {
        refreshCalls++;
        return new Promise<"refreshed">(() => {});
      },
    };
    const t = await sign(goodClaims(), { kid: "kid-unknown" });
    const r = await verifyAccess(headers(t), { ...e.deps, keyStore: stub });
    assert.deepEqual(r, { ok: false, kind: "key_state", bucket: false });
    assert.equal(refreshCalls, 1);
    assert.equal(e.fetchCalls.length, n);
  });

  it("a stale set with a known kid does not trigger a refresh", async () => {
    let refreshCalls = 0;
    const e = await env();
    const stub = {
      keySet: () => e.store.keySet(),
      has: () => true,
      isStale: () => true,
      refreshForKid: async () => {
        refreshCalls++;
        return "refreshed" as const;
      },
    };
    const r = await verifyAccess(headers(await sign(goodClaims())), {
      ...e.deps,
      keyStore: stub,
    });
    assert.deepEqual(r, { ok: false, kind: "key_state", bucket: false });
    assert.equal(refreshCalls, 0);
  });

  it("an unknown kid awaits the refresh; the refresh adds the key: ok", async () => {
    const e = await env([jwkA]);
    e.setJwks([jwkA, jwkB]);
    const t = await sign(goodClaims(), { key: kpB, kid: "kid-b" });
    assert.deepEqual(await verifyAccess(headers(t), e.deps), OK);
    assert.equal(e.fetchCalls.length, 2);
  });

  it("the refresh succeeds without the key: a token fault", async () => {
    const e = await env([jwkA]);
    const t = await sign(goodClaims(), { key: kpB, kid: "kid-b" });
    assert.deepEqual(await verifyAccess(headers(t), e.deps), TOKEN);
    assert.equal(e.fetchCalls.length, 2);
  });

  it("a second unknown kid within the cooldown: key_state, bucket true, no fetch", async () => {
    const e = await env([jwkA]);
    const t = await sign(goodClaims(), { key: kpB, kid: "kid-b" });
    assert.deepEqual(await verifyAccess(headers(t), e.deps), TOKEN);
    const n = e.fetchCalls.length;
    assert.deepEqual(await verifyAccess(headers(t), e.deps), {
      ok: false,
      kind: "key_state",
      bucket: true,
    });
    assert.equal(e.fetchCalls.length, n);
  });

  it("a failed refresh: key_state, bucket true", async () => {
    const e = await env([jwkA]);
    e.setJwks("fail");
    const t = await sign(goodClaims(), { key: kpB, kid: "kid-b" });
    assert.deepEqual(await verifyAccess(headers(t), e.deps), {
      ok: false,
      kind: "key_state",
      bucket: true,
    });
  });

  it("an unknown kid never reaches the signature check", async () => {
    const e = await env([jwkA]);
    e.setJwks([jwkA]);
    let keySetCalls = 0;
    let hasCalls = 0;
    const counting = {
      keySet: () => {
        keySetCalls++;
        return e.store.keySet();
      },
      has: (kid: string) => {
        hasCalls++;
        return e.store.has(kid);
      },
      isStale: () => e.store.isStale(),
      refreshForKid: () => e.store.refreshForKid(),
    };
    const t = await sign(goodClaims({ email: "evil@example.test" }), {
      key: kpB,
      kid: "kid-zzz",
    });
    assert.deepEqual(
      await verifyAccess(headers(t), { ...e.deps, keyStore: counting }),
      TOKEN,
    );
    assert.equal(e.fetchCalls.length, 2, "the refresh succeeded");
    assert.ok(hasCalls >= 2, "has(kid) was checked again after the refresh");
    assert.equal(keySetCalls, 0);
  });

  describe("structure faults precede key state", () => {
    async function staleFault(raw: (t: string) => string[]) {
      const e = await env();
      e.clock.t += 48 * HOUR + 1;
      const n = e.fetchCalls.length;
      const t = await sign(goodClaims({ exp: e.clock.t / 1000 + 900 }));
      assert.deepEqual(await verifyAccess(raw(t), e.deps), TOKEN);
      await flush();
      assert.equal(e.fetchCalls.length, n);
    }
    it("a missing header", async () => {
      await staleFault(() => headers(undefined));
    });
    it("two Cf-Access-Jwt-Assertion headers", async () => {
      await staleFault((t) => [
        "Cf-Access-Jwt-Assertion",
        t,
        "cf-access-jwt-assertion",
        t,
      ]);
    });
    it("alg HS256", async () => {
      const e = await env();
      e.clock.t += 48 * HOUR + 1;
      const n = e.fetchCalls.length;
      const t = `${enc({ alg: "HS256", kid: "kid-a" })}.${enc(goodClaims())}.${enc("sig")}`;
      assert.deepEqual(await verifyAccess(headers(t), e.deps), TOKEN);
      await flush();
      assert.equal(e.fetchCalls.length, n);
    });
    it("a missing kid", async () => {
      const e = await env();
      e.clock.t += 48 * HOUR + 1;
      const n = e.fetchCalls.length;
      const t = await sign(goodClaims(), { kid: null });
      assert.deepEqual(await verifyAccess(headers(t), e.deps), TOKEN);
      await flush();
      assert.equal(e.fetchCalls.length, n);
    });
  });

  describe("base64url length rule", () => {
    /** A token whose header part has length % 4 === 1 and decodes the same. */
    function dangling(kid: string): string {
      let pad = 0;
      let hp = enc({ alg: "RS256", kid });
      while (hp.length % 4 !== 0) {
        pad++;
        hp = enc(
          `{"alg":"RS256","kid":${JSON.stringify(kid)}${" ".repeat(pad)}}`,
        );
      }
      hp += "A";
      assert.equal(hp.length % 4, 1);
      return `${hp}.${enc(goodClaims())}.${enc("sig")}`;
    }
    it("an unknown kid: a token fault and no refresh", async () => {
      const e = await env();
      const n = e.fetchCalls.length;
      assert.deepEqual(
        await verifyAccess(headers(dangling("kid-zzz")), e.deps),
        TOKEN,
      );
      await flush();
      assert.equal(e.fetchCalls.length, n);
    });
    it("a stale set: a token fault and no refresh", async () => {
      const e = await env();
      e.clock.t += 48 * HOUR + 1;
      const n = e.fetchCalls.length;
      assert.deepEqual(
        await verifyAccess(headers(dangling("kid-zzz")), e.deps),
        TOKEN,
      );
      await flush();
      assert.equal(e.fetchCalls.length, n);
    });
  });
});

describe("the 5 s refresh cap", () => {
  const set: Array<{ handle: unknown; delay: unknown }> = [];
  const cleared: unknown[] = [];
  let origSet: typeof setTimeout;
  let origClear: typeof clearTimeout;

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    set.length = 0;
    cleared.length = 0;
    origSet = globalThis.setTimeout;
    origClear = globalThis.clearTimeout;
    globalThis.setTimeout = ((
      fn: () => void,
      delay?: number,
      ...a: unknown[]
    ) => {
      const handle = (origSet as (...x: unknown[]) => unknown)(fn, delay, ...a);
      set.push({ handle, delay });
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: unknown) => {
      cleared.push(handle);
      return (origClear as (h: unknown) => void)(handle);
    }) as typeof clearTimeout;
  });
  afterEach(() => {
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClear;
    mock.timers.reset();
  });

  function stub(
    real: ReturnType<typeof createKeyStore>,
    refresh: () => Promise<"refreshed" | "cooldown" | "failed">,
  ) {
    return {
      keySet: () => real.keySet(),
      has: () => false,
      isStale: () => false,
      refreshForKid: refresh,
    };
  }

  it("a refresh that does not finish in 5 s: key_state, bucket true", async () => {
    const e = await env();
    const t = await sign(goodClaims(), { kid: "kid-unknown" });
    let settled = false;
    const p = verifyAccess(headers(t), {
      ...e.deps,
      keyStore: stub(e.store, () => new Promise(() => {})),
    }).then((r) => {
      settled = true;
      return r;
    });
    await flush();
    mock.timers.tick(4999);
    await flush();
    assert.equal(settled, false);
    mock.timers.tick(1);
    assert.deepEqual(await p, { ok: false, kind: "key_state", bucket: true });
  });

  it("the cap timer is cleared when the refresh settles first", async () => {
    const e = await env();
    const t = await sign(goodClaims(), { kid: "kid-unknown" });
    for (const result of ["refreshed", "failed", "cooldown"] as const) {
      set.length = 0;
      cleared.length = 0;
      await verifyAccess(headers(t), {
        ...e.deps,
        keyStore: stub(e.store, async () => result),
      });
      const caps = set.filter((s) => s.delay === 5000);
      assert.equal(caps.length, 1, result);
      for (const c of caps) assert.ok(cleared.includes(c.handle), result);
    }
  });

  it("a refresh that rejects is a key_state fault and never throws", async () => {
    const e = await env();
    const t = await sign(goodClaims(), { kid: "kid-unknown" });
    const r = await verifyAccess(headers(t), {
      ...e.deps,
      keyStore: stub(e.store, () => Promise.reject(new Error(MARKER))),
    });
    assert.deepEqual(r, { ok: false, kind: "key_state", bucket: true });
  });
});

describe("no detail, no logging, no thrown text", () => {
  const spies: Array<{ mock: { callCount(): number } }> = [];
  beforeEach(() => {
    spies.length = 0;
    for (const m of [
      "log",
      "info",
      "warn",
      "error",
      "debug",
      "trace",
    ] as const) {
      spies.push(mock.method(console, m, () => {}) as never);
    }
    spies.push(mock.method(process.stderr, "write", () => true) as never);
  });
  afterEach(() => {
    mock.restoreAll();
  });

  it("a token fault result is exactly { ok: false, kind: token }", async () => {
    const e = await env();
    const t = await sign(
      goodClaims({ email: `${MARKER}@example.test`, [MARKER]: MARKER }),
      { kid: "kid-a" },
    );
    const r = await verifyAccess(headers(t), e.deps);
    assert.deepEqual(r, TOKEN);
    assert.deepEqual(Object.keys(r), ["ok", "kind"]);
    assert.equal(JSON.stringify(r).includes(MARKER), false);
  });

  it("never writes to the console or stderr, success or failure", async () => {
    const e = await env();
    const stdout = mock.method(process.stdout, "write", () => true);
    const kidMarker = await sign(goodClaims(), { kid: MARKER });
    const cases = [
      headers(await sign(goodClaims())),
      headers(kidMarker),
      headers(`${MARKER}.${MARKER}.${MARKER}`),
      headers(undefined),
      headers(await sign(goodClaims({ aud: [MARKER] }))),
    ];
    for (const c of cases) await verifyAccess(c, e.deps);
    const stringWrites = stdout.mock.calls.filter(
      (c) => typeof c.arguments[0] === "string",
    );
    assert.equal(stringWrites.length, 0);
    for (const s of spies) assert.equal(s.mock.callCount(), 0);
  });

  it("does not throw even if the key store throws, and the result says nothing", async () => {
    const e = await env();
    const boom = () => {
      throw new Error(MARKER);
    };
    const stub = {
      keySet: boom,
      has: boom,
      isStale: boom,
      refreshForKid: boom,
    } as unknown as AccessDeps["keyStore"];
    const r = await verifyAccess(headers(await sign(goodClaims())), {
      ...e.deps,
      keyStore: stub,
    });
    assert.deepEqual(r, TOKEN);
  });

  it("a rejecting key store method is a fault, not a throw", async () => {
    const e = await env();
    const stub = {
      keySet: () => e.store.keySet(),
      has: () => false,
      isStale: () => false,
      refreshForKid: () => Promise.reject(new Error(MARKER)),
    };
    const r = await verifyAccess(
      headers(await sign(goodClaims(), { kid: "kid-unknown" })),
      { ...e.deps, keyStore: stub },
    );
    assert.equal(r.ok, false);
    assert.equal(JSON.stringify(r).includes(MARKER), false);
  });
});

after(() => {
  mock.restoreAll();
});
