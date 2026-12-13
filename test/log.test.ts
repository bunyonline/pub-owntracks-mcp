import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RequestCall } from "../src/log.ts";
import { createLogger, writeLifecycle } from "../src/log.ts";

function setup() {
  const lines: string[] = [];
  const calls: RequestCall[] = [];
  let time = Date.parse("2026-01-01T00:00:00.000Z");
  const logger = createLogger({
    sink: (l) => lines.push(l),
    now: () => time,
    observer: (c) => calls.push(c),
  });
  return {
    logger,
    lines,
    calls,
    advance(ms: number) {
      time += ms;
    },
    parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

function call(over: Partial<RequestCall> = {}): RequestCall {
  return {
    listener: "mcp",
    route: "mcp",
    status: 403,
    code: "deny.not_enabled",
    durationMs: 3,
    tag: "aaaaaaaa",
    sampled: true,
    ...over,
  };
}

describe("request lines", () => {
  it("has exactly the documented fields", () => {
    const s = setup();
    s.logger.request(call());
    assert.equal(s.lines.length, 1);
    assert.ok(s.lines[0]?.endsWith("}"), "one JSON object, no newline");
    const o = s.parsed()[0] as Record<string, unknown>;
    assert.deepEqual(Object.keys(o).sort(), [
      "client",
      "code",
      "duration_ms",
      "level",
      "listener",
      "route",
      "status",
      "ts",
    ]);
    assert.equal(o.ts, "2026-01-01T00:00:00.000Z");
    assert.equal(o.level, "warn");
    assert.equal(o.listener, "mcp");
    assert.equal(o.route, "mcp");
    assert.equal(o.status, 403);
    assert.equal(o.code, "deny.not_enabled");
    assert.equal(o.duration_ms, 3);
    assert.equal(o.client, "aaaaaaaa");
  });
  it("derives the level from the status", () => {
    const s = setup();
    s.logger.request(call({ status: 200, code: "a", tag: "t1" }));
    s.logger.request(call({ status: 404, code: "b", tag: "t2" }));
    s.logger.request(call({ status: 500, code: "c", tag: "t3" }));
    assert.deepEqual(
      s.parsed().map((o) => o.level),
      ["info", "warn", "error"],
    );
  });
  it("an explicit error level is honoured for status 0", () => {
    const s = setup();
    s.logger.request(
      call({ status: 0, code: "internal.error", level: "error" }),
    );
    const o = s.parsed()[0] as Record<string, unknown>;
    assert.equal(o.level, "error");
    assert.equal(o.status, 0);
  });
});

describe("client tag", () => {
  it("is 8 hex characters and stable within one logger", () => {
    const s = setup();
    const t = s.logger.tag("1.2.3.4");
    assert.match(t, /^[0-9a-f]{8}$/);
    assert.equal(s.logger.tag("1.2.3.4"), t);
    assert.notEqual(s.logger.tag("1.2.3.5"), t);
  });
  it("differs between two logger instances for the same address", () => {
    const a = createLogger({ sink: () => {} });
    const b = createLogger({ sink: () => {} });
    assert.notEqual(a.tag("1.2.3.4"), b.tag("1.2.3.4"));
  });
  it("is the same for two IPv6 addresses once reduced to the /64 key", async () => {
    const { clientKey } = await import("../src/net.ts");
    const s = setup();
    assert.equal(
      s.logger.tag(clientKey("2001:db8:1:2::1")),
      s.logger.tag(clientKey("2001:db8:1:2:aaaa::9")),
    );
  });
});

describe("sampling", () => {
  it("logs the first line and counts the rest within 60 s", () => {
    const s = setup();
    for (let i = 0; i < 5; i++) {
      s.logger.request(call());
      s.advance(1000);
    }
    assert.equal(s.lines.length, 1);
    assert.equal(s.calls.length, 5, "the observer sees every call");
  });
  it("the first line after the window carries suppressed and starts a new window", () => {
    const s = setup();
    for (let i = 0; i < 4; i++) s.logger.request(call()); // 1 logged, 3 suppressed
    s.advance(60_000);
    s.logger.request(call());
    assert.equal(s.lines.length, 2);
    assert.equal(s.parsed()[1]?.suppressed, 3);
    s.logger.request(call()); // new window
    assert.equal(s.lines.length, 2);
    s.advance(60_000);
    s.logger.request(call());
    assert.equal(s.lines.length, 3);
    assert.equal(s.parsed()[2]?.suppressed, 1);
  });
  it("does not log suppressed when zero", () => {
    const s = setup();
    s.logger.request(call());
    s.advance(61_000);
    s.logger.request(call());
    assert.equal(s.lines.length, 2);
    assert.equal("suppressed" in (s.parsed()[1] as object), false);
  });
  it("a line just before 60 s is still suppressed", () => {
    const s = setup();
    s.logger.request(call());
    s.advance(59_999);
    s.logger.request(call());
    assert.equal(s.lines.length, 1);
  });
  it("different codes and tags are independent", () => {
    const s = setup();
    s.logger.request(call());
    s.logger.request(call({ code: "other.code" }));
    s.logger.request(call({ tag: "bbbbbbbb" }));
    assert.equal(s.lines.length, 3);
  });
  it("sampled: false logs every line", () => {
    const s = setup();
    for (let i = 0; i < 4; i++) s.logger.request(call({ sampled: false }));
    assert.equal(s.lines.length, 4);
    assert.ok(s.parsed().every((o) => !("suppressed" in o)));
  });
  it("sampled: false lines do not touch the sampling state", () => {
    const s = setup();
    s.logger.request(call({ sampled: false }));
    assert.equal(s.logger.samplingSize(), 0);
  });
  it("is not derived from the status", () => {
    const s = setup();
    s.logger.request(call({ status: 200, sampled: false }));
    s.logger.request(call({ status: 200, sampled: false }));
    s.logger.request(call({ status: 401, sampled: true }));
    s.logger.request(call({ status: 401, sampled: true }));
    assert.equal(s.lines.length, 3);
  });
});

describe("sampling memory", () => {
  it("holds at most 10,000 entries", () => {
    const s = setup();
    for (let i = 0; i < 10_001; i++) s.logger.request(call({ tag: `k${i}` }));
    assert.equal(s.logger.samplingSize(), 10_000);
  });
  it("evicts the least recently used entry; a touched old key survives", () => {
    const s = setup();
    for (let i = 0; i < 10_000; i++) s.logger.request(call({ tag: `k${i}` }));
    assert.equal(s.lines.length, 10_000);
    s.logger.request(call({ tag: "k0" })); // touch the oldest: suppressed
    assert.equal(s.lines.length, 10_000);
    s.logger.request(call({ tag: "new" })); // evicts k1, not k0
    assert.equal(s.logger.samplingSize(), 10_000);
    assert.equal(s.lines.length, 10_001);
    s.logger.request(call({ tag: "k0" })); // still known: suppressed
    assert.equal(s.lines.length, 10_001);
    s.logger.request(call({ tag: "k1" })); // forgotten: logged again
    assert.equal(s.lines.length, 10_002);
  });
});

describe("lifecycle lines", () => {
  function one(
    code: Parameters<typeof writeLifecycle>[0],
    level: Parameters<typeof writeLifecycle>[1],
    fields: Parameters<typeof writeLifecycle>[2],
  ) {
    const out: string[] = [];
    writeLifecycle(code, level, fields, (l) => out.push(l));
    assert.equal(out.length, 1);
    return JSON.parse(out[0] as string) as Record<string, unknown>;
  }
  it("server.start", () => {
    const o = one("server.start", "info", {
      ports: { mcp: 1, ingest: 2, health: 3 },
    });
    assert.deepEqual(Object.keys(o).sort(), ["code", "level", "ports", "ts"]);
    assert.deepEqual(o.ports, { mcp: 1, ingest: 2, health: 3 });
    assert.equal(o.level, "info");
    assert.equal(typeof o.ts, "string");
    assert.equal(new Date(o.ts as string).toISOString(), o.ts);
  });
  it("server.stop", () => {
    const o = one("server.stop", "info", {});
    assert.deepEqual(Object.keys(o).sort(), ["code", "level", "ts"]);
  });
  it("server.listen_failed", () => {
    const o = one("server.listen_failed", "fatal", { listener: "ingest" });
    assert.deepEqual(Object.keys(o).sort(), [
      "code",
      "level",
      "listener",
      "ts",
    ]);
    assert.equal(o.level, "fatal");
  });
  it("config.invalid", () => {
    const o = one("config.invalid", "fatal", { key: "OTM_MCP_PORT" });
    assert.deepEqual(Object.keys(o).sort(), ["code", "key", "level", "ts"]);
    assert.equal(o.key, "OTM_MCP_PORT");
  });
  it("process.uncaught", () => {
    const o = one("process.uncaught", "fatal", { name: "TypeError" });
    assert.deepEqual(Object.keys(o).sort(), ["code", "level", "name", "ts"]);
  });
  it("drops fields that are not in the fixed set", () => {
    const o = one("config.invalid", "fatal", {
      key: "OTM_MCP_PORT",
      value: "MARKER-7f3a",
    } as never);
    assert.equal("value" in o, false);
  });
});

describe("request lines: extra fields (ingest)", () => {
  it("ingest.schema carries field and issue", () => {
    const s = setup();
    s.logger.request(
      call({
        listener: "ingest",
        route: "pub",
        status: 200,
        code: "ingest.schema",
        sampled: false,
        extra: { field: "lat", issue: "range" },
      }),
    );
    const o = s.parsed()[0] as Record<string, unknown>;
    assert.equal(o.field, "lat");
    assert.equal(o.issue, "range");
    assert.equal(o.code, "ingest.schema");
  });
  it("ingest.stored carries dropped, 0 to 7", () => {
    for (const d of [0, 3, 7]) {
      const s = setup();
      s.logger.request(
        call({
          code: "ingest.stored",
          status: 200,
          sampled: false,
          extra: { dropped: d },
        }),
      );
      assert.equal((s.parsed()[0] as Record<string, unknown>).dropped, d);
    }
  });
  it("values outside the fixed lists are not written", () => {
    const s = setup();
    s.logger.request(
      call({
        code: "ingest.schema",
        sampled: false,
        extra: { field: "MARKER-f", issue: "MARKER-i" } as never,
      }),
    );
    s.logger.request(
      call({
        code: "ingest.schema",
        sampled: false,
        extra: { field: "tst", issue: "MARKER-i" } as never,
      }),
    );
    const [a, b] = s.parsed() as Array<Record<string, unknown>>;
    assert.equal("field" in (a as object), false);
    assert.equal("issue" in (a as object), false);
    assert.equal(b?.field, "tst");
    assert.equal("issue" in (b as object), false);
    assert.equal(s.lines.join("").includes("MARKER"), false);
  });
  it("a non-integer, negative, too large or non-number dropped is not written", () => {
    for (const d of [
      1.5,
      -1,
      8,
      100,
      "3",
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const s = setup();
      s.logger.request(
        call({
          code: "ingest.stored",
          sampled: false,
          extra: { dropped: d } as never,
        }),
      );
      assert.equal("dropped" in (s.parsed()[0] as object), false, String(d));
    }
  });
  it("any other key in extra is ignored", () => {
    const s = setup();
    s.logger.request(
      call({
        code: "ingest.schema",
        sampled: false,
        extra: {
          field: "lat",
          issue: "type",
          lat: 50.1,
          value: "MARKER-v",
          dropped: 2,
        } as never,
      }),
    );
    const o = s.parsed()[0] as Record<string, unknown>;
    assert.deepEqual(Object.keys(o).sort(), [
      "client",
      "code",
      "duration_ms",
      "field",
      "issue",
      "level",
      "listener",
      "route",
      "status",
      "ts",
    ]);
  });
  it("field/issue with ingest.stored, and dropped with ingest.schema, are not written", () => {
    const s = setup();
    s.logger.request(
      call({
        code: "ingest.stored",
        sampled: false,
        extra: { field: "lat", issue: "type", dropped: 1 } as never,
      }),
    );
    s.logger.request(
      call({
        code: "ingest.schema",
        sampled: false,
        extra: { dropped: 1 } as never,
      }),
    );
    const [a, b] = s.parsed() as Array<Record<string, unknown>>;
    assert.equal("field" in (a as object), false);
    assert.equal("issue" in (a as object), false);
    assert.equal(a?.dropped, 1);
    assert.equal("dropped" in (b as object), false);
  });
  it("extra on any other code is ignored", () => {
    const s = setup();
    s.logger.request(
      call({
        code: "ingest.empty",
        sampled: false,
        extra: { dropped: 1 } as never,
      }),
    );
    const o = s.parsed()[0] as Record<string, unknown>;
    assert.equal("dropped" in o, false);
  });
  it("the request line is unchanged without extra", () => {
    const s = setup();
    s.logger.request(call({ code: "ingest.schema", sampled: false }));
    assert.equal(Object.keys(s.parsed()[0] as object).length, 8);
  });
});

describe("lifecycle lines: store and state codes", () => {
  for (const code of [
    "state.invalid",
    "state.future",
    "store.write_failed",
  ] as const) {
    it(`${code} writes no fields`, () => {
      const out: string[] = [];
      writeLifecycle(
        code,
        "error",
        { value: "MARKER-x", key: "k" } as never,
        (l) => out.push(l),
      );
      assert.equal(out.length, 1);
      const o = JSON.parse(out[0] as string) as Record<string, unknown>;
      assert.deepEqual(Object.keys(o).sort(), ["code", "level", "ts"]);
      assert.equal(o.code, code);
      assert.equal(o.level, "error");
    });
  }
});

describe("lifecycle lines: jwks codes", () => {
  const cases = [
    ["jwks.load_failed", "fatal"],
    ["jwks.refresh_failed", "warn"],
    ["jwks.stale", "error"],
    ["jwks.refreshed", "info"],
  ] as const;
  for (const [code, level] of cases) {
    it(`${code} writes no fields`, () => {
      const out: string[] = [];
      writeLifecycle(
        code,
        level,
        { kid: "MARKER-kid", url: "MARKER-url", key: "k" } as never,
        (l) => out.push(l),
      );
      assert.equal(out.length, 1);
      const o = JSON.parse(out[0] as string) as Record<string, unknown>;
      assert.deepEqual(Object.keys(o).sort(), ["code", "level", "ts"]);
      assert.equal(o.code, code);
      assert.equal(o.level, level);
    });
  }
});

describe("request lines: extra fields (mcp methods)", () => {
  function mcp(
    code: string,
    extra: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    const s = setup();
    s.logger.request(
      call({ code, status: 200, sampled: false, extra: extra as never }),
    );
    return s.parsed()[0] as Record<string, unknown>;
  }
  const BASE_KEYS = ["client", "code", "duration_ms", "level", "listener"];
  const FIELD_KEYS = [
    "mcp_method",
    "kind",
    "requested_version",
    "header_version",
    "stripped",
  ];
  function extras(o: Record<string, unknown>): string[] {
    return Object.keys(o).filter((k) => FIELD_KEYS.includes(k));
  }

  it("mcp.envelope carries kind other and header_version", () => {
    const o = mcp("mcp.envelope", {
      kind: "other",
      header_version: "2025-06-18",
    });
    assert.equal(o.kind, "other");
    assert.equal(o.header_version, "2025-06-18");
    assert.deepEqual(extras(o).sort(), ["header_version", "kind"]);
  });
  it("mcp.envelope drops mcp_method, requested_version and stripped", () => {
    const o = mcp("mcp.envelope", {
      kind: "other",
      header_version: "absent",
      mcp_method: "ping",
      requested_version: "other",
      stripped: 2,
    });
    assert.deepEqual(extras(o).sort(), ["header_version", "kind"]);
    assert.equal(o.header_version, "absent");
  });
  it("mcp.envelope refuses a kind other than other", () => {
    const o = mcp("mcp.envelope", {
      kind: "request",
      header_version: "absent",
    });
    assert.equal("kind" in o, false);
  });
  for (const code of ["mcp.method", "mcp.params"]) {
    it(`${code} carries method, kind, header and initialize version`, () => {
      const o = mcp(code, {
        mcp_method: "initialize",
        kind: "request",
        header_version: "absent",
        requested_version: "other",
      });
      assert.equal(o.mcp_method, "initialize");
      assert.equal(o.kind, "request");
      assert.equal(o.header_version, "absent");
      assert.equal(o.requested_version, "other");
      assert.equal("stripped" in o, false);
    });
    it(`${code} drops stripped`, () => {
      const o = mcp(code, {
        mcp_method: "ping",
        kind: "request",
        header_version: "2025-11-25",
        stripped: 3,
      });
      assert.equal("stripped" in o, false);
      assert.equal(o.mcp_method, "ping");
    });
    it(`${code} accepts the other method name and a notification`, () => {
      const o = mcp(code, {
        mcp_method: "other",
        kind: "notification",
        header_version: "2025-03-26",
      });
      assert.equal(o.mcp_method, "other");
      assert.equal(o.kind, "notification");
    });
  }
  for (const code of [
    "mcp.ok",
    "mcp.tool_error",
    "mcp.sdk_error",
    "mcp.aborted",
  ]) {
    it(`${code} carries every key including stripped`, () => {
      const o = mcp(code, {
        mcp_method: "initialize",
        kind: "request",
        header_version: "2025-06-18",
        requested_version: "2025-11-25",
        stripped: 5,
      });
      assert.equal(o.mcp_method, "initialize");
      assert.equal(o.kind, "request");
      assert.equal(o.header_version, "2025-06-18");
      assert.equal(o.requested_version, "2025-11-25");
      assert.equal(o.stripped, 5);
    });
    it(`${code} without extra is unchanged`, () => {
      const o = mcp(code, undefined);
      assert.deepEqual(
        Object.keys(o)
          .filter((k) => !["ts", "route", "status"].includes(k))
          .sort(),
        BASE_KEYS,
      );
    });
  }
  it("stripped accepts 0 and 1024", () => {
    for (const n of [0, 1024]) {
      const o = mcp("mcp.ok", {
        mcp_method: "ping",
        kind: "request",
        header_version: "absent",
        stripped: n,
      });
      assert.equal(o.stripped, n);
    }
  });
  it("stripped outside 0 to 1024 or not an integer is not written", () => {
    for (const n of [-1, 1.5, 1025, Number.NaN, "3", null]) {
      const o = mcp("mcp.ok", {
        mcp_method: "ping",
        kind: "request",
        header_version: "absent",
        stripped: n,
      });
      assert.equal("stripped" in o, false, String(n));
    }
  });
  it("a kind outside request, notification, other is not written", () => {
    const o = mcp("mcp.ok", {
      mcp_method: "ping",
      kind: "x",
      header_version: "absent",
    });
    assert.equal("kind" in o, false);
    assert.equal(o.mcp_method, "ping");
  });
  it("an unlisted mcp_method is not written", () => {
    const o = mcp("mcp.method", {
      mcp_method: "MARKER-method",
      kind: "request",
      header_version: "absent",
    });
    assert.equal("mcp_method" in o, false);
    assert.equal(JSON.stringify(o).includes("MARKER"), false);
  });
  it("every method in the table is written, a non-string is not", () => {
    const o = mcp("mcp.method", {
      mcp_method: "tools/call",
      kind: "request",
      header_version: "absent",
    });
    assert.equal(o.mcp_method, "tools/call");
    for (const bad of [1, null, {}, ["ping"]]) {
      const p = mcp("mcp.method", { mcp_method: bad, kind: "request" });
      assert.equal("mcp_method" in p, false);
    }
  });
  it("header_version outside the supported set or absent is not written", () => {
    for (const bad of ["1999-01-01", "MARKER-hv", 5, "other"]) {
      const o = mcp("mcp.ok", {
        mcp_method: "ping",
        kind: "request",
        header_version: bad,
      });
      assert.equal("header_version" in o, false, String(bad));
    }
    const ok = mcp("mcp.ok", {
      mcp_method: "ping",
      kind: "request",
      header_version: "2024-11-05",
    });
    assert.equal(ok.header_version, "2024-11-05");
  });
  it("requested_version outside the supported set or other is not written", () => {
    for (const bad of ["1999-01-01", "MARKER-rv", 5, "absent"]) {
      const o = mcp("mcp.params", {
        mcp_method: "initialize",
        kind: "request",
        requested_version: bad,
      });
      assert.equal("requested_version" in o, false, String(bad));
    }
  });
  it("requested_version needs mcp_method initialize", () => {
    for (const method of ["ping", "other", undefined]) {
      const o = mcp("mcp.ok", {
        mcp_method: method,
        kind: "request",
        requested_version: "2025-11-25",
      });
      assert.equal("requested_version" in o, false, String(method));
    }
  });
  it("every other code writes none of the keys", () => {
    for (const code of [
      "mcp.auth_failed",
      "mcp.origin",
      "mcp.rate_limited",
      "mcp.key_state",
      "mcp.not_found",
      "mcp.http_method",
      "mcp.media_type",
      "mcp.expectation",
      "mcp.protocol_version",
      "mcp.too_large",
      "mcp.bad_json",
      "mcp.limits",
      "deny.not_enabled",
      "ingest.ok",
    ]) {
      const o = mcp(code, {
        mcp_method: "initialize",
        kind: "request",
        requested_version: "2025-11-25",
        header_version: "2025-11-25",
        stripped: 1,
      });
      assert.deepEqual(extras(o), [], code);
    }
  });
  it("mcp.aborted with no extra writes none", () => {
    const o = mcp("mcp.aborted", undefined);
    assert.deepEqual(extras(o), []);
  });
  it("ingest codes still ignore the mcp keys", () => {
    const o = mcp("ingest.stored", {
      dropped: 2,
      mcp_method: "ping",
      stripped: 1,
    });
    assert.equal(o.dropped, 2);
    assert.deepEqual(extras(o), []);
  });
  it("mcp codes ignore the ingest keys and unknown keys", () => {
    const o = mcp("mcp.ok", {
      mcp_method: "ping",
      kind: "request",
      header_version: "absent",
      dropped: 1,
      field: "lat",
      issue: "range",
      other: "MARKER-k",
    });
    assert.equal("dropped" in o, false);
    assert.equal("field" in o, false);
    assert.equal("issue" in o, false);
    assert.equal(JSON.stringify(o).includes("MARKER"), false);
  });
});
