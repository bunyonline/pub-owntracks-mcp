import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Store } from "../src/store.ts";
import type { Harness, IngestPostOptions } from "./helpers.ts";
import {
  connect,
  goodHeaders,
  INGEST_HOST,
  ingestPost,
  locationBody,
  MCP_HOST,
  parseResponses,
  raw,
  request,
  startHarness,
} from "./helpers.ts";

const MARKER = "MARKER-7f3a";
const GARBAGE = "GE T /x HTTP/1.1\r\n\r\n";

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.close();
});

type Headers = Array<[string, string]>;

function post(
  body: string | Buffer,
  o: Partial<IngestPostOptions> = {},
): string {
  return ingestPost({
    auth: h.basic(),
    user: h.username,
    device: h.config.deviceName,
    body,
    ...o,
  });
}

function basic(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

/**
 * Sends the bytes (strings are latin1, so a body built from a Buffer keeps its
 * bytes), half-closes, and reads until the server closes.
 */
function send(data: string | Buffer, port = h.ports.ingest) {
  const bytes = typeof data === "string" ? Buffer.from(data, "latin1") : data;
  return raw(port, bytes, { end: true });
}

function lastCall() {
  return h.calls[h.calls.length - 1];
}

function codes(): string[] {
  return h.calls.map((c) => c.code);
}

function loc(extra: Record<string, unknown> = {}): string {
  return locationBody(h.nowS(), extra);
}

/** The top-level object is depth 1; `a` holds `depth - 1` nested arrays. */
function nested(depth: number): string {
  return `{"_type":"x","a":${"[".repeat(depth - 1)}${"]".repeat(depth - 1)}}`;
}

function keys(n: number): string {
  const o: Record<string, unknown> = { _type: "x" };
  for (let i = 1; i < n; i++) o[`k${i}`] = i;
  return JSON.stringify(o);
}

function padTo(n: number): string {
  const base = `{"_type":"x","p":"`;
  return `${base}${"a".repeat(n - base.length - 2)}"}`;
}

// ---------------------------------------------------------------------------
// The response table (AC5, AC8, AC14): status, headers, body, log code.
// ---------------------------------------------------------------------------

interface Row {
  name: string;
  data: () => string | Buffer;
  status: number;
  code: string;
  body: "" | "[]";
  close: boolean;
  sampled?: boolean;
  headers?: Record<string, string>;
}

// Every `data` thunk runs at test time, so `h` is the test's own harness.
function rows(): Row[] {
  const authFail = (name: string, data: () => string): Row => ({
    name,
    data,
    status: 401,
    code: "ingest.auth_failed",
    body: "",
    close: true,
    sampled: true,
    headers: { "www-authenticate": 'Basic realm="ingest"' },
  });
  const closeRow = (
    name: string,
    data: () => string,
    status: number,
    code: string,
    headers?: Record<string, string>,
  ): Row => ({ name, data, status, code, body: "", close: true, headers });
  const keepAlive = (
    name: string,
    status: number,
    body: "" | "[]",
    code: string,
    data: () => string | Buffer,
  ): Row => ({ name, data, status, code, body, close: false });
  const bad = (name: string, body: string | Buffer, code: string): Row =>
    keepAlive(name, 400, "", code, () => post(body));
  const ok = (
    name: string,
    body: () => string | Buffer,
    code: string,
    o: Partial<IngestPostOptions> = {},
  ): Row => keepAlive(name, 200, "[]", code, () => post(body(), o));
  const withHeader = (name: string, value: string): Headers => [[name, value]];

  return [
    // Step 4: every method and path, several kinds of bad credentials.
    authFail("401 GET /", () =>
      post("", { method: "GET", path: "/", omit: ["authorization"] }),
    ),
    authFail("401 PUT /pub", () =>
      post("{}", { method: "PUT", omit: ["authorization"] }),
    ),
    authFail("401 POST /pub, no Authorization", () =>
      post("{}", { omit: ["authorization"] }),
    ),
    authFail("401 POST /other, no Authorization", () =>
      post("{}", { path: "/other", omit: ["authorization"] }),
    ),
    authFail("401 DELETE /pub", () =>
      post("", { method: "DELETE", omit: ["authorization"] }),
    ),
    authFail("401 wrong password", () =>
      post("{}", { auth: basic(h.username, `${h.password}x`) }),
    ),
    authFail("401 wrong user", () =>
      post("{}", { auth: basic(`${h.username}x`, h.password) }),
    ),
    authFail("401 Bearer scheme", () => post("{}", { auth: "Bearer abc" })),
    authFail("401 malformed base64", () => post("{}", { auth: "Basic ***" })),
    // Steps 5 and 6 (only after auth).
    closeRow(
      "404 POST /other",
      () => post("{}", { path: "/other" }),
      404,
      "ingest.not_found",
    ),
    closeRow(
      "404 POST /pub/",
      () => post("{}", { path: "/pub/" }),
      404,
      "ingest.not_found",
    ),
    closeRow(
      "404 POST /PUB",
      () => post("{}", { path: "/PUB" }),
      404,
      "ingest.not_found",
    ),
    closeRow(
      "404 POST /",
      () => post("{}", { path: "/" }),
      404,
      "ingest.not_found",
    ),
    closeRow(
      "404 beats 405: GET /other",
      () => post("", { method: "GET", path: "/other" }),
      404,
      "ingest.not_found",
    ),
    closeRow(
      "405 GET /pub",
      () => post("", { method: "GET" }),
      405,
      "ingest.method",
      { allow: "POST" },
    ),
    closeRow(
      "405 PUT /pub",
      () => post("{}", { method: "PUT" }),
      405,
      "ingest.method",
      { allow: "POST" },
    ),
    closeRow(
      "405 OPTIONS /pub",
      () => post("", { method: "OPTIONS" }),
      405,
      "ingest.method",
      { allow: "POST" },
    ),
    closeRow(
      "415 Content-Encoding gzip",
      () => post("{}", { headers: withHeader("Content-Encoding", "gzip") }),
      415,
      "ingest.media_type",
    ),
    closeRow(
      "415 Content-Encoding identity",
      () => post("{}", { headers: withHeader("Content-Encoding", "identity") }),
      415,
      "ingest.media_type",
    ),
    closeRow(
      "415 Content-Encoding on an empty body",
      () => post("", { headers: withHeader("Content-Encoding", "gzip") }),
      415,
      "ingest.media_type",
    ),
    closeRow(
      "415 text/plain",
      () => post("{}", { headers: withHeader("Content-Type", "text/plain") }),
      415,
      "ingest.media_type",
    ),
    closeRow(
      "415 other charset",
      () =>
        post("{}", {
          headers: withHeader(
            "Content-Type",
            "application/json; charset=latin1",
          ),
        }),
      415,
      "ingest.media_type",
    ),
    closeRow(
      "415 application/jsonx",
      () =>
        post("{}", {
          headers: withHeader("Content-Type", "application/jsonx"),
        }),
      415,
      "ingest.media_type",
    ),
    closeRow(
      "415 extra parameter",
      () =>
        post("{}", {
          headers: withHeader(
            "Content-Type",
            "application/json; charset=utf-8; x=y",
          ),
        }),
      415,
      "ingest.media_type",
    ),
    // Step 7.
    closeRow(
      "413 body one byte over 16 KiB",
      () => post(padTo(16385)),
      413,
      "ingest.too_large",
    ),
    closeRow(
      "413 10,000-deep array (over 16 KiB)",
      () => post(`{"a":${"[".repeat(10000)}${"]".repeat(10000)}}`),
      413,
      "ingest.too_large",
    ),
    // Steps 8 and 9.
    ok("200 empty body", () => "", "ingest.empty"),
    ok(
      "200 empty body, case-variant JSON Content-Type",
      () => "",
      "ingest.empty",
      {
        headers: withHeader("Content-Type", "Application/JSON; Charset=UTF-8"),
      },
    ),
    ok("200 empty body without Content-Type", () => "", "ingest.empty", {
      omit: ["content-type"],
    }),
    keepAlive(
      "415 missing Content-Type with a body",
      415,
      "",
      "ingest.media_type",
      () => post("{}", { omit: ["content-type"] }),
    ),
    // Steps 10 to 12.
    bad("400 not JSON", "not json", "ingest.bad_json"),
    bad("400 top-level array", "[]", "ingest.bad_json"),
    bad("400 top-level null", "null", "ingest.bad_json"),
    bad("400 top-level string", '"x"', "ingest.bad_json"),
    bad("400 top-level number", "42", "ingest.bad_json"),
    bad(
      "400 invalid UTF-8",
      Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
      "ingest.bad_json",
    ),
    bad(
      "400 BOM-prefixed body: the decoder drops the BOM, so it parses and has no _type",
      Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]),
      "ingest.envelope",
    ),
    bad("400 depth 9", nested(9), "ingest.limits"),
    bad("400 513 keys", keys(513), "ingest.limits"),
    bad(
      "400 8,000-deep array inside 16 KiB",
      `{"a":${"[".repeat(8000)}${"]".repeat(8000)}}`,
      "ingest.limits",
    ),
    ok(
      "200 depth 8 passes the limits (ignored type)",
      () => nested(8),
      "ingest.ignored_type",
    ),
    ok(
      "200 512 keys pass the limits (ignored type)",
      () => keys(512),
      "ingest.ignored_type",
    ),
    bad("400 no _type", "{}", "ingest.envelope"),
    bad("400 _type a number", '{"_type":5}', "ingest.envelope"),
    bad("400 _type null", '{"_type":null}', "ingest.envelope"),
    ok(
      "200 waypoint is ignored",
      () => '{"_type":"waypoint","lat":1}',
      "ingest.ignored_type",
    ),
    ok(
      "200 _type in another case is ignored",
      () => '{"_type":"Location"}',
      "ingest.ignored_type",
    ),
    // Step 13.
    ok(
      "200 identity: wrong X-Limit-D",
      () => loc(),
      "ingest.identity_mismatch",
      {
        headers: withHeader("X-Limit-D", "other"),
      },
    ),
    ok(
      "200 identity: wrong X-Limit-U",
      () => loc(),
      "ingest.identity_mismatch",
      {
        headers: withHeader("X-Limit-U", "other"),
      },
    ),
    ok(
      "200 identity: empty X-Limit-D",
      () => loc(),
      "ingest.identity_mismatch",
      {
        headers: withHeader("X-Limit-D", ""),
      },
    ),
    ok(
      "200 identity: no device indicator",
      () => loc(),
      "ingest.identity_mismatch",
      { omit: ["x-limit-d"] },
    ),
    ok(
      "200 identity: wrong topic",
      () => loc({ topic: "owntracks/a/b" }),
      "ingest.identity_mismatch",
    ),
    ok(
      "200 identity: topic null",
      () => loc({ topic: null }),
      "ingest.identity_mismatch",
    ),
    // Steps 14 to 16.
    ok(
      "200 schema: lat missing",
      () => `{"_type":"location","lon":1,"tst":${h.nowS()}}`,
      "ingest.schema",
    ),
    ok("200 stored", () => loc(), "ingest.stored"),
    ok("200 future", () => locationBody(h.nowS() + 301), "ingest.future"),
  ];
}

describe("the response table", () => {
  for (const row of rows()) {
    it(row.name, async () => {
      const started = Date.now();
      const r = await send(row.data());
      assert.equal(r.status, row.status, r.text.slice(0, 200));
      assert.equal(r.body, row.body);
      assert.equal(
        r.headers["content-length"],
        row.body === "" ? "0" : "2",
        "Content-Length",
      );
      assert.equal(
        r.headers["content-type"],
        row.body === "" ? undefined : "application/json",
      );
      if (row.close) assert.equal(r.headers.connection, "close");
      else assert.notEqual(r.headers.connection, "close");
      for (const [name, value] of Object.entries(row.headers ?? {})) {
        assert.equal(r.headers[name], value, name);
      }
      assert.equal(h.calls.length, 1, `one log call: ${codes()}`);
      const call = lastCall();
      assert.equal(call?.code, row.code);
      assert.equal(call?.status, row.status);
      assert.equal(call?.listener, "ingest");
      assert.equal(call?.sampled, row.sampled ?? false);
      assert.ok(Date.now() - started < 3000);
    });
  }
});

// ---------------------------------------------------------------------------
// Outcomes that need more than one request (AC5, AC7 handler parts, AC10).
// ---------------------------------------------------------------------------

describe("stored points and the time rules", () => {
  it("stores only the numeric fields, counts a dropped optional field, answers []", async () => {
    const tst = h.nowS();
    const body = JSON.stringify({
      _type: "location",
      lat: 51.123456,
      lon: -0.654321,
      tst,
      acc: 12,
      batt: -1,
      vel: 3,
      SSID: "wifi",
      BSSID: "aa:bb",
      tid: "ab",
      topic: `owntracks/${h.username}/${h.config.deviceName}`,
      inregions: ["home"],
      tag: "t",
      poi: "p",
      unknown: 1,
    });
    const r = await send(post(body, { omit: ["x-limit-u", "x-limit-d"] }));
    assert.equal(r.status, 200);
    assert.equal(r.body, "[]");
    const point = h.store.get();
    assert.deepEqual(Object.keys(point ?? {}), [
      "lat",
      "lon",
      "tst",
      "acc",
      "vel",
      "received_at",
    ]);
    assert.equal(point?.received_at, tst);
    const call = lastCall();
    assert.equal(call?.code, "ingest.stored");
    assert.deepEqual(call?.extra, { dropped: 1 });
  });

  it("tst exactly now + 300 is stored", async () => {
    const r = await send(post(locationBody(h.nowS() + 300)));
    assert.equal(r.status, 200);
    assert.equal(lastCall()?.code, "ingest.stored");
    assert.equal(h.store.get()?.tst, h.nowS() + 300);
  });

  it("now + 301 is ingest.future and leaves the store empty", async () => {
    const r = await send(post(locationBody(h.nowS() + 301)));
    assert.equal(r.body, "[]");
    assert.equal(lastCall()?.code, "ingest.future");
    assert.equal(h.store.get(), null);
  });

  it("an equal or older tst is stale; a newer one is stored (T6)", async () => {
    const t = h.nowS();
    await send(post(locationBody(t)));
    assert.equal(lastCall()?.code, "ingest.stored");
    for (const older of [t, t - 1]) {
      const r = await send(post(locationBody(older, { lat: 2 })));
      assert.equal(r.status, 200);
      assert.equal(r.body, "[]");
      assert.equal(r.headers["content-type"], "application/json");
      assert.equal(r.headers["content-length"], "2");
      assert.notEqual(r.headers.connection, "close");
      assert.equal(lastCall()?.code, "ingest.stale");
    }
    assert.equal(h.store.get()?.lat, 51.123456, "the first point is kept");
    await send(post(locationBody(t + 1, { lat: 3 })));
    assert.equal(lastCall()?.code, "ingest.stored");
    assert.equal(h.store.get()?.lat, 3);
    assert.equal(h.store.get()?.tst, t + 1);
  });

  it("received_at follows the clock read after the body", async () => {
    const t = h.nowS();
    await send(post(locationBody(t)));
    h.advance(10_000);
    await send(post(locationBody(t + 5)));
    assert.equal(h.store.get()?.received_at, t + 10);
  });

  it("the topic alone is a device indicator", async () => {
    const body = loc({
      topic: `owntracks/${h.username}/${h.config.deviceName}`,
    });
    await send(post(body, { omit: ["x-limit-d"] }));
    assert.equal(lastCall()?.code, "ingest.stored");
  });

  const schemaCases = [
    ["lat missing", { lat: undefined }, "lat", "missing"],
    ["lat a string", { lat: "1" }, "lat", "type"],
    ["lat out of range", { lat: 91 }, "lat", "range"],
    ["lon out of range", { lon: -181 }, "lon", "range"],
    ["tst a float", { tst: 1.5 }, "tst", "range"],
    ["tst zero", { tst: 0 }, "tst", "range"],
    ["tst missing", { tst: undefined }, "tst", "missing"],
  ] as const;
  for (const [name, patch, field, issue] of schemaCases) {
    it(`schema: ${name} -> 200 [], ingest.schema ${field}/${issue}, nothing stored`, async () => {
      const body = JSON.stringify({
        _type: "location",
        lat: 1,
        lon: 2,
        tst: h.nowS(),
        ...patch,
      });
      const r = await send(post(body));
      assert.equal(r.body, "[]");
      const call = lastCall();
      assert.equal(call?.code, "ingest.schema");
      assert.deepEqual(call?.extra, { field, issue });
      assert.equal(h.store.get(), null);
    });
  }

  it("a body of exactly 16 KiB is accepted", async () => {
    const base = loc();
    const body = `${base}${" ".repeat(16384 - base.length)}`;
    assert.equal(Buffer.byteLength(body), 16384);
    const r = await send(post(body));
    assert.equal(r.status, 200);
    assert.equal(lastCall()?.code, "ingest.stored");
  });

  it("a chunked body over 16 KiB is counted as it streams -> 413", async () => {
    const chunk = "a".repeat(8192);
    const head = request("POST", "/pub", [
      ["Host", INGEST_HOST],
      ["CF-Connecting-IP", "203.0.113.9"],
      ["Authorization", h.basic()],
      ["Content-Type", "application/json"],
      ["Transfer-Encoding", "chunked"],
    ]);
    const frame = `${chunk.length.toString(16)}\r\n${chunk}\r\n`;
    const r = await send(`${head}${frame}${frame}${frame}0\r\n\r\n`);
    assert.equal(r.status, 413);
    assert.equal(r.headers.connection, "close");
    assert.equal(lastCall()?.code, "ingest.too_large");
  });

  it("an 8,000-deep array inside 16 KiB is rejected in under a second", async () => {
    const started = Date.now();
    const r = await send(post(`{"a":${"[".repeat(8000)}${"]".repeat(8000)}}`));
    assert.equal(r.status, 400);
    assert.equal(lastCall()?.code, "ingest.limits");
    assert.ok(Date.now() - started < 1000);
  });
});

// ---------------------------------------------------------------------------
// Auth before anything else, and the limiter (AC8, AC9).
// ---------------------------------------------------------------------------

describe("auth comes before the body, and the limiter", () => {
  it("a Content-Length of 1 MiB with no body is answered 401 at once", async () => {
    const r = await raw(
      h.ports.ingest,
      post("", {
        headers: [["Content-Length", "1048576"]],
        omit: ["authorization"],
      }),
    );
    assert.equal(r.status, 401);
    assert.equal(r.headers.connection, "close");
    assert.ok(r.closed);
    assert.ok(r.ms < 1500, `answered at once (${r.ms} ms)`);
  });

  it("a blocked caller with a 1 MiB Content-Length is answered 429 at once", async () => {
    for (let i = 0; i < 10; i++) {
      await send(post("{}", { auth: basic("x", "y") }));
    }
    const r = await raw(
      h.ports.ingest,
      post("", { headers: [["Content-Length", "1048576"]] }),
    );
    assert.equal(r.status, 429);
    assert.ok(r.ms < 1500, `answered at once (${r.ms} ms)`);
  });

  it("10 failed auths, then even correct credentials get 429 with Retry-After; the window recovers", async () => {
    for (let i = 0; i < 10; i++) {
      const r = await send(post("{}", { auth: basic("x", "y") }));
      assert.equal(r.status, 401, `failure ${i + 1}`);
    }
    const blocked = await send(post(loc()));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body, "");
    assert.equal(blocked.headers["content-length"], "0");
    assert.equal(blocked.headers.connection, "close");
    assert.match(blocked.headers["retry-after"] ?? "", /^[1-9][0-9]*$/);
    assert.ok(Number(blocked.headers["retry-after"]) <= 600);
    assert.equal(h.store.get(), null);
    // Other callers are unaffected.
    const other = await send(post(loc(), { ip: "198.51.100.77" }));
    assert.equal(other.status, 200);
    // Blocked requests are not counted: after the window the caller is free.
    // The clock moves 300 s before and 300 s after the blocked requests: a
    // blocked request that added a failure would push the window past 600 s.
    h.advance(300_000);
    // Ten of them: fewer extra failures would not reach the limit again.
    for (let i = 0; i < 10; i++) {
      assert.equal((await send(post(loc()))).status, 429);
    }
    h.advance(300_000);
    const after = await send(post(locationBody(h.nowS() + 1)));
    assert.equal(after.status, 200);
    assert.equal(after.body, "[]");
    assert.equal(h.store.get()?.tst, h.nowS() + 1);
  });

  it("failed auths and blocked requests are sampled: one line per window", async () => {
    for (let i = 0; i < 13; i++) {
      await send(post("{}", { auth: basic("x", "y") }));
    }
    const failed = h.calls.filter((c) => c.code === "ingest.auth_failed");
    const blocked = h.calls.filter((c) => c.code === "ingest.rate_limited");
    assert.equal(failed.length, 10);
    assert.equal(blocked.length, 3);
    assert.ok([...failed, ...blocked].every((c) => c.sampled === true));
    assert.ok(blocked.every((c) => c.status === 429));
    const lines = h.parsed();
    assert.equal(
      lines.filter((l) => l.code === "ingest.auth_failed").length,
      1,
    );
    assert.equal(
      lines.filter((l) => l.code === "ingest.rate_limited").length,
      1,
    );
  });

  it("a failed auth is counted per client key, not per path or method", async () => {
    await send(post("{}", { auth: basic("x", "y"), method: "GET", path: "/" }));
    await send(post("{}", { auth: basic("x", "y"), method: "PUT" }));
    assert.equal(h.limiter.size(), 1);
  });

  it("a success neither counts nor resets", async () => {
    for (let i = 0; i < 9; i++) {
      await send(post("{}", { auth: basic("x", "y") }));
    }
    await send(post(loc()));
    assert.equal(lastCall()?.code, "ingest.stored");
    const tenth = await send(post("{}", { auth: basic("x", "y") }));
    assert.equal(tenth.status, 401);
    const eleventh = await send(post(loc()));
    assert.equal(eleventh.status, 429);
  });
});

// ---------------------------------------------------------------------------
// Failure paths (AC8).
// ---------------------------------------------------------------------------

describe("failure paths", () => {
  function watchUncaught() {
    const seen: unknown[] = [];
    const on = (e: unknown) => seen.push(e);
    process.on("uncaughtException", on);
    process.on("unhandledRejection", on);
    return {
      seen,
      stop() {
        process.off("uncaughtException", on);
        process.off("unhandledRejection", on);
      },
    };
  }

  async function waitForCall(code: string, ms = 2000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (codes().includes(code)) return true;
      await new Promise((r) => setTimeout(r, 10));
    }
    return false;
  }

  it("a peer that closes mid-body: ingest.aborted, nothing stored, no response, server alive", async () => {
    const w = watchUncaught();
    try {
      const c = await connect(h.ports.ingest);
      const body = loc();
      c.send(
        post(body, { headers: [["Content-Length", String(body.length + 50)]] }),
      );
      await new Promise((r) => setTimeout(r, 50));
      c.destroy();
      assert.ok(await waitForCall("ingest.aborted"));
      const call = h.calls.find((x) => x.code === "ingest.aborted");
      assert.equal(call?.status, 0);
      assert.equal(call?.level, "warn");
      assert.equal(call?.sampled, false);
      assert.equal(call?.listener, "ingest");
      assert.equal(c.text(), "");
      assert.equal(h.store.get(), null);
      assert.equal(
        h.calls.filter((x) => x.code === "ingest.aborted").length,
        1,
      );
      const next = await send(post(loc()));
      assert.equal(next.status, 200);
      assert.equal(lastCall()?.code, "ingest.stored");
      assert.deepEqual(w.seen, []);
    } finally {
      w.stop();
    }
  });

  it("a throwing store.put: 500 with Connection: close, internal.error, no uncaught, the next request is answered", async () => {
    await h.close();
    let throws = true;
    h = await startHarness({
      wrapStore: (s: Store): Store => ({
        ...s,
        put(point) {
          if (throws) {
            throws = false;
            throw new Error(`boom ${MARKER}`);
          }
          s.put(point);
        },
      }),
    });
    const w = watchUncaught();
    try {
      const r = await send(post(loc()));
      assert.equal(r.status, 500);
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.equal(r.headers.connection, "close");
      const call = h.calls.find((x) => x.code === "internal.error");
      assert.equal(call?.level, "error");
      assert.equal(call?.status, 500);
      assert.equal(call?.listener, "ingest");
      assert.equal(h.store.get(), null);
      assert.ok(!h.lines.join("").includes("boom"));
      assert.ok(!h.lines.join("").includes("MARKER"));
      const next = await send(post(loc()));
      assert.equal(next.status, 200);
      assert.equal(h.store.get()?.lat, 51.123456);
      assert.deepEqual(w.seen, []);
    } finally {
      w.stop();
    }
  });

  it("a body that stalls past requestTimeout: no response, nothing stored, ingest.aborted", async () => {
    await h.close();
    h = await startHarness({
      overrides: {
        headersTimeout: 200,
        requestTimeout: 500,
        connectionsCheckingInterval: 50,
      },
    });
    const c = await connect(h.ports.ingest);
    const body = loc();
    c.send(
      post(body.slice(0, 10), {
        headers: [["Content-Length", String(body.length)]],
      }),
    );
    assert.ok(await c.closed(3000), "the server gave up on the socket");
    assert.equal(c.text(), "", "no response was written");
    assert.equal(h.store.get(), null);
    assert.ok(await waitForCall("ingest.aborted"));
    assert.equal(h.calls.filter((x) => x.code === "ingest.aborted").length, 1);
    assert.ok(!codes().includes("http.client_error"));
  });
});

// ---------------------------------------------------------------------------
// Busy and answered sockets (AC15).
// ---------------------------------------------------------------------------

describe("busy and answered sockets", () => {
  it("bytes after a clientError answer that form a valid POST are not stored and get no second response", async () => {
    const c = await connect(h.ports.ingest);
    c.send(GARBAGE);
    assert.ok(await c.waitFor((t) => t.includes("\r\n\r\n")));
    c.send(post(loc()));
    assert.ok(await c.closed());
    const all = parseResponses(c.text());
    assert.equal(all.length, 1, c.text());
    assert.equal(all[0]?.status, 400);
    assert.equal(h.store.get(), null);
    assert.deepEqual(codes(), ["http.client_error"]);
  });

  it("same chunk: a valid POST plus garbage -> no response bytes, nothing stored, one ingest.aborted", async () => {
    const r = await raw(h.ports.ingest, post(loc()) + GARBAGE);
    assert.equal(r.text, "");
    assert.ok(r.closed);
    assert.equal(h.store.get(), null);
    assert.deepEqual(codes(), ["ingest.aborted"]);
    assert.equal(lastCall()?.status, 0);
  });

  it("split chunks: exactly 200 [], the point stored, no second response, one ingest.stored and no garbage line", async () => {
    const c = await connect(h.ports.ingest);
    c.send(post(loc()));
    assert.ok(await c.waitFor((t) => t.endsWith("[]")));
    c.send(GARBAGE);
    assert.ok(await c.closed(), "the socket is closed");
    const all = parseResponses(c.text());
    assert.equal(all.length, 1, c.text());
    assert.equal(all[0]?.status, 200);
    assert.equal(all[0]?.body, "[]");
    assert.equal(h.store.get()?.lat, 51.123456);
    assert.deepEqual(codes(), ["ingest.stored"]);
  });

  for (const name of ["health"] as const) {
    const valid = () => request("GET", "/healthz", [["Host", "x"]]);
    it(`${name}: a valid request plus garbage in one chunk gets exactly one response`, async () => {
      const r = await raw(h.ports[name], valid() + GARBAGE);
      const all = parseResponses(r.text);
      assert.equal(all.length, 1, r.text);
      assert.equal(all[0]?.status, 200);
      assert.ok(r.closed);
      assert.ok(!codes().includes("http.client_error"));
    });
    it(`${name}: a valid request, then garbage after the answer, gets exactly one response`, async () => {
      const c = await connect(h.ports[name]);
      c.send(valid());
      assert.ok(await c.waitFor((t) => t.includes("\r\n\r\n")));
      c.send(GARBAGE);
      assert.ok(await c.closed());
      const all = parseResponses(c.text());
      assert.equal(all.length, 1, c.text());
      assert.equal(all[0]?.status, 200);
      assert.ok(!codes().includes("http.client_error"));
    });
  }

  it("pipelined after a body: 200 [], then the 401 with Connection: close, then nothing; the third is neither stored nor logged", async () => {
    const t = h.nowS();
    const first = post(locationBody(t));
    const second = post("", { method: "GET", omit: ["authorization"] });
    const third = post(locationBody(t + 5));
    const r = await raw(h.ports.ingest, first + second + third);
    const all = parseResponses(r.text);
    assert.equal(all.length, 2, r.text);
    assert.equal(all[0]?.status, 200);
    assert.equal(all[0]?.body, "[]");
    assert.equal(all[1]?.status, 401);
    assert.equal(all[1]?.headers.connection, "close");
    assert.ok(r.closed);
    assert.equal(h.store.get()?.tst, t);
    assert.deepEqual(codes().sort(), ["ingest.auth_failed", "ingest.stored"]);
  });

  it("pipelined behind a close: exactly one complete 401, nothing stored, one failure counted", async () => {
    const bad = post("", { method: "GET", omit: ["authorization"] });
    const r = await raw(h.ports.ingest, bad + post(loc()));
    const all = parseResponses(r.text);
    assert.equal(all.length, 1, r.text);
    assert.equal(all[0]?.status, 401);
    assert.equal(all[0]?.headers["content-length"], "0");
    assert.equal(all[0]?.headers.connection, "close");
    assert.ok(r.closed);
    assert.equal(h.store.get(), null);
    assert.deepEqual(codes(), ["ingest.auth_failed"]);
    // One failure so far: nine more are still answered 401, the next is blocked.
    for (let i = 0; i < 9; i++) {
      const x = await send(post("{}", { auth: basic("x", "y") }));
      assert.equal(x.status, 401, `failure ${i + 2}`);
    }
    const blocked = await send(post(loc()));
    assert.equal(blocked.status, 429);
  });

  it("the MCP listener: a pipeline 400 followed by a valid request gives exactly one complete response", async () => {
    const bad = request("GET", "/mcp", [["CF-Connecting-IP", "203.0.113.9"]]);
    const r = await raw(
      h.ports.mcp,
      bad + request("GET", "/mcp", goodHeaders(MCP_HOST)),
    );
    const all = parseResponses(r.text);
    assert.equal(all.length, 1, r.text);
    assert.equal(all[0]?.status, 400);
    assert.equal(all[0]?.headers["content-length"], "0");
    assert.equal(all[0]?.headers.connection, "close");
    assert.deepEqual(codes(), ["host.missing"]);
  });

  it("the ingest listener: a pipeline 400 followed by a valid POST gives one response and stores nothing", async () => {
    const bad = request("GET", "/pub", [["CF-Connecting-IP", "203.0.113.9"]]);
    const r = await raw(h.ports.ingest, bad + post(loc()));
    assert.equal(parseResponses(r.text).length, 1, r.text);
    assert.equal(h.store.get(), null);
    assert.deepEqual(codes(), ["host.missing"]);
  });
});

// ---------------------------------------------------------------------------
// Expect (AC18).
// ---------------------------------------------------------------------------

describe("Expect on the ingest listener", () => {
  function head(o: Partial<IngestPostOptions>, length: number): string {
    return post("", {
      ...o,
      headers: [
        ["Expect", "100-continue"],
        ["Content-Length", String(length)],
        ...(o.headers ?? []),
      ],
    });
  }

  it("100-continue with failing auth -> 401 and no 100", async () => {
    const body = loc();
    const r = await send(head({ auth: basic("x", "y") }, body.length) + body);
    assert.equal(r.status, 401);
    assert.ok(!/HTTP\/1\.1 100/.test(r.text));
    assert.equal(lastCall()?.code, "ingest.auth_failed");
  });

  it("100-continue with passing auth -> 100, then the normal outcome after the body", async () => {
    const body = loc();
    const c = await connect(h.ports.ingest);
    c.send(head({}, body.length));
    assert.ok(await c.waitFor((t) => t.startsWith("HTTP/1.1 100 Continue")));
    assert.equal(h.calls.length, 0, "nothing is decided before the body");
    c.send(body);
    assert.ok(await c.waitFor((t) => t.endsWith("[]")));
    const rest = c.text().replace(/^HTTP\/1\.1 100 Continue\r\n\r\n/, "");
    const responses = parseResponses(rest);
    assert.equal(responses[0]?.status, 200);
    assert.equal(responses[0]?.body, "[]");
    assert.equal(h.store.get()?.lat, 51.123456);
    assert.equal(lastCall()?.code, "ingest.stored");
    c.destroy();
  });

  const refused: Array<[string, Partial<IngestPostOptions>, number, string]> = [
    ["GET /pub", { method: "GET" }, 405, "ingest.method"],
    ["POST /other", { path: "/other" }, 404, "ingest.not_found"],
    [
      "a non-JSON Content-Type",
      { headers: [["Content-Type", "text/plain"]] },
      415,
      "ingest.media_type",
    ],
    [
      "a Content-Encoding",
      { headers: [["Content-Encoding", "gzip"]] },
      415,
      "ingest.media_type",
    ],
  ];
  for (const [name, o, status, code] of refused) {
    it(`100-continue with passing auth but ${name} -> ${status}, no 100`, async () => {
      const r = await send(`${head(o, 5)}hello`);
      assert.equal(r.status, status);
      assert.ok(!/HTTP\/1\.1 100/.test(r.text));
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall()?.code, code);
    });
  }

  it("Expect: foo with passing auth -> 417, empty body, Connection: close, nothing stored", async () => {
    const body = loc();
    const r = await send(
      post("", {
        headers: [
          ["Expect", "foo"],
          ["Content-Length", String(body.length)],
        ],
      }) + body,
    );
    assert.equal(r.status, 417);
    assert.equal(r.body, "");
    assert.equal(r.headers["content-length"], "0");
    assert.equal(r.headers.connection, "close");
    assert.equal(h.store.get(), null);
    assert.equal(lastCall()?.code, "ingest.expectation");
    assert.equal(lastCall()?.sampled, false);
  });

  it("Expect: foo with failing auth -> 401, not 417", async () => {
    const r = await send(
      `${post("", {
        auth: basic("x", "y"),
        headers: [
          ["Expect", "foo"],
          ["Content-Length", "5"],
        ],
      })}hello`,
    );
    assert.equal(r.status, 401);
    assert.equal(lastCall()?.code, "ingest.auth_failed");
  });

  it("Expect: foo behind a failing pipeline is answered by the pipeline", async () => {
    const r = await send(
      post("", {
        headers: [
          ["Expect", "foo"],
          ["Host", "wrong.example.test"],
        ],
      }),
    );
    assert.equal(r.status, 421);
    assert.equal(lastCall()?.code, "host.mismatch");
  });
});

// ---------------------------------------------------------------------------
// Logs (AC13).
// ---------------------------------------------------------------------------

describe("marker test: no secret or location value reaches the logs", () => {
  it("covers every ingest path", async () => {
    const tst = h.nowS();
    const topic = `owntracks/${h.username}/${h.config.deviceName}`;
    const rich = (extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        _type: "location",
        lat: 51.123456,
        lon: -0.654321,
        tst,
        acc: 12,
        topic,
        SSID: MARKER,
        BSSID: MARKER,
        tid: MARKER,
        tag: MARKER,
        poi: MARKER,
        inregions: [MARKER],
        ...extra,
      });
    const requests: Array<string | Buffer> = [
      post(rich(), { auth: basic(`${MARKER}-user`, `${MARKER}-pass`) }),
      post(rich(), { auth: basic(h.username, `${h.password}${MARKER}`) }),
      post(rich(), { path: `/pub-${MARKER}` }),
      post(rich(), { method: "GET" }),
      post(rich(), { headers: [["Content-Encoding", MARKER]] }),
      post(rich(), { headers: [["Content-Type", `text/${MARKER}`]] }),
      post(`${rich()}${" ".repeat(17000)}`),
      post(""),
      post(rich(), { omit: ["content-type"] }),
      post(`{"${MARKER}": nope`),
      post(`[${rich()}]`),
      post(nested(12)),
      post(`{"${MARKER}":1}`),
      post(`{"_type":"${MARKER}"}`),
      post(rich({ topic: `owntracks/${MARKER}/x` })),
      post(rich({ lat: `${MARKER}` })),
      post(rich({ tst: tst + 10_000 })),
      post(rich()),
      post(rich()),
      post(rich({ tst: tst + 1, batt: -1, acc: MARKER })),
      post(rich(), { headers: [["Expect", MARKER]] }),
      post("", {
        headers: [
          ["X-Limit-U", MARKER],
          ["X-Limit-D", MARKER],
        ],
      }),
    ];
    for (const data of requests) await send(data);
    // Block the caller, then try once more with the correct credentials.
    for (let i = 0; i < 10; i++) {
      await send(post(rich(), { auth: basic(MARKER, MARKER) }));
    }
    await send(post(rich()));
    // An aborted read, and a clientError on a busy socket.
    const c = await connect(h.ports.ingest);
    c.send(
      post(rich(), {
        ip: "198.51.100.5",
        headers: [["Content-Length", "5000"]],
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    c.destroy();
    await raw(h.ports.ingest, post(rich(), { ip: "198.51.100.6" }) + GARBAGE);
    await new Promise((r) => setTimeout(r, 100));

    for (const code of [
      "ingest.auth_failed",
      "ingest.rate_limited",
      "ingest.not_found",
      "ingest.method",
      "ingest.media_type",
      "ingest.too_large",
      "ingest.empty",
      "ingest.bad_json",
      "ingest.limits",
      "ingest.envelope",
      "ingest.ignored_type",
      "ingest.identity_mismatch",
      "ingest.schema",
      "ingest.future",
      "ingest.stored",
      "ingest.stale",
      "ingest.expectation",
      "ingest.aborted",
    ]) {
      assert.ok(codes().includes(code), `${code} was exercised: ${codes()}`);
    }
    const everything = `${h.lines.join("\n")}\n${JSON.stringify(h.calls)}`;
    for (const secret of [
      "MARKER",
      h.username,
      h.password,
      h.config.deviceName,
      "51.123456",
      "654321",
      "owntracks/",
    ]) {
      assert.ok(!everything.includes(secret), `${secret} leaked into the logs`);
    }
    assert.ok(
      !/\/pub|203\.0\.113|198\.51\.100|127\.0\.0\.1|example\.test/.test(
        everything,
      ),
      "address, path or host in the logs",
    );
  });
});
