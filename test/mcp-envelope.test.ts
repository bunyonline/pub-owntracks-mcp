import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { checkEnvelope, requestedVersion } from "../src/mcp/envelope.ts";
import { METHOD_NAMES, PROTOCOL_VERSIONS } from "../src/mcp/tables.ts";

const MARKER = "MARKER-9c41e7";

function init(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: { roots: {} },
      clientInfo: { name: "claude", version: "1.0" },
    },
    ...over,
  };
}

function call(
  params: unknown = { name: "get_current_location" },
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return { jsonrpc: "2.0", id: 2, method: "tools/call", params, ...over };
}

describe("tables", () => {
  it("PROTOCOL_VERSIONS equals the SDK's SUPPORTED_PROTOCOL_VERSIONS", () => {
    assert.deepEqual([...PROTOCOL_VERSIONS], [...SUPPORTED_PROTOCOL_VERSIONS]);
  });
  it("METHOD_NAMES has the 31 table entries", () => {
    assert.equal(METHOD_NAMES.size, 31);
    for (const m of [
      "initialize",
      "ping",
      "tools/list",
      "tools/call",
      "notifications/initialized",
      "notifications/elicitation/complete",
      "tasks/cancel",
    ]) {
      assert.equal(METHOD_NAMES.has(m), true, m);
    }
    assert.equal(METHOD_NAMES.has("other"), false);
  });
});

describe("envelope failures", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["jsonrpc 1.0", { jsonrpc: "1.0", id: 1, method: "ping" }],
    ["jsonrpc missing", { id: 1, method: "ping" }],
    ["jsonrpc a number", { jsonrpc: 2, id: 1, method: "ping" }],
    ["method missing", { jsonrpc: "2.0", id: 1 }],
    ["method a number", { jsonrpc: "2.0", id: 1, method: 5 }],
    ["method empty", { jsonrpc: "2.0", id: 1, method: "" }],
    ["method 65 characters", { jsonrpc: "2.0", id: 1, method: "a".repeat(65) }],
    ["id null", { jsonrpc: "2.0", id: null, method: "ping" }],
    ["id 1.5", { jsonrpc: "2.0", id: 1.5, method: "ping" }],
    ["id true", { jsonrpc: "2.0", id: true, method: "ping" }],
    ["id object", { jsonrpc: "2.0", id: {}, method: "ping" }],
    ["id array", { jsonrpc: "2.0", id: [1], method: "ping" }],
    ["id empty string", { jsonrpc: "2.0", id: "", method: "ping" }],
    [
      "id 65 characters",
      { jsonrpc: "2.0", id: "a".repeat(65), method: "ping" },
    ],
    ["id 2**53", { jsonrpc: "2.0", id: 2 ** 53, method: "ping" }],
    ["params an array", { jsonrpc: "2.0", id: 1, method: "ping", params: [] }],
    ["params null", { jsonrpc: "2.0", id: 1, method: "ping", params: null }],
    ["params a string", { jsonrpc: "2.0", id: 1, method: "ping", params: "x" }],
    ["client result", { jsonrpc: "2.0", id: 1, result: {} }],
    [
      "client error",
      { jsonrpc: "2.0", id: 1, error: { code: 1, message: "m" } },
    ],
    ["empty object", {}],
  ];
  for (const [name, value] of cases) {
    it(name, () => {
      assert.deepEqual(checkEnvelope(value), { ok: false, code: "envelope" });
    });
  }
  it("ids at the limits pass the envelope", () => {
    for (const id of ["a", "a".repeat(64), 0, -1, Number.MAX_SAFE_INTEGER]) {
      const r = checkEnvelope({ jsonrpc: "2.0", id, method: "ping" });
      assert.equal(r.ok, true, String(id));
    }
  });
  it("a 64-character method passes the envelope (then is not listed)", () => {
    const r = checkEnvelope({
      jsonrpc: "2.0",
      id: 1,
      method: "a".repeat(64),
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "method");
  });
  it("an envelope failure carries no caller text", () => {
    const r = checkEnvelope({ jsonrpc: "2.0", id: 1, result: MARKER });
    assert.equal(JSON.stringify(r).includes(MARKER), false);
  });
});

describe("method allowlist", () => {
  const unlisted = [
    "resources/list",
    "prompts/list",
    "logging/setLevel",
    "sampling/createMessage",
    "completion/complete",
    "roots/list",
    "elicitation/create",
    "tasks/get",
    "notifications/cancelled",
    MARKER,
  ];
  for (const method of unlisted) {
    it(`request ${method.slice(0, 20)} is a method failure`, () => {
      assert.deepEqual(checkEnvelope({ jsonrpc: "2.0", id: 7, method }), {
        ok: false,
        code: "method",
        method,
        id: 7,
        isRequest: true,
      });
    });
    it(`notification ${method.slice(0, 20)} is a method failure`, () => {
      assert.deepEqual(checkEnvelope({ jsonrpc: "2.0", method }), {
        ok: false,
        code: "method",
        method,
        isRequest: false,
      });
    });
  }
  it("tools/call as a notification", () => {
    const r = checkEnvelope({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "get_current_location" },
    });
    assert.deepEqual(r, {
      ok: false,
      code: "method",
      method: "tools/call",
      isRequest: false,
    });
  });
  it("notifications/initialized with an id", () => {
    const r = checkEnvelope({
      jsonrpc: "2.0",
      id: "abc",
      method: "notifications/initialized",
    });
    assert.deepEqual(r, {
      ok: false,
      code: "method",
      method: "notifications/initialized",
      id: "abc",
      isRequest: true,
    });
  });
  it("initialize, ping and tools/list as notifications", () => {
    for (const method of ["initialize", "ping", "tools/list"]) {
      const r = checkEnvelope({ jsonrpc: "2.0", method });
      assert.equal(r.ok, false, method);
      if (!r.ok) assert.equal(r.code, "method");
    }
  });
  it("the method check comes before the params check", () => {
    const r = checkEnvelope({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/list",
      params: { x: 1 },
    });
    assert.equal(r.ok === false && r.code, "method");
  });
});

describe("params failures", () => {
  function params(value: Record<string, unknown>, id?: unknown) {
    const r = checkEnvelope(value);
    assert.equal(r.ok, false);
    if (r.ok) throw new Error("unreachable");
    assert.equal(r.code, "params");
    if (id !== undefined) {
      assert.equal("id" in r && r.id, id);
    }
    return r;
  }
  it("initialize without params", () => {
    const r = params({ jsonrpc: "2.0", id: 4, method: "initialize" }, 4);
    assert.deepEqual(r, {
      ok: false,
      code: "params",
      method: "initialize",
      id: 4,
      isRequest: true,
    });
  });
  it("initialize without clientInfo", () => {
    params(init({ params: { protocolVersion: "2025-06-18" } }));
  });
  it("initialize without protocolVersion", () => {
    params(init({ params: { clientInfo: { name: "a", version: "b" } } }));
  });
  it("initialize with a 33-character protocolVersion", () => {
    params(
      init({
        params: {
          protocolVersion: "x".repeat(33),
          clientInfo: { name: "a", version: "b" },
        },
      }),
    );
  });
  it("initialize with a 32-character protocolVersion is accepted", () => {
    const r = checkEnvelope(
      init({
        params: {
          protocolVersion: "x".repeat(32),
          clientInfo: { name: "a", version: "b" },
        },
      }),
    );
    assert.equal(r.ok, true);
  });
  it("initialize with empty or wrong-typed fields", () => {
    for (const p of [
      { protocolVersion: "", clientInfo: { name: "a", version: "b" } },
      { protocolVersion: 1, clientInfo: { name: "a", version: "b" } },
      { protocolVersion: "v", clientInfo: { name: "", version: "b" } },
      { protocolVersion: "v", clientInfo: { name: "a", version: "" } },
      { protocolVersion: "v", clientInfo: { name: "a" } },
      { protocolVersion: "v", clientInfo: { version: "b" } },
      { protocolVersion: "v", clientInfo: "x" },
      { protocolVersion: "v", clientInfo: null },
      { protocolVersion: "v", clientInfo: [] },
      {
        protocolVersion: "v",
        clientInfo: { name: "n".repeat(129), version: "b" },
      },
      {
        protocolVersion: "v",
        clientInfo: { name: "a", version: "v".repeat(129) },
      },
      { protocolVersion: "v", clientInfo: { name: 1, version: "b" } },
    ]) {
      params(init({ params: p }));
    }
  });
  it("initialize clientInfo at 128 characters is accepted", () => {
    const r = checkEnvelope(
      init({
        params: {
          protocolVersion: "v",
          clientInfo: { name: "n".repeat(128), version: "v".repeat(128) },
        },
      }),
    );
    assert.equal(r.ok, true);
  });
  it("tools/call without params", () => {
    params({ jsonrpc: "2.0", id: 5, method: "tools/call" }, 5);
  });
  it("tools/call with another name", () => {
    params(call({ name: "other_tool" }));
    params(call({ name: MARKER }));
    params(call({ name: 5 }));
    params(call({}));
  });
  it("tools/call with non-empty or non-object arguments", () => {
    params(call({ name: "get_current_location", arguments: { a: 1 } }));
    params(call({ name: "get_current_location", arguments: [] }));
    params(call({ name: "get_current_location", arguments: null }));
    params(call({ name: "get_current_location", arguments: "x" }));
    params(call({ name: "get_current_location", arguments: { _meta: {} } }));
  });
  it("a params failure carries no caller text", () => {
    const r = checkEnvelope(call({ name: MARKER }));
    assert.equal(r.ok === false && r.code, "params");
    assert.equal(JSON.stringify(r).includes(MARKER), false);
  });
});

describe("built messages", () => {
  it("initialize keeps the four fields and sets capabilities to {}", () => {
    const r = checkEnvelope(init());
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.message, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "claude", version: "1.0" },
      },
    });
    assert.equal(r.method, "initialize");
    assert.equal(r.stripped, 0);
  });
  it("initialize without capabilities still gets {}", () => {
    const r = checkEnvelope(
      init({
        params: {
          protocolVersion: "2025-06-18",
          clientInfo: { name: "c", version: "1" },
        },
      }),
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(
      (r.message.params as Record<string, unknown>).capabilities,
      {},
    );
    assert.equal(r.stripped, 0);
  });
  it("unknown keys at every level and _meta are absent; stripped counts them", () => {
    const r = checkEnvelope({
      jsonrpc: "2.0",
      id: "abc",
      method: "initialize",
      extra1: MARKER,
      _meta: { progressToken: MARKER },
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { sampling: {}, [MARKER]: 1 },
        clientInfo: { name: "n", version: "v", title: MARKER, _meta: {} },
        _meta: { a: 1, b: 2 },
        extra2: MARKER,
        extra3: { deep: { deeper: MARKER } },
      },
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(JSON.stringify(r.message).includes(MARKER), false);
    assert.deepEqual(Object.keys(r.message), [
      "jsonrpc",
      "id",
      "method",
      "params",
    ]);
    assert.deepEqual(r.message, {
      jsonrpc: "2.0",
      id: "abc",
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "n", version: "v" },
      },
    });
    // top level: extra1, _meta (2); params: _meta, extra2, extra3 (3);
    // clientInfo: title, _meta (2); keys inside removed objects not counted.
    assert.equal(r.stripped, 7);
  });
  it("jsonrpc, result and error beside a method are removed", () => {
    const r = checkEnvelope({
      jsonrpc: "2.0",
      id: 3,
      method: "ping",
      result: MARKER,
      error: MARKER,
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.message, { jsonrpc: "2.0", id: 3, method: "ping" });
    assert.equal(r.stripped, 2);
  });
  for (const method of ["ping", "tools/list"]) {
    it(`${method} omits params and counts its keys`, () => {
      const none = checkEnvelope({ jsonrpc: "2.0", id: 9, method });
      assert.equal(none.ok, true);
      if (none.ok) {
        assert.deepEqual(none.message, { jsonrpc: "2.0", id: 9, method });
        assert.equal(none.stripped, 0);
      }
      const empty = checkEnvelope({
        jsonrpc: "2.0",
        id: 9,
        method,
        params: {},
      });
      assert.equal(empty.ok, true);
      if (empty.ok) {
        assert.deepEqual(empty.message, { jsonrpc: "2.0", id: 9, method });
        assert.equal(empty.stripped, 0);
      }
      const full = checkEnvelope({
        jsonrpc: "2.0",
        id: 9,
        method,
        params: { cursor: MARKER, _meta: { x: 1 } },
      });
      assert.equal(full.ok, true);
      if (full.ok) {
        assert.deepEqual(full.message, { jsonrpc: "2.0", id: 9, method });
        assert.equal(JSON.stringify(full.message).includes(MARKER), false);
        assert.equal(full.stripped, 2);
      }
    });
  }
  it("notifications/initialized is accepted without an id", () => {
    const r = checkEnvelope({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: { _meta: { a: 1 } },
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.message, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal("id" in r.message, false);
    assert.equal(r.stripped, 1);
  });
  it("tools/call builds the fixed params", () => {
    for (const p of [
      { name: "get_current_location" },
      { name: "get_current_location", arguments: {} },
    ]) {
      const r = checkEnvelope(call(p));
      assert.equal(r.ok, true);
      if (!r.ok) continue;
      assert.deepEqual(r.message, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_current_location", arguments: {} },
      });
      assert.equal(r.stripped, 0);
    }
  });
  it("tools/call strips _meta and unknown keys", () => {
    const r = checkEnvelope(
      call({
        name: "get_current_location",
        arguments: {},
        _meta: { progressToken: MARKER },
        task: { ttl: 1 },
      }),
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(JSON.stringify(r.message).includes(MARKER), false);
    assert.equal(r.stripped, 2);
  });
  it("the built message is a new object", () => {
    const input = init();
    const r = checkEnvelope(input);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.notEqual(r.message, input);
    assert.notEqual(r.message.params, input.params);
  });
  it("does not mutate its input", () => {
    const input = init({ extra: 1 });
    const copy = structuredClone(input);
    checkEnvelope(input);
    assert.deepEqual(input, copy);
  });
  it("a __proto__ key is just another stripped key", () => {
    const input = JSON.parse(
      '{"jsonrpc":"2.0","id":1,"method":"ping","__proto__":{"method":"x"}}',
    ) as Record<string, unknown>;
    const r = checkEnvelope(input);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.message, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(r.stripped, 1);
  });
});

describe("requestedVersion", () => {
  it("returns each supported version", () => {
    for (const v of PROTOCOL_VERSIONS) {
      assert.equal(
        requestedVersion(init({ params: { protocolVersion: v } })),
        v,
      );
    }
  });
  it("returns other for anything else", () => {
    for (const bad of [
      "1999-01-01",
      MARKER,
      "",
      5,
      null,
      undefined,
      {},
      ["2025-06-18"],
    ]) {
      assert.equal(
        requestedVersion(init({ params: { protocolVersion: bad } })),
        "other",
        String(bad),
      );
    }
  });
  it("returns other without params or with params of the wrong type", () => {
    assert.equal(
      requestedVersion({ jsonrpc: "2.0", method: "initialize" }),
      "other",
    );
    for (const p of [null, "2025-06-18", ["2025-06-18"], 5]) {
      assert.equal(requestedVersion(init({ params: p })), "other");
    }
  });
  it("returns other for an empty params object", () => {
    assert.equal(requestedVersion(init({ params: {} })), "other");
  });
});
