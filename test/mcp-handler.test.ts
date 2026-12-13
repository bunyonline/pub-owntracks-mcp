import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Logger, RequestCall } from "../src/log.ts";
import { PROTOCOL_VERSIONS } from "../src/mcp/tables.ts";
import { TOOL_DESCRIPTION } from "../src/mcp/tool.ts";
import type { Store } from "../src/store.ts";
import type { Harness, ParsedResponse } from "./helpers.ts";
import {
  connect,
  goodHeaders,
  MCP_HOST,
  parseResponses,
  raw,
  request,
  startHarness,
} from "./helpers.ts";

const MARKER = "MARKER-5c1e";
const GARBAGE = "GE T /x HTTP/1.1\r\n\r\n";
const ACCEPT = "application/json, text/event-stream";
const HOUR = 3_600_000;

// ---------------------------------------------------------------------------
// AC12 spies, installed for the whole file (asserted by the last test).
// ---------------------------------------------------------------------------

const spied: string[] = [];
const restore: Array<() => void> = [];

before(() => {
  for (const name of Object.keys(console)) {
    const fn = (console as unknown as Record<string, unknown>)[name];
    if (typeof fn !== "function") continue;
    const m = mock.method(
      console,
      name as "log",
      (() => {
        spied.push(`console.${name}`);
      }) as never,
    );
    restore.push(() => m.mock.restore());
  }
  const err = process.stderr.write.bind(process.stderr);
  const e = mock.method(process.stderr, "write", ((...args: unknown[]) => {
    spied.push("stderr.write");
    return (err as (...a: unknown[]) => boolean)(...args);
  }) as never);
  restore.push(() => e.mock.restore());
  const out = process.stdout.write.bind(process.stdout);
  const o = mock.method(process.stdout, "write", ((...args: unknown[]) => {
    if (typeof args[0] === "string") spied.push("stdout.write(string)");
    return (out as (...a: unknown[]) => boolean)(...args);
  }) as never);
  restore.push(() => o.mock.restore());
});

after(() => {
  for (const r of restore) r();
});

const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => unhandled.push(e);
before(() => {
  process.on("unhandledRejection", onUnhandled);
});
after(() => {
  process.off("unhandledRejection", onUnhandled);
});

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

let h: Harness;
let ipCounter = 0;

function nextIp(): string {
  ipCounter++;
  return `198.18.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

function reset(): void {
  h.calls.length = 0;
  h.lines.length = 0;
}

function lastCall(): RequestCall {
  return h.calls[h.calls.length - 1] as RequestCall;
}

function codes(): string[] {
  return h.calls.map((c) => c.code);
}

function rpc(
  method: string,
  id: number | string | null = 1,
  params?: unknown,
): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  });
}

const INIT_PARAMS = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "test-client", version: "1.0" },
};
const PING = rpc("ping");

interface PostOptions {
  /** `null` sends no token header. */
  token: string | null;
  body?: string | Buffer;
  /** Replace the default header of the same name; others are appended. */
  headers?: Array<[string, string]>;
  omit?: string[];
  ip?: string;
  method?: string;
  path?: string;
  host?: string;
}

function post(o: PostOptions): string {
  const body = o.body ?? PING;
  const defaults: Array<[string, string]> = [
    ["Host", o.host ?? MCP_HOST],
    ["CF-Connecting-IP", o.ip ?? nextIp()],
    ["Content-Type", "application/json"],
    ["Accept", ACCEPT],
    ["Content-Length", String(Buffer.byteLength(body))],
  ];
  if (o.token !== null) {
    defaults.splice(2, 0, ["Cf-Access-Jwt-Assertion", o.token]);
  }
  const extra = o.headers ?? [];
  const replaced = new Set([
    ...extra.map(([n]) => n.toLowerCase()),
    ...(o.omit ?? []).map((n) => n.toLowerCase()),
  ]);
  const headers = [
    ...defaults.filter(([n]) => !replaced.has(n.toLowerCase())),
    ...extra,
  ];
  const head = request(o.method ?? "POST", o.path ?? "/mcp", headers);
  return head + (typeof body === "string" ? body : body.toString("latin1"));
}

/** A request carrying a freshly signed valid token. */
async function authed(
  o: Partial<PostOptions> = {},
  sign?: Parameters<Harness["sign"]>[0],
): Promise<string> {
  return post({ ...o, token: await h.sign(sign) });
}

function tryParse(text: string): ParsedResponse[] | null {
  try {
    const all = parseResponses(text);
    return all.length > 0 ? all : null;
  } catch {
    return null;
  }
}

interface Exchange extends ParsedResponse {
  text: string;
  all: ParsedResponse[];
  /** The server closed the connection within the settle time. */
  closed: boolean;
}

/** One request on its own connection; waits for `responses` complete answers. */
async function send(
  data: string | Buffer,
  options: { port?: number; responses?: number; settleMs?: number } = {},
): Promise<Exchange> {
  const c = await connect(options.port ?? h.ports.mcp);
  c.send(Buffer.isBuffer(data) ? data : Buffer.from(data, "latin1"));
  const want = options.responses ?? 1;
  await c.waitFor((t) => (tryParse(t)?.length ?? 0) >= want, 3000);
  const closed = await c.closed(options.settleMs ?? 150);
  const text = c.text();
  c.destroy();
  const all = tryParse(text) ?? [];
  const first = all[0] ?? { status: null, headers: {}, body: "" };
  return { ...first, text, all, closed };
}

// biome-ignore lint/suspicious/noExplicitAny: test helper over fixed reply shapes
type Loose = Record<string, any>;

function parseJson(body: string): Loose {
  return JSON.parse(body) as Loose;
}

async function waitUntil(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return check();
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function mcpFields(line: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of [
    "mcp_method",
    "kind",
    "requested_version",
    "header_version",
    "stripped",
  ]) {
    if (k in line) out[k] = line[k];
  }
  return out;
}

function addPoint(over: Partial<Parameters<Store["put"]>[0]> = {}): void {
  h.store.put({
    lat: 51.5,
    lon: -0.25,
    tst: h.nowS() - 30,
    received_at: h.nowS() - 20,
    acc: 12,
    batt: 88,
    bs: 2,
    ...over,
  });
}

function nested(depth: number): string {
  return `{"jsonrpc":"2.0","id":1,"method":"ping","a":${"[".repeat(depth - 2)}${"]".repeat(depth - 2)}}`;
}

// ---------------------------------------------------------------------------
// Auth, rate limits and the pre-body steps (AC8, AC9).
// ---------------------------------------------------------------------------

describe("authentication and the early rows", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  beforeEach(reset);

  const methods = ["GET", "POST", "PUT", "DELETE", "OPTIONS", "HEAD", "PATCH"];
  const paths = ["/", "/mcp", "/mcp/", "/mcp?x=1", "/pub", "/x?y=z"];
  for (const method of methods) {
    for (const path of paths) {
      it(`${method} ${path} without a token -> 401 before anything else`, async () => {
        const r = await send(
          post({ token: null, method, path, body: "", ip: nextIp() }),
        );
        assert.equal(r.status, 401);
        assert.equal(r.body, "");
        assert.equal(r.headers["content-length"], "0");
        assert.equal(r.headers["www-authenticate"], "Bearer");
        assert.equal(r.headers.connection, "close");
        assert.equal(r.headers["content-type"], undefined);
        assert.ok(r.closed);
        assert.equal(lastCall().code, "mcp.auth_failed");
        assert.equal(lastCall().listener, "mcp");
        assert.equal(lastCall().sampled, true);
        assert.equal(lastCall().status, 401);
      });
    }
  }

  it("uses the client-key tag and the peer tag as ingest does", async () => {
    await send(request("GET", "/", goodHeaders(MCP_HOST, "2001:db8:1:2::5")));
    const first = lastCall();
    assert.equal(first.code, "mcp.auth_failed");
    h.advance(61_000);
    await send(
      request("GET", "/", goodHeaders(MCP_HOST, "2001:db8:1:2:ffff::9")),
    );
    assert.equal(lastCall().tag, first.tag, "same /64, same tag");
    await send(request("GET", "/", goodHeaders(MCP_HOST, "2001:db8:1:3::5")));
    assert.notEqual(lastCall().tag, first.tag);
    h.advance(61_000);
    await send(request("GET", "/", [["Host", MCP_HOST]]));
    const failure = lastCall();
    assert.equal(failure.code, "client_ip.missing");
    assert.notEqual(failure.tag, first.tag, "step-4 failures use the peer tag");
    assert.match(failure.tag, /^[0-9a-f]{8}$/);
  });

  it("never reads the body before auth: 1 MiB Content-Length, no body bytes", async () => {
    const r = await raw(
      h.ports.mcp,
      request("POST", "/mcp", [
        ...goodHeaders(MCP_HOST, nextIp()),
        ["Content-Length", "1048576"],
      ]),
    );
    assert.equal(r.status, 401);
    assert.equal(r.body, "");
    assert.ok(r.closed);
    assert.ok(r.ms < 1500, `answered at once (${r.ms} ms)`);
  });

  it("an uppercase variant of the right host passes to auth", async () => {
    const r = await send(
      request("GET", "/mcp", goodHeaders(MCP_HOST.toUpperCase(), nextIp())),
    );
    assert.equal(r.status, 401);
    assert.equal(lastCall().code, "mcp.auth_failed");
  });

  for (const ip of ["203.0.113.9", "2001:db8::1", "::ffff:203.0.113.9"]) {
    it(`a valid client address ${ip} goes on to auth`, async () => {
      h.advance(61_000);
      const r = await send(request("GET", "/mcp", goodHeaders(MCP_HOST, ip)));
      assert.equal(r.status, 401);
      assert.equal(lastCall().code, "mcp.auth_failed");
    });
  }

  const faults: Array<[string, () => Promise<string | null>]> = [
    ["a missing header", async () => null],
    ["an empty header", async () => ""],
    ["garbage", async () => "not-a-jwt"],
    [
      "another audience",
      async () => h.sign({ claims: { aud: ["0".repeat(64)] } }),
    ],
    [
      "another issuer",
      async () =>
        h.sign({ claims: { iss: "https://other.cloudflareaccess.com" } }),
    ],
    [
      "another email",
      async () => h.sign({ claims: { email: "other@example.test" } }),
    ],
    [
      "no email (service token)",
      async () => h.sign({ claims: { email: undefined } }),
    ],
    [
      "an expired token",
      async () => h.sign({ claims: { exp: h.nowS() - 100 } }),
    ],
    [
      "a stranger's signature",
      async () => h.sign({ key: await h.jwks.stranger() }),
    ],
  ];
  for (const [name, make] of faults) {
    it(`token fault: ${name} -> 401 mcp.auth_failed, counted`, async () => {
      const ip = nextIp();
      const token = await make();
      const r = await send(post({ token, ip }));
      assert.equal(r.status, 401);
      assert.equal(r.body, "");
      assert.equal(r.headers["www-authenticate"], "Bearer");
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.auth_failed");
      assert.equal(h.failLimiter.size() > 0, true);
    });
  }

  it("a valid token with a different email case passes", async () => {
    const r = await send(
      await authed({}, { claims: { email: "OWNER@Example.Test" } }),
    );
    assert.equal(r.status, 200);
  });
});

describe("rows 3 to 7a", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  beforeEach(reset);

  it("Origin -> 403, empty, close, mcp.origin sampled, before auth, not counted", async () => {
    const ip = nextIp();
    for (let i = 0; i < 12; i++) {
      h.advance(61_000);
      const r = await send(
        post({ token: null, ip, headers: [["Origin", "https://x.example"]] }),
      );
      assert.equal(r.status, 403, `try ${i}`);
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.origin");
      assert.equal(lastCall().sampled, true);
    }
    // Twelve Origin refusals never blocked the key.
    const ok = await send(await authed({ ip }));
    assert.equal(ok.status, 200);
  });

  it("Origin with a valid token is still 403", async () => {
    const r = await send(
      await authed({ headers: [["Origin", "https://claude.ai"]] }),
    );
    assert.equal(r.status, 403);
    assert.equal(lastCall().code, "mcp.origin");
  });

  it("Origin is answered before the rate limit", async () => {
    const ip = nextIp();
    for (let i = 0; i < 10; i++) await send(post({ token: null, ip }));
    const blocked = await send(await authed({ ip }));
    assert.equal(blocked.status, 429);
    const origin = await send(
      post({ token: null, ip, headers: [["Origin", "https://x.example"]] }),
    );
    assert.equal(origin.status, 403);
    assert.equal(lastCall().code, "mcp.origin");
  });

  it("10 token faults, then a valid token -> 429 with Retry-After; recovery after the window", async () => {
    const ip = nextIp();
    for (let i = 0; i < 10; i++) {
      const r = await send(post({ token: "garbage", ip }));
      assert.equal(r.status, 401, `fault ${i + 1}`);
    }
    const r = await send(await authed({ ip }));
    assert.equal(r.status, 429);
    assert.equal(r.body, "");
    assert.equal(r.headers["retry-after"], "600");
    assert.equal(r.headers.connection, "close");
    assert.equal(lastCall().code, "mcp.rate_limited");
    assert.equal(lastCall().sampled, true);
    h.advance(601_000);
    const again = await send(await authed({ ip }));
    assert.equal(again.status, 200);
  });

  it("10 unknown-kid 503s during the cooldown block the key-state bucket -> 429", async () => {
    const ip = nextIp();
    const kidToken = () => h.sign({ kid: "kid-unknown" });
    // The first unknown kid refreshes (still unknown): a token fault.
    const first = await send(post({ token: await kidToken(), ip }));
    assert.equal(first.status, 401);
    for (let i = 0; i < 10; i++) {
      const r = await send(post({ token: await kidToken(), ip }));
      assert.equal(r.status, 503, `try ${i + 1}`);
      assert.equal(r.body, "");
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.key_state");
      assert.equal(lastCall().sampled, true);
    }
    const blocked = await send(await authed({ ip }));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers["retry-after"], "600");
    h.advance(601_000);
    const ok = await send(await authed({ ip }));
    assert.equal(ok.status, 200);
  });

  it("Retry-After is the larger of the two buckets, in either order", async () => {
    for (const first of ["fail", "keyState"] as const) {
      const ip = nextIp();
      const older = first === "fail" ? h.failLimiter : h.keyStateLimiter;
      const newer = first === "fail" ? h.keyStateLimiter : h.failLimiter;
      for (let i = 0; i < 10; i++) older.fail(ip);
      h.advance(200_000);
      for (let i = 0; i < 10; i++) newer.fail(ip);
      const blocked = await send(await authed({ ip }));
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers["retry-after"], "600", first);
      h.advance(601_000);
    }
  });

  it("an unauthenticated 404 or 405 never happens: auth comes first", async () => {
    const r = await send(
      post({ token: null, path: "/nothing", method: "PUT" }),
    );
    assert.equal(r.status, 401);
  });

  it("404 for a path other than /mcp, after auth, not sampled", async () => {
    for (const path of ["/", "/mcp/", "/MCP", "/mcp%2f", "/x?mcp"]) {
      const r = await send(await authed({ path }));
      assert.equal(r.status, 404, path);
      assert.equal(r.body, "");
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.not_found");
      assert.equal(lastCall().sampled, false);
    }
  });

  it("405 with Allow: POST for another method on /mcp, after auth", async () => {
    for (const method of ["GET", "DELETE", "PUT", "OPTIONS"]) {
      const r = await send(await authed({ method, body: "" }));
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.allow, "POST");
      assert.equal(r.body, "");
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.http_method");
      assert.equal(lastCall().sampled, false);
    }
  });

  it("/mcp?query is still the MCP path", async () => {
    const r = await send(await authed({ path: "/mcp?x=1" }));
    assert.equal(r.status, 200);
  });

  const media: Array<[string, Array<[string, string]>, string[]]> = [
    ["Content-Encoding: gzip", [["Content-Encoding", "gzip"]], []],
    ["Content-Encoding: identity", [["Content-Encoding", "identity"]], []],
    ["no Content-Type", [], ["content-type"]],
    ["text/plain", [["Content-Type", "text/plain"]], []],
    [
      "a utf-16 charset",
      [["Content-Type", "application/json; charset=utf-16"]],
      [],
    ],
    ["application/jsonx", [["Content-Type", "application/jsonx"]], []],
  ];
  for (const [name, headers, omit] of media) {
    it(`415 for ${name}`, async () => {
      const r = await send(await authed({ headers, omit }));
      assert.equal(r.status, 415);
      assert.equal(r.body, "");
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.media_type");
      assert.equal(lastCall().sampled, false);
    });
  }

  it("a JSON Content-Type with the utf-8 charset passes", async () => {
    const r = await send(
      await authed({
        headers: [["Content-Type", "application/json; charset=utf-8"]],
      }),
    );
    assert.equal(r.status, 200);
  });

  it("MCP-Protocol-Version outside the set, and a duplicate -> 400, empty", async () => {
    const cases: Array<Array<[string, string]>> = [
      [["MCP-Protocol-Version", "1999-01-01"]],
      [["MCP-Protocol-Version", ""]],
      [["MCP-Protocol-Version", `${PROTOCOL_VERSIONS[0]}x`]],
      [
        ["MCP-Protocol-Version", "2025-11-25"],
        ["MCP-Protocol-Version", "2025-11-25"],
      ],
      [
        ["MCP-Protocol-Version", "2025-11-25"],
        ["mcp-protocol-version", "2025-06-18"],
      ],
    ];
    for (const headers of cases) {
      const r = await send(await authed({ headers }));
      assert.equal(r.status, 400, JSON.stringify(headers));
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.protocol_version");
      assert.equal(lastCall().sampled, false);
    }
  });

  it("every supported MCP-Protocol-Version passes step 7a", async () => {
    for (const v of PROTOCOL_VERSIONS) {
      const r = await send(
        await authed({ headers: [["MCP-Protocol-Version", v]] }),
      );
      assert.equal(r.status, 200, v);
    }
  });

  it("the earlier row wins: auth over 415, 415 over 7a", async () => {
    const a = await send(
      post({
        token: null,
        headers: [
          ["Content-Type", "text/plain"],
          ["MCP-Protocol-Version", "1999-01-01"],
        ],
      }),
    );
    assert.equal(a.status, 401);
    const b = await send(
      await authed({
        headers: [
          ["Content-Type", "text/plain"],
          ["MCP-Protocol-Version", "1999-01-01"],
        ],
      }),
    );
    assert.equal(b.status, 415);
  });
});

// ---------------------------------------------------------------------------
// Body rows (8 to 10a).
// ---------------------------------------------------------------------------

describe("body rows", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  beforeEach(reset);

  const padded = (n: number): string => {
    const base = PING;
    return base + " ".repeat(n - Buffer.byteLength(base));
  };

  it("413 over 64 KiB; exactly 64 KiB passes", async () => {
    const big = await send(await authed({ body: padded(65_537) }));
    assert.equal(big.status, 413);
    assert.equal(big.body, "");
    assert.equal(big.headers.connection, "close");
    assert.equal(lastCall().code, "mcp.too_large");
    assert.equal(lastCall().sampled, false);
    const exact = await send(await authed({ body: padded(65_536) }));
    assert.equal(exact.status, 200);
  });

  const bad: Array<[string, string | Buffer]> = [
    ["empty body", ""],
    ["truncated JSON", '{"jsonrpc":'],
    ["invalid UTF-8", Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])],
    ["a top-level array", `[${PING}]`],
    ["a top-level string", '"x"'],
    ["null", "null"],
    ["a number", "7"],
  ];
  for (const [name, body] of bad) {
    it(`400 mcp.bad_json for ${name}, connection kept`, async () => {
      const r = await send(await authed({ body }));
      assert.equal(r.status, 400);
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.notEqual(r.headers.connection, "close");
      assert.equal(r.closed, false);
      assert.equal(lastCall().code, "mcp.bad_json");
      assert.equal(lastCall().sampled, false);
      assert.deepEqual(mcpFields(h.parsed().at(-1) ?? {}), {});
    });
  }

  it("17 levels deep -> 400 mcp.limits; 16 levels passes the walk", async () => {
    const deep = await send(await authed({ body: nested(18) }));
    assert.equal(deep.status, 400);
    assert.equal(lastCall().code, "mcp.limits");
    assert.equal(deep.closed, false);
    assert.notEqual(deep.headers.connection, "close");
    const ok = await send(await authed({ body: nested(17) }));
    assert.equal(ok.status, 200);
  });

  it("more than 1,024 keys -> 400 mcp.limits", async () => {
    const o: Record<string, unknown> = {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    };
    for (let i = 0; i < 1021; i++) o[`k${i}`] = 1;
    const ok = await send(await authed({ body: JSON.stringify(o) }));
    assert.equal(ok.status, 200, "1,024 keys passes");
    o.extra1 = 1;
    const r = await send(await authed({ body: JSON.stringify(o) }));
    assert.equal(r.status, 400);
    assert.equal(lastCall().code, "mcp.limits");
  });

  const envelopes: Array<[string, string]> = [
    ["jsonrpc 1.0", '{"jsonrpc":"1.0","id":1,"method":"ping"}'],
    ["no jsonrpc", '{"id":1,"method":"ping"}'],
    ["no method", '{"jsonrpc":"2.0","id":1}'],
    ["a numeric method", '{"jsonrpc":"2.0","id":1,"method":5}'],
    ["id null", '{"jsonrpc":"2.0","id":null,"method":"ping"}'],
    ["id 1.5", '{"jsonrpc":"2.0","id":1.5,"method":"ping"}'],
    ["id true", '{"jsonrpc":"2.0","id":true,"method":"ping"}'],
    ["id an object", '{"jsonrpc":"2.0","id":{},"method":"ping"}'],
    ["a client response", '{"jsonrpc":"2.0","id":1,"result":{}}'],
    ["params an array", '{"jsonrpc":"2.0","id":1,"method":"ping","params":[]}'],
  ];
  for (const [name, body] of envelopes) {
    it(`400 mcp.envelope for ${name}`, async () => {
      const r = await send(await authed({ body }));
      assert.equal(r.status, 400);
      assert.equal(r.body, "");
      assert.equal(r.closed, false);
      assert.notEqual(r.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.envelope");
      assert.equal(lastCall().sampled, false);
      assert.deepEqual(mcpFields(h.parsed().at(-1) ?? {}), {
        kind: "other",
        header_version: "absent",
      });
    });
  }

  it("-32601 for an unlisted request method: HTTP 200, exact body", async () => {
    const r = await send(await authed({ body: rpc("resources/list", 7) }));
    assert.equal(r.status, 200);
    assert.equal(r.headers["content-type"], "application/json");
    assert.equal(
      r.body,
      '{"jsonrpc":"2.0","id":7,"error":{"code":-32601,"message":"Method not found"}}',
    );
    assert.equal(
      r.headers["content-length"],
      String(Buffer.byteLength(r.body)),
    );
    assert.equal(r.closed, false);
    assert.equal(lastCall().code, "mcp.method");
    assert.equal(lastCall().sampled, false);
    assert.equal(lastCall().status, 200);
  });

  it("-32601 echoes the validated id: a string id too", async () => {
    const r = await send(await authed({ body: rpc("prompts/list", "abc") }));
    assert.equal(
      r.body,
      '{"jsonrpc":"2.0","id":"abc","error":{"code":-32601,"message":"Method not found"}}',
    );
  });

  it("an unlisted notification -> 202, empty", async () => {
    const r = await send(
      await authed({ body: rpc("notifications/cancelled", null, {}) }),
    );
    assert.equal(r.status, 202);
    assert.equal(r.body, "");
    assert.equal(r.closed, false);
    assert.equal(lastCall().code, "mcp.method");
  });

  it("a notification method sent as a request, and tools/call as a notification, are method failures", async () => {
    const a = await send(
      await authed({ body: rpc("notifications/initialized", 3) }),
    );
    assert.equal(a.status, 200);
    assert.ok(a.body.includes('"code":-32601'));
    const b = await send(
      await authed({
        body: rpc("tools/call", null, { name: "get_current_location" }),
      }),
    );
    assert.equal(b.status, 202);
    assert.equal(b.body, "");
  });

  it("-32602 for params failures", async () => {
    const bodies = [
      rpc("tools/call", 4, { name: "other_tool" }),
      rpc("tools/call", 4, {
        name: "get_current_location",
        arguments: { a: 1 },
      }),
      rpc("tools/call", 4),
      rpc("initialize", 4),
      rpc("initialize", 4, { protocolVersion: "2025-11-25" }),
      rpc("initialize", 4, { ...INIT_PARAMS, protocolVersion: "x".repeat(33) }),
    ];
    for (const body of bodies) {
      const r = await send(await authed({ body }));
      assert.equal(r.status, 200, body);
      assert.equal(
        r.body,
        '{"jsonrpc":"2.0","id":4,"error":{"code":-32602,"message":"Invalid params"}}',
      );
      assert.equal(lastCall().code, "mcp.params");
      assert.equal(lastCall().sampled, false);
    }
  });
});

// ---------------------------------------------------------------------------
// The happy path and the SDK rows (AC8, AC13).
// ---------------------------------------------------------------------------

describe("the SDK path", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  beforeEach(reset);

  it("initialize, notifications/initialized, tools/list, tools/call, ping", async () => {
    addPoint();
    const init = await send(
      await authed({ body: rpc("initialize", 1, INIT_PARAMS) }),
    );
    assert.equal(init.status, 200);
    assert.equal(init.headers["content-type"], "application/json");
    assert.equal(
      init.headers["content-length"],
      String(Buffer.byteLength(init.body)),
    );
    assert.equal(init.headers["mcp-session-id"], undefined);
    assert.equal(init.headers["access-control-allow-origin"], undefined);
    assert.equal(init.closed, false);
    const initBody = parseJson(init.body);
    assert.equal(initBody.id, 1);
    assert.deepEqual(initBody.result.serverInfo, {
      name: "owntracks-mcp",
      version: "1.0.0",
    });
    assert.deepEqual(Object.keys(initBody.result.capabilities), ["tools"]);
    assert.equal(lastCall().code, "mcp.ok");

    const note = await send(
      await authed({ body: rpc("notifications/initialized", null) }),
    );
    assert.equal(note.status, 202);
    assert.equal(note.body, "");
    assert.equal(note.closed, false);
    assert.equal(lastCall().code, "mcp.ok");

    const list = await send(await authed({ body: rpc("tools/list", 2) }));
    assert.equal(list.status, 200);
    const tools = parseJson(list.body).result.tools as Loose[];
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.name, "get_current_location");
    assert.equal(tools[0]?.description, TOOL_DESCRIPTION);
    assert.equal(tools[0]?.title, "Get current location");

    const call = await send(
      await authed({
        body: rpc("tools/call", 3, {
          name: "get_current_location",
          arguments: {},
        }),
      }),
    );
    assert.equal(call.status, 200);
    const result = parseJson(call.body).result;
    assert.equal(result.structuredContent.status, "ok");
    assert.equal(result.structuredContent.latitude, 51.5);
    assert.equal(result.structuredContent.longitude, -0.25);
    assert.equal(result.structuredContent.battery_status, "charging");
    assert.equal(result.structuredContent.age_seconds, 30);
    assert.equal(
      result.content[0].text,
      JSON.stringify(result.structuredContent),
    );
    assert.equal(result.isError, undefined);

    const ping = await send(await authed({ body: rpc("ping", 4) }));
    assert.equal(ping.status, 200);
    assert.deepEqual(parseJson(ping.body).result, {});
    assert.deepEqual(codes(), [
      "mcp.ok",
      "mcp.ok",
      "mcp.ok",
      "mcp.ok",
      "mcp.ok",
    ]);
  });

  it("no location yet: the no_location result", async () => {
    const h2 = await startHarness();
    const saved = h;
    h = h2;
    try {
      const r = await send(
        await authed({
          body: rpc("tools/call", 1, { name: "get_current_location" }),
        }),
      );
      const result = parseJson(r.body).result;
      assert.deepEqual(result.structuredContent, { status: "no_location" });
      assert.equal(
        result.content[0].text,
        "No location has been reported yet.",
      );
    } finally {
      h = saved;
      await h2.close();
    }
  });

  it("the Accept header: both types in one header, in two headers, or not enough", async () => {
    const one = await send(await authed());
    assert.equal(one.status, 200);
    const two = await send(
      await authed({
        headers: [
          ["Accept", "application/json"],
          ["Accept", "text/event-stream"],
        ],
      }),
    );
    assert.equal(two.status, 200);
    for (const headers of [
      [["Accept", "application/json"]],
      [["Accept", "text/event-stream"]],
      [["Accept", "*/*"]],
    ] as Array<Array<[string, string]>>) {
      const r = await send(await authed({ headers }));
      assert.equal(r.status, 406, JSON.stringify(headers));
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.sdk_error");
      assert.equal(lastCall().sampled, false);
    }
    const none = await send(await authed({ omit: ["accept"] }));
    assert.equal(none.status, 406);
    assert.equal(none.body, "");
  });

  it("read-only: one tool, and resources and prompts are method failures", async () => {
    const before = JSON.stringify(h.store.get());
    for (const m of ["resources/list", "prompts/list", "logging/setLevel"]) {
      const r = await send(await authed({ body: rpc(m, 9) }));
      assert.equal(parseJson(r.body).error.code, -32601, m);
    }
    assert.equal(JSON.stringify(h.store.get()), before);
  });

  it("every logged line for a request carries the method fields as the plan says", async () => {
    const cases: Array<{
      body: string;
      headers?: Array<[string, string]>;
      code: string;
      fields: Record<string, unknown>;
    }> = [
      {
        body: PING,
        code: "mcp.ok",
        fields: {
          mcp_method: "ping",
          kind: "request",
          header_version: "absent",
          stripped: 0,
        },
      },
      {
        body: PING,
        headers: [["MCP-Protocol-Version", "2025-06-18"]],
        code: "mcp.ok",
        fields: {
          mcp_method: "ping",
          kind: "request",
          header_version: "2025-06-18",
          stripped: 0,
        },
      },
      {
        body: rpc("notifications/initialized", null),
        code: "mcp.ok",
        fields: {
          mcp_method: "notifications/initialized",
          kind: "notification",
          header_version: "absent",
          stripped: 0,
        },
      },
      {
        body: rpc("initialize", 1, INIT_PARAMS),
        code: "mcp.ok",
        fields: {
          mcp_method: "initialize",
          kind: "request",
          header_version: "absent",
          requested_version: "2025-11-25",
          stripped: 0,
        },
      },
      {
        body: rpc("initialize", 1, {
          ...INIT_PARAMS,
          protocolVersion: "1999-01-01",
        }),
        code: "mcp.ok",
        fields: {
          mcp_method: "initialize",
          kind: "request",
          header_version: "absent",
          requested_version: "other",
          stripped: 0,
        },
      },
      {
        body: rpc("initialize", 1),
        code: "mcp.params",
        fields: {
          mcp_method: "initialize",
          kind: "request",
          header_version: "absent",
          requested_version: "other",
        },
      },
      {
        body: rpc("tools/call", 1, { name: MARKER }),
        code: "mcp.params",
        fields: {
          mcp_method: "tools/call",
          kind: "request",
          header_version: "absent",
        },
      },
      {
        body: rpc("resources/list", 1),
        code: "mcp.method",
        fields: {
          mcp_method: "resources/list",
          kind: "request",
          header_version: "absent",
        },
      },
      {
        body: rpc(`resources/${MARKER}`, 1),
        code: "mcp.method",
        fields: {
          mcp_method: "other",
          kind: "request",
          header_version: "absent",
        },
      },
      {
        body: rpc("notifications/cancelled", null),
        headers: [["MCP-Protocol-Version", "2024-11-05"]],
        code: "mcp.method",
        fields: {
          mcp_method: "notifications/cancelled",
          kind: "notification",
          header_version: "2024-11-05",
        },
      },
      {
        body: '{"jsonrpc":"1.0","id":1,"method":"ping"}',
        code: "mcp.envelope",
        fields: { kind: "other", header_version: "absent" },
      },
      {
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          extra: 1,
          params: {
            ...INIT_PARAMS,
            other: 1,
            _meta: { a: 1 },
            clientInfo: { name: "n", version: "v", title: "t" },
          },
        }),
        code: "mcp.ok",
        fields: {
          mcp_method: "initialize",
          kind: "request",
          header_version: "absent",
          requested_version: "2025-11-25",
          stripped: 4,
        },
      },
      {
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "ping",
          params: { _meta: {}, a: 1 },
          MARKER: 1,
        }),
        code: "mcp.ok",
        fields: {
          mcp_method: "ping",
          kind: "request",
          header_version: "absent",
          stripped: 3,
        },
      },
    ];
    for (const c of cases) {
      reset();
      await send(await authed({ body: c.body, headers: c.headers ?? [] }));
      const lines = h.parsed();
      assert.equal(lines.length, 1, c.body);
      const line = lines[0] as Record<string, unknown>;
      assert.equal(line.code, c.code, c.body);
      assert.deepEqual(mcpFields(line), c.fields, c.body);
      assert.ok(!JSON.stringify(line).includes(MARKER));
    }
  });

  it("the method fields appear on no other code", async () => {
    reset();
    await send(post({ token: null }));
    await send(await authed({ method: "GET", body: "" }));
    await send(await authed({ body: "{" }));
    await send(await authed({ headers: [["Origin", "x"]] }));
    await send(await authed({ headers: [["MCP-Protocol-Version", "bad"]] }));
    assert.equal(h.lines.length, 5);
    for (const line of h.parsed()) {
      assert.deepEqual(mcpFields(line), {}, String(line.code));
    }
  });
});

// ---------------------------------------------------------------------------
// Injected transport and tool failures (AC8).
// ---------------------------------------------------------------------------

describe("injected transport", () => {
  interface Fake {
    handleRequest(
      request: Request,
      options: { parsedBody: unknown },
    ): Promise<Response>;
    close(): Promise<void> | void;
  }
  const state: { next: (() => Fake) | null; closes: number; seen: Request[] } =
    {
      next: null,
      closes: 0,
      seen: [],
    };
  const fake = (
    handle: (request: Request, parsed: unknown) => Promise<Response>,
  ): Fake => ({
    handleRequest: (request, options) => {
      state.seen.push(request);
      return handle(request, options.parsedBody);
    },
    close: () => {
      state.closes++;
    },
  });

  before(async () => {
    h = await startHarness({
      mcpTest: {
        transportFactory: () => {
          if (state.next === null) throw new Error("no transport prepared");
          return state.next();
        },
      },
    });
  });
  after(async () => {
    await h.close();
  });
  beforeEach(() => {
    reset();
    state.closes = 0;
    state.seen = [];
  });

  it("builds the web Request from three headers and the stripped message", async () => {
    let parsed: unknown;
    state.next = () =>
      fake(async (_r, p) => {
        parsed = p;
        return new Response(null, { status: 202 });
      });
    const r = await send(
      await authed({
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "ping",
          junk: 1,
        }),
        headers: [
          ["Accept", "application/json"],
          ["Accept", "text/event-stream"],
          ["MCP-Protocol-Version", "2025-06-18"],
          ["X-Other", "nope"],
        ],
      }),
    );
    assert.equal(r.status, 202);
    assert.equal(r.body, "");
    assert.equal(r.closed, false);
    assert.equal(lastCall().code, "mcp.ok");
    assert.deepEqual(parsed, { jsonrpc: "2.0", id: 1, method: "ping" });
    const req = state.seen[0] as Request;
    assert.equal(req.url, "http://localhost/mcp");
    assert.equal(req.method, "POST");
    assert.deepEqual([...req.headers.keys()].sort(), [
      "accept",
      "content-type",
      "mcp-protocol-version",
    ]);
    assert.equal(
      req.headers.get("accept"),
      "application/json, text/event-stream",
    );
    assert.equal(req.headers.get("mcp-protocol-version"), "2025-06-18");
    assert.equal(req.headers.get("content-type"), "application/json");
    assert.equal(state.closes >= 1, true, "closed");
  });

  const errors: Array<[string, () => Response, number]> = [
    [
      "a 400 with a marker body",
      () => new Response(`Error: ${MARKER}`, { status: 400 }),
      400,
    ],
    ["a 406", () => new Response(MARKER, { status: 406 }), 406],
    ["a 404", () => new Response(MARKER, { status: 404 }), 404],
    [
      "a 200 text/event-stream",
      () =>
        new Response(`data: ${MARKER}\n\n`, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      500,
    ],
    [
      "a 200 without a Content-Type",
      () =>
        new Response(MARKER, { status: 200, headers: { "Content-Type": "" } }),
      500,
    ],
    [
      "a 500 with a marker body",
      () => new Response(MARKER, { status: 500 }),
      500,
    ],
  ];
  for (const [name, make, status] of errors) {
    it(`${name} -> ${status}, empty body, close, mcp.sdk_error, marker absent`, async () => {
      state.next = () => fake(async () => make());
      const r = await send(await authed());
      assert.equal(r.status, status);
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.equal(r.headers.connection, "close");
      assert.ok(!r.text.includes(MARKER));
      assert.equal(lastCall().code, "mcp.sdk_error");
      assert.equal(lastCall().sampled, false);
      assert.equal(lastCall().status, status);
      assert.ok(state.closes >= 1);
      assert.ok(!h.lines.join("").includes(MARKER));
    });
  }

  it("a body whose cancel() rejects is still discarded", async () => {
    state.next = () =>
      fake(async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode(MARKER));
          },
          cancel() {
            throw new Error(`cancel ${MARKER}`);
          },
        });
        return new Response(body, { status: 400 });
      });
    const r = await send(await authed());
    assert.equal(r.status, 400);
    assert.equal(r.body, "");
    await sleep(50);
    assert.deepEqual(unhandled, []);
  });

  it("a 200 JSON body is read and rewritten with the fixed headers", async () => {
    state.next = () =>
      fake(
        async () =>
          new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "X-Leak": MARKER,
            },
          }),
      );
    const r = await send(await authed());
    assert.equal(r.status, 200);
    assert.equal(r.body, '{"jsonrpc":"2.0","id":1,"result":{}}');
    assert.equal(r.headers["content-type"], "application/json");
    assert.equal(r.headers["x-leak"], undefined);
    assert.equal(lastCall().code, "mcp.ok");
    assert.ok(state.closes >= 1);
  });

  it("a 200 JSON body over 256 KiB -> 500, empty, mcp.sdk_error", async () => {
    state.next = () =>
      fake(
        async () =>
          new Response("x".repeat(256 * 1024 + 1), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      );
    const r = await send(await authed());
    assert.equal(r.status, 500);
    assert.equal(r.body, "");
    assert.equal(r.headers.connection, "close");
    assert.equal(lastCall().code, "mcp.sdk_error");
    const ok = await (async () => {
      state.next = () =>
        fake(
          async () =>
            new Response("x".repeat(256 * 1024), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        );
      return send(await authed());
    })();
    assert.equal(ok.status, 200);
    assert.equal(ok.body.length, 256 * 1024);
  });

  it("a transport that throws -> 500 internal.error, nothing leaked, next request fine", async () => {
    state.next = () =>
      fake(async () => {
        throw new Error(`boom ${MARKER}`);
      });
    const r = await send(await authed());
    assert.equal(r.status, 500);
    assert.equal(r.body, "");
    assert.equal(lastCall().code, "internal.error");
    assert.ok(state.closes >= 1, "closed on the error path too");
    assert.ok(!h.lines.join("").includes(MARKER));
    state.next = () => fake(async () => new Response(null, { status: 202 }));
    const next = await send(await authed());
    assert.equal(next.status, 202);
  });

  it("the client leaves while the transport has not answered -> one mcp.aborted, closed, no write", async () => {
    const never = gate();
    state.next = () => fake(() => never.promise.then(() => new Response(null)));
    const c = await connect(h.ports.mcp);
    c.send(await authed());
    assert.ok(await waitUntil(() => state.seen.length === 1));
    c.destroy();
    assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
    assert.ok(await waitUntil(() => state.closes >= 1));
    never.release();
    await sleep(50);
    assert.deepEqual(codes(), ["mcp.aborted"]);
    assert.equal(lastCall().status, 0);
    assert.equal(h.parsed()[0]?.level, "warn");
    assert.equal(c.text(), "");
    assert.deepEqual(unhandled, []);
  });

  it("a rejecting handleRequest after the client left is never unhandled", async () => {
    const g = gate();
    state.next = () =>
      fake(async () => {
        await g.promise;
        throw new Error(MARKER);
      });
    const c = await connect(h.ports.mcp);
    c.send(await authed());
    assert.ok(await waitUntil(() => state.seen.length === 1));
    c.destroy();
    assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
    g.release();
    await sleep(100);
    assert.deepEqual(unhandled, []);
    assert.deepEqual(codes(), ["mcp.aborted"]);
  });

  it("a gated 200 body stream, the socket destroyed while it is read, then released -> one mcp.aborted, no write", async () => {
    const g = gate();
    state.next = () =>
      fake(async () => {
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await g.promise;
            controller.enqueue(
              new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"result":{}}'),
            );
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
    const c = await connect(h.ports.mcp);
    c.send(await authed());
    assert.ok(await waitUntil(() => state.seen.length === 1));
    await sleep(50);
    c.destroy();
    await sleep(100);
    g.release();
    assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
    await sleep(50);
    assert.deepEqual(codes(), ["mcp.aborted"]);
    assert.equal(c.text(), "");
    assert.ok(state.closes >= 1);
    assert.deepEqual(unhandled, []);
  });
});

describe("the real transport under stress", () => {
  const toolGate: { g: ReturnType<typeof gate> | null; entered: number } = {
    g: null,
    entered: 0,
  };
  const connectGate: { g: ReturnType<typeof gate> | null; entered: number } = {
    g: null,
    entered: 0,
  };
  before(async () => {
    h = await startHarness({
      mcpTest: {
        beforeConnect: async () => {
          connectGate.entered++;
          await connectGate.g?.promise;
        },
        beforeTool: async () => {
          toolGate.entered++;
          await toolGate.g?.promise;
        },
      },
    });
  });
  after(async () => {
    await h.close();
  });
  beforeEach(() => {
    reset();
    toolGate.g = null;
    toolGate.entered = 0;
    connectGate.g = null;
    connectGate.entered = 0;
  });

  const CALL = rpc("tools/call", 1, { name: "get_current_location" });

  const spyPair = () => {
    const server = mock.method(McpServer.prototype, "close");
    const transport = mock.method(
      WebStandardStreamableHTTPServerTransport.prototype,
      "close",
    );
    const handle = mock.method(
      WebStandardStreamableHTTPServerTransport.prototype,
      "handleRequest",
    );
    return {
      server,
      transport,
      handle,
      restore: () => {
        server.mock.restore();
        transport.mock.restore();
        handle.mock.restore();
      },
    };
  };

  it("the client leaves while the tool is pending -> one mcp.aborted, nothing written, no unhandled rejection", async () => {
    addPoint();
    toolGate.g = gate();
    const spy = spyPair();
    const c = await connect(h.ports.mcp);
    try {
      c.send(await authed({ body: CALL }));
      assert.ok(await waitUntil(() => toolGate.entered === 1));
      c.destroy();
      assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
      toolGate.g.release();
      await sleep(150);
      assert.equal(spy.server.mock.callCount(), 1);
      // server.close() closes its transport too, so this is at least one.
      assert.ok(spy.transport.mock.callCount() >= 1);
    } finally {
      spy.restore();
    }
    assert.deepEqual(codes(), ["mcp.aborted"]);
    assert.equal(lastCall().status, 0);
    assert.deepEqual(mcpFields(h.parsed()[0] ?? {}), {
      mcp_method: "tools/call",
      kind: "request",
      header_version: "absent",
      stripped: 0,
    });
    assert.equal(c.text(), "");
    assert.deepEqual(unhandled, []);
  });

  it("the client leaves during server.connect -> mcp.aborted, nothing written", async () => {
    connectGate.g = gate();
    const spy = spyPair();
    const c = await connect(h.ports.mcp);
    try {
      c.send(await authed());
      assert.ok(await waitUntil(() => connectGate.entered === 1));
      c.destroy();
      assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
      connectGate.g.release();
      await sleep(150);
      assert.equal(spy.handle.mock.callCount(), 0);
      assert.ok(spy.server.mock.callCount() >= 1);
      assert.ok(spy.transport.mock.callCount() >= 1);
    } finally {
      spy.restore();
    }
    assert.deepEqual(codes(), ["mcp.aborted"]);
    assert.equal(c.text(), "");
    assert.deepEqual(unhandled, []);
  });

  it("a normal answer, then the socket closing -> exactly one line, mcp.ok", async () => {
    const c = await connect(h.ports.mcp);
    c.send(await authed());
    assert.ok(await c.waitFor((t) => t.endsWith("}")));
    c.destroy();
    await sleep(150);
    assert.deepEqual(codes(), ["mcp.ok"]);
    assert.equal(h.lines.length, 1);
  });

  it("a connect that is only slow still answers normally", async () => {
    connectGate.g = gate();
    const c = await connect(h.ports.mcp);
    c.send(await authed());
    assert.ok(await waitUntil(() => connectGate.entered === 1));
    connectGate.g.release();
    assert.ok(await c.waitFor((t) => t.endsWith("}")));
    assert.equal(parseResponses(c.text())[0]?.status, 200);
    c.destroy();
  });

  it("the client leaves after auth, before the body is complete -> mcp.aborted, no response", async () => {
    const c = await connect(h.ports.mcp);
    const full = await authed({ body: PING });
    const head = full.slice(0, full.length - 10);
    c.send(head);
    await sleep(100);
    c.destroy();
    assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
    await sleep(50);
    assert.deepEqual(codes(), ["mcp.aborted"]);
    assert.equal(lastCall().status, 0);
    assert.equal(c.text(), "");
    assert.deepEqual(mcpFields(h.parsed()[0] ?? {}), {});
  });
});

describe("a tool handler that throws", () => {
  before(async () => {
    h = await startHarness({
      wrapStore: (s) => ({
        ...s,
        get: () => {
          throw new Error(`boom ${MARKER}`);
        },
      }),
    });
  });
  after(async () => {
    await h.close();
  });

  it("answers the fixed Internal error. result and logs exactly mcp.tool_error", async () => {
    const r = await send(
      await authed({
        body: rpc("tools/call", 5, { name: "get_current_location" }),
      }),
    );
    assert.equal(r.status, 200);
    assert.equal(r.headers["content-type"], "application/json");
    const body = parseJson(r.body);
    assert.equal(body.id, 5);
    assert.deepEqual(body.result, {
      content: [{ type: "text", text: "Internal error." }],
      isError: true,
    });
    assert.ok(!r.text.includes(MARKER));
    assert.equal(h.lines.length, 1);
    const line = h.parsed()[0] as Record<string, unknown>;
    assert.equal(line.code, "mcp.tool_error");
    assert.equal(line.level, "error");
    assert.equal(line.status, 200);
    assert.deepEqual(mcpFields(line), {
      mcp_method: "tools/call",
      kind: "request",
      header_version: "absent",
      stripped: 0,
    });
    assert.ok(!h.lines.join("").includes(MARKER));
    assert.ok(!h.lines.join("").includes("boom"));
  });
});

// ---------------------------------------------------------------------------
// Busy and answered sockets, Expect, aborted reads, handler errors (AC8).
// ---------------------------------------------------------------------------

describe("busy and answered sockets", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  beforeEach(reset);

  it("a valid request, garbage in the same chunk: no response bytes, closed, one mcp.aborted, the fault counted, no http.client_error", async () => {
    const ip = nextIp();
    const r = await raw(
      h.ports.mcp,
      request("GET", "/mcp", goodHeaders(MCP_HOST, ip)) + GARBAGE,
    );
    assert.equal(r.text, "");
    assert.ok(r.closed);
    assert.deepEqual(codes(), ["mcp.aborted"]);
    assert.equal(lastCall().status, 0);
    assert.equal(h.parsed()[0]?.level, "warn");
    // One failure counted so far: eight more are answered 401, the ninth too,
    // and the next is blocked.
    for (let i = 0; i < 9; i++) {
      const x = await send(post({ token: "bad", ip }));
      assert.equal(x.status, 401, `failure ${i + 2}`);
    }
    const blocked = await send(await authed({ ip }));
    assert.equal(blocked.status, 429);
  });

  it("a valid request, then garbage after the answer: exactly one response, 401 with close", async () => {
    const c = await connect(h.ports.mcp);
    c.send(request("GET", "/mcp", goodHeaders(MCP_HOST, nextIp())));
    assert.ok(await c.waitFor((t) => t.includes("\r\n\r\n")));
    c.send(GARBAGE);
    assert.ok(await c.closed());
    const all = parseResponses(c.text());
    assert.equal(all.length, 1, c.text());
    assert.equal(all[0]?.status, 401);
    assert.equal(all[0]?.headers.connection, "close");
    assert.ok(!codes().includes("http.client_error"));
  });

  it("bytes after a clientError answer that form a valid POST get no second response and no handler", async () => {
    const c = await connect(h.ports.mcp);
    c.send(GARBAGE);
    assert.ok(await c.waitFor((t) => t.includes("\r\n\r\n")));
    c.send(await authed());
    assert.ok(await c.closed());
    const all = parseResponses(c.text());
    assert.equal(all.length, 1, c.text());
    assert.equal(all[0]?.status, 400);
    assert.deepEqual(codes(), ["http.client_error"]);
  });

  it("the MCP listener: a pipeline 400 followed by a valid request gives exactly one complete response", async () => {
    const bad = request("GET", "/mcp", [["CF-Connecting-IP", "203.0.113.9"]]);
    const r = await raw(
      h.ports.mcp,
      bad + request("GET", "/mcp", goodHeaders(MCP_HOST, nextIp())),
    );
    const all = parseResponses(r.text);
    assert.equal(all.length, 1, r.text);
    assert.equal(all[0]?.status, 400);
    assert.equal(all[0]?.headers["content-length"], "0");
    assert.equal(all[0]?.headers.connection, "close");
    assert.deepEqual(codes(), ["host.missing"]);
  });

  it("pipelined behind a close answer given at once (Origin): one complete 403, the second request is not handled", async () => {
    const first = post({
      token: null,
      headers: [["Origin", "https://x.example"]],
    });
    const second = await authed();
    const r = await raw(h.ports.mcp, first + second);
    const all = parseResponses(r.text);
    assert.equal(all.length, 1, r.text);
    assert.equal(all[0]?.status, 403);
    assert.equal(all[0]?.headers.connection, "close");
    assert.ok(r.closed);
    assert.deepEqual(codes(), ["mcp.origin"]);
  });

  it("pipelined behind a pipeline 400: one complete 400, nothing else logged", async () => {
    const first = request("POST", "/mcp", [
      ["CF-Connecting-IP", "203.0.113.9"],
    ]);
    const r = await raw(h.ports.mcp, first + (await authed()));
    assert.equal(parseResponses(r.text).length, 1, r.text);
    assert.deepEqual(codes(), ["host.missing"]);
  });

  it("pipelined after a body: the 200, then the close answer, then nothing; the third is not handled", async () => {
    const first = await authed();
    const second = post({ token: null, headers: [["Origin", "x"]] });
    const third = await authed();
    const r = await raw(h.ports.mcp, first + second + third);
    const all = parseResponses(r.text);
    assert.equal(all.length, 2, r.text);
    assert.equal(all[0]?.status, 200);
    assert.equal(all[1]?.status, 403);
    assert.equal(all[1]?.headers.connection, "close");
    assert.ok(r.closed);
    assert.deepEqual(codes().sort(), ["mcp.ok", "mcp.origin"]);
  });

  const closers: Array<[string, () => Promise<string>, number, string]> = [
    [
      "an Origin",
      async () => post({ token: null, headers: [["Origin", "x"]] }),
      403,
      "mcp.origin",
    ],
    [
      "a missing token",
      async () => post({ token: null }),
      401,
      "mcp.auth_failed",
    ],
    [
      "a duplicated header",
      async () =>
        post({
          token: null,
          headers: [
            ["Content-Type", "application/json"],
            ["content-type", "application/json"],
          ],
        }),
      400,
      "header.duplicate",
    ],
  ];
  for (const [name, second, status, code] of closers) {
    it(`in one write, a valid POST and a pipelined ${name}: both answers in order, then close; the first logs mcp.ok`, async () => {
      const first = await authed();
      const r = await raw(h.ports.mcp, first + (await second()));
      const all = parseResponses(r.text);
      assert.equal(all.length, 2, r.text);
      assert.equal(all[0]?.status, 200);
      assert.ok(all[0]?.body.includes('"result"'));
      assert.equal(all[1]?.status, status);
      assert.equal(all[1]?.headers.connection, "close");
      assert.ok(r.closed);
      assert.deepEqual(codes().sort(), ["mcp.ok", code].sort());
    });
  }

  it("an aborted read: the client leaves mid-body -> one mcp.aborted, no response", async () => {
    const c = await connect(h.ports.mcp);
    c.send(
      await authed({
        headers: [["Content-Length", "5000"]],
        body: "{",
      }),
    );
    await sleep(80);
    c.destroy();
    assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
    await sleep(50);
    assert.deepEqual(codes(), ["mcp.aborted"]);
    assert.equal(lastCall().status, 0);
    assert.equal(c.text(), "");
  });
});

describe("a body that stalls past requestTimeout", () => {
  before(async () => {
    h = await startHarness({
      overrides: {
        headersTimeout: 200,
        requestTimeout: 500,
        connectionsCheckingInterval: 50,
      },
    });
  });
  after(async () => {
    await h.close();
  });

  it("no response, one mcp.aborted, no http.client_error", async () => {
    reset();
    const c = await connect(h.ports.mcp);
    c.send(await authed({ headers: [["Content-Length", "500"]], body: "{" }));
    assert.ok(await c.closed(3000), "the server gave up on the socket");
    assert.equal(c.text(), "");
    assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
    assert.equal(codes().filter((x) => x === "mcp.aborted").length, 1);
    assert.ok(!codes().includes("http.client_error"));
  });
});

describe("Expect", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  beforeEach(reset);

  const withExpect = (expect: string, extra: Array<[string, string]> = []) =>
    [["Expect", expect], ["Content-Length", "5"], ...extra] as Array<
      [string, string]
    >;

  it("Expect: foo with a valid token -> 417, empty, close, mcp.expectation, not sampled", async () => {
    const r = await send(
      await authed({ headers: withExpect("foo"), body: "hello" }),
    );
    assert.equal(r.status, 417);
    assert.equal(r.body, "");
    assert.equal(r.headers["content-length"], "0");
    assert.equal(r.headers.connection, "close");
    assert.equal(lastCall().code, "mcp.expectation");
    assert.equal(lastCall().sampled, false);
  });

  it("Expect: foo with a bad token -> 401, not 417; behind a failing pipeline the pipeline answers", async () => {
    const a = await send(
      post({ token: "bad", headers: withExpect("foo"), body: "hello" }),
    );
    assert.equal(a.status, 401);
    assert.equal(lastCall().code, "mcp.auth_failed");
    const b = await send(
      await authed({
        headers: withExpect("foo", [["Host", "wrong.example.test"]]),
        body: "hello",
      }),
    );
    assert.equal(b.status, 421);
    assert.equal(lastCall().code, "host.mismatch");
  });

  it("Origin comes before Expect", async () => {
    const r = await send(
      post({
        token: null,
        headers: withExpect("foo", [["Origin", "x"]]),
        body: "hello",
      }),
    );
    assert.equal(r.status, 403);
  });

  for (const expect of ["100-continue", "something-else"]) {
    it(`Expect: ${expect} with no token and a passing pipeline -> 401, no 100`, async () => {
      const r = await send(
        post({ token: null, headers: withExpect(expect), body: "hello" }),
      );
      assert.equal(r.status, 401);
      assert.ok(!/HTTP\/1\.1 100/.test(r.text), "no 100 Continue");
      assert.equal(r.body, "");
      assert.equal(lastCall().code, "mcp.auth_failed");
    });
  }

  const pipeline: Array<[string, Array<[string, string]>, number, string]> = [
    [
      "missing Host",
      [["CF-Connecting-IP", "203.0.113.9"]],
      400,
      "host.missing",
    ],
    ["wrong Host", goodHeaders("x.example.test"), 421, "host.mismatch"],
    ["missing client ip", [["Host", MCP_HOST]], 400, "client_ip.missing"],
  ];
  for (const [name, headers, status, code] of pipeline) {
    it(`Expect: 100-continue, ${name} -> ${status}`, async () => {
      const r = await send(
        request("POST", "/mcp", [...headers, ...withExpect("100-continue")]),
      );
      assert.equal(r.status, status);
      assert.ok(!/HTTP\/1\.1 100/.test(r.text));
      assert.equal(lastCall().code, code);
    });
  }

  it("100-continue with passing auth -> 100, then the normal outcome after the body", async () => {
    const body = PING;
    const c = await connect(h.ports.mcp);
    c.send(
      await authed({
        headers: [
          ["Expect", "100-continue"],
          ["Content-Length", String(body.length)],
        ],
        body: "",
      }),
    );
    assert.ok(await c.waitFor((t) => t.startsWith("HTTP/1.1 100 Continue")));
    assert.equal(h.calls.length, 0, "nothing is decided before the body");
    c.send(body);
    assert.ok(await c.waitFor((t) => t.endsWith("}")));
    const rest = c.text().replace(/^HTTP\/1\.1 100 Continue\r\n\r\n/, "");
    const responses = parseResponses(rest);
    assert.equal(responses[0]?.status, 200);
    assert.equal(lastCall().code, "mcp.ok");
    c.destroy();
  });

  const refused: Array<[string, Partial<PostOptions>, number, string]> = [
    ["GET /mcp", { method: "GET" }, 405, "mcp.http_method"],
    ["POST /other", { path: "/other" }, 404, "mcp.not_found"],
    [
      "a non-JSON Content-Type",
      { headers: [["Content-Type", "text/plain"]] },
      415,
      "mcp.media_type",
    ],
    [
      "a Content-Encoding",
      { headers: [["Content-Encoding", "gzip"]] },
      415,
      "mcp.media_type",
    ],
    [
      "an unsupported MCP-Protocol-Version",
      { headers: [["MCP-Protocol-Version", "1999-01-01"]] },
      400,
      "mcp.protocol_version",
    ],
  ];
  for (const [name, o, status, code] of refused) {
    it(`100-continue with passing auth but ${name} -> ${status}, no 100`, async () => {
      const headers = [
        ["Expect", "100-continue"],
        ["Content-Length", "5"],
        ...(o.headers ?? []),
      ] as Array<[string, string]>;
      const r = await send(await authed({ ...o, headers, body: "hello" }));
      assert.equal(r.status, status);
      assert.ok(!/HTTP\/1\.1 100/.test(r.text));
      assert.equal(r.headers.connection, "close");
      assert.equal(lastCall().code, code);
    });
  }
});

describe("handler failures", () => {
  function thrower(mode: "once" | "always") {
    let thrown = false;
    const wrap = (l: Logger): Logger => ({
      ...l,
      tag(a: string) {
        if (mode === "always" || !thrown) {
          thrown = true;
          throw new Error(`boom ${MARKER}`);
        }
        return l.tag(a);
      },
    });
    return { wrap };
  }

  it("a dependency that throws once -> 500, internal.error, next request fine", async () => {
    const t = thrower("once");
    h = await startHarness({ wrapLogger: t.wrap });
    try {
      const r = await raw(h.ports.mcp, request("GET", "/mcp", goodHeaders()));
      assert.equal(r.status, 500);
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.equal(r.headers.connection, "close");
      const o = h.parsed().at(-1) as Record<string, unknown>;
      assert.equal(o.code, "internal.error");
      assert.equal(o.level, "error");
      assert.equal(o.status, 500);
      assert.equal(o.listener, "mcp");
      assert.equal(o.route, "mcp");
      assert.ok(!h.lines.join("").includes("boom"));
      assert.ok(!h.lines.join("").includes(MARKER));
      const r2 = await raw(h.ports.mcp, request("GET", "/mcp", goodHeaders()));
      assert.equal(r2.status, 401);
      assert.equal(h.parsed().at(-1)?.code, "mcp.auth_failed");
    } finally {
      await h.close();
    }
  });

  it("when the tag always throws, internal.error falls back to the fixed tag", async () => {
    const t = thrower("always");
    h = await startHarness({ wrapLogger: t.wrap });
    try {
      const r = await raw(h.ports.mcp, request("GET", "/mcp", goodHeaders()));
      assert.equal(r.status, 500);
      assert.equal(h.parsed().at(-1)?.client, "00000000");
    } finally {
      await h.close();
    }
  });

  it("a throw inside clientError destroys the socket; the MCP listener stays up", async () => {
    const t = thrower("once");
    h = await startHarness({ wrapLogger: t.wrap });
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      const r = await raw(
        h.ports.mcp,
        request("GET", "/", [
          ...goodHeaders(),
          ["X-Big", "a".repeat(17 * 1024)],
        ]),
      );
      assert.ok(r.closed, "socket closed");
      const o = h.parsed().find((l) => l.code === "internal.error");
      assert.ok(o, "internal.error logged");
      assert.equal(o?.status, 0);
      assert.equal(o?.listener, "mcp");
      assert.equal(o?.route, "other");
      const r2 = await raw(
        h.ports.mcp,
        request("GET", "/mcp", [["CF-Connecting-IP", "203.0.113.9"]]),
      );
      assert.equal(r2.status, 400);
      assert.equal(h.parsed().at(-1)?.code, "host.missing");
      assert.deepEqual(uncaught, []);
    } finally {
      process.off("uncaughtException", onUncaught);
      await h.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Key state, health (AC9, AC10).
// ---------------------------------------------------------------------------

describe("key state and health", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  beforeEach(reset);

  const healthz = () =>
    raw(h.ports.health, request("GET", "/healthz", [["Connection", "close"]]));

  it("health: 200 with a fresh set; 200 at exactly 48 h; 503 after; 200 again after a refresh", async () => {
    let r = await healthz();
    assert.equal(r.status, 200);
    assert.equal(r.body, "");
    h.advance(48 * HOUR);
    r = await healthz();
    assert.equal(r.status, 200, "exactly 48 h is not stale");
    h.advance(1);
    r = await healthz();
    assert.equal(r.status, 503);
    assert.equal(r.body, "");
    assert.equal(r.headers["content-length"], "0");
    assert.equal(h.lines.length, 0, "health logs nothing");
    // The same stale set answers MCP requests 503, never counted.
    const ip = nextIp();
    for (let i = 0; i < 12; i++) {
      const x = await send(await authed({ ip }));
      assert.equal(x.status, 503, `try ${i}`);
      assert.equal(x.body, "");
      assert.equal(x.headers.connection, "close");
      assert.equal(lastCall().code, "mcp.key_state");
    }
    assert.equal(h.keyStateLimiter.size(), 0);
    assert.equal(h.failLimiter.size(), 0);
    const refreshed = await h.keyStore.refreshForKid();
    assert.equal(refreshed, "refreshed");
    r = await healthz();
    assert.equal(r.status, 200);
    const ok = await send(await authed({ ip }));
    assert.equal(ok.status, 200, "never blocked by the stale 503s");
  });

  it("an unknown kid whose refresh adds the key is accepted", async () => {
    h.advance(120_000);
    const key = await h.jwks.publish("kid-added");
    const r = await send(await authed({}, { kid: "kid-added", key }));
    assert.equal(r.status, 200);
  });

  it("the other health paths are unchanged", async () => {
    const r = await raw(
      h.ports.health,
      request("GET", "/x", [["Connection", "close"]]),
    );
    assert.equal(r.status, 404);
  });
});

// ---------------------------------------------------------------------------
// Aborted during the key refresh (AC8).
// ---------------------------------------------------------------------------

describe("the client leaves while verifyAccess waits", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  beforeEach(reset);

  it("an unknown kid with the refresh gated: disconnect, release -> one mcp.aborted, nothing written, no hang", async () => {
    const key = await h.jwks.publish("kid-gated");
    const g = gate();
    const before = h.jwks.calls();
    h.jwks.setFetch(async () => {
      await g.promise;
      return new Response(h.jwks.body(), { status: 200 });
    });
    const token = await h.sign({ kid: "kid-gated", key });
    const c = await connect(h.ports.mcp);
    const full = post({ token, body: PING });
    c.send(full.slice(0, full.length - 8));
    assert.ok(await waitUntil(() => h.jwks.calls() > before), "refresh began");
    c.destroy();
    await sleep(100);
    g.release();
    assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
    await sleep(100);
    assert.deepEqual(codes(), ["mcp.aborted"]);
    assert.equal(lastCall().status, 0);
    assert.equal(c.text(), "");
    assert.deepEqual(unhandled, []);
    h.jwks.setFetch(null);
    // The handler is not stuck: the next request is answered.
    const ok = await send(await authed());
    assert.equal(ok.status, 200);
  });

  it("a token fault that was answered while the client was gone still counts", async () => {
    h.advance(120_000);
    const ip = nextIp();
    const g = gate();
    h.jwks.setFetch(async () => {
      await g.promise;
      return new Response(h.jwks.body(), { status: 200 });
    });
    const token = await h.sign({ kid: "kid-never-served" });
    const c = await connect(h.ports.mcp);
    const full = post({ token, body: PING, ip });
    c.send(full.slice(0, full.length - 8));
    assert.ok(await waitUntil(() => h.jwks.calls() > 0));
    c.destroy();
    await sleep(100);
    g.release();
    assert.ok(await waitUntil(() => codes().includes("mcp.aborted")));
    h.jwks.setFetch(null);
    assert.equal(h.failLimiter.size(), 1, "the fault was counted");
    assert.equal(lastCall().sampled, true, "a non-ok verdict is sampled");
  });
});

describe("pipelined requests are authenticated one at a time per socket", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  beforeEach(reset);

  it("15 pipelined bad signatures: exactly one verification, one 401 with close, nothing after it, no over-counting", async () => {
    const stranger = await h.jwks.stranger();
    const ip = nextIp();
    const token = await h.sign({ key: stranger });
    const verifications = mock.method(h.keyStore, "keySet");
    const counted = mock.method(h.failLimiter, "fail");
    try {
      const r = await raw(
        h.ports.mcp,
        Array.from({ length: 15 }, () => post({ token, ip })).join(""),
      );
      const all = parseResponses(r.text);
      assert.equal(all.length, 1, r.text);
      assert.equal(all[0]?.status, 401);
      assert.equal(all[0]?.headers.connection, "close");
      assert.ok(r.closed);
      await sleep(100);
      assert.equal(verifications.mock.callCount(), 1);
      assert.equal(counted.mock.callCount(), 1);
      assert.equal(h.failLimiter.size(), 1);
      assert.equal(
        codes().filter((c) => c === "mcp.auth_failed").length,
        1,
        codes().join(","),
      );
      for (const call of h.calls) {
        if (call.code === "mcp.aborted") {
          assert.equal(call.sampled, true);
          assert.equal(call.status, 0);
        }
      }
      for (const c of codes()) {
        assert.ok(["mcp.auth_failed", "mcp.aborted"].includes(c), c);
      }
      assert.ok(h.lines.length <= 2, `sink lines: ${h.lines.length}`);
    } finally {
      verifications.mock.restore();
      counted.mock.restore();
    }
  });

  it("one bad signature then 14 requests with no token: one failure counted, one mcp.auth_failed, one response", async () => {
    const stranger = await h.jwks.stranger();
    const ip = nextIp();
    const token = await h.sign({ key: stranger });
    const counted = mock.method(h.failLimiter, "fail");
    try {
      const r = await raw(
        h.ports.mcp,
        post({ token, ip }) +
          Array.from({ length: 14 }, () => post({ token: null, ip })).join(""),
      );
      await sleep(100);
      const all = parseResponses(r.text);
      assert.equal(all.length, 1, r.text);
      assert.equal(all[0]?.status, 401);
      assert.ok(r.closed);
      assert.equal(counted.mock.callCount(), 1);
      assert.equal(
        codes().filter((c) => c === "mcp.auth_failed").length,
        1,
        codes().join(","),
      );
      for (const call of h.calls) {
        if (call.code === "mcp.aborted") assert.equal(call.status, 0);
      }
    } finally {
      counted.mock.restore();
    }
  });

  it("15 pipelined requests with no token: one mcp.auth_failed, the rest aborted without auth", async () => {
    const ip = nextIp();
    const counted = mock.method(h.failLimiter, "fail");
    let r: Awaited<ReturnType<typeof raw>>;
    let failures: number;
    try {
      r = await raw(
        h.ports.mcp,
        Array.from({ length: 15 }, () => post({ token: null, ip })).join(""),
      );
      await sleep(100);
      failures = counted.mock.callCount();
    } finally {
      counted.mock.restore();
    }
    assert.equal(failures, 1, "only the first request was authenticated");
    const all = parseResponses(r.text);
    assert.equal(all.length, 1, r.text);
    assert.equal(all[0]?.status, 401);
    assert.equal(all[0]?.headers.connection, "close");
    assert.ok(r.closed);
    await sleep(100);
    const failed = codes().filter((c) => c === "mcp.auth_failed").length;
    assert.equal(failed, 1, codes().join(","));
    for (const c of codes()) {
      assert.ok(["mcp.auth_failed", "mcp.aborted"].includes(c), c);
    }
    for (const call of h.calls) {
      if (call.code === "mcp.aborted") assert.equal(call.status, 0);
    }
  });

  it("a valid pipelined pair still gets both answers, in order", async () => {
    const ip = nextIp();
    const token = await h.sign();
    const r = await raw(
      h.ports.mcp,
      post({ token, ip, body: rpc("tools/list", 1) }) +
        post({ token, ip, body: rpc("tools/list", 2) }),
    );
    const all = parseResponses(r.text);
    assert.equal(all.length, 2, r.text);
    assert.equal(all[0]?.status, 200);
    assert.equal(all[1]?.status, 200);
    assert.equal(parseJson(all[0]?.body ?? "").id, 1);
    assert.equal(parseJson(all[1]?.body ?? "").id, 2);
    assert.deepEqual(codes(), ["mcp.ok", "mcp.ok"]);
  });

  it("a socket held in a gated key refresh does not delay another socket", async () => {
    const key = await h.jwks.publish("kid-held");
    const g = gate();
    const before = h.jwks.calls();
    h.jwks.setFetch(async () => {
      await g.promise;
      return new Response(h.jwks.body(), { status: 200 });
    });
    try {
      const slow = await connect(h.ports.mcp);
      slow.send(
        post({
          token: await h.sign({ kid: "kid-held", key }),
          body: rpc("tools/list", 1),
        }),
      );
      assert.ok(
        await waitUntil(() => h.jwks.calls() > before),
        "refresh began",
      );
      const fast = await send(
        post({ token: await h.sign(), body: rpc("tools/list", 2) }),
      );
      assert.equal(fast.status, 200);
      assert.equal(slow.text(), "", "the first socket still waits");
      g.release();
      await slow.waitFor((t) => (tryParse(t)?.length ?? 0) >= 1, 3000);
      assert.equal(tryParse(slow.text())?.[0]?.status, 200);
      slow.destroy();
    } finally {
      g.release();
      h.jwks.setFetch(null);
    }
  });

  it("requests on different sockets are not serialized", async () => {
    const stranger = await h.jwks.stranger();
    const token = await h.sign({ key: stranger });
    const verifications = mock.method(h.keyStore, "keySet");
    try {
      await Promise.all(
        Array.from({ length: 4 }, () => send(post({ token, ip: nextIp() }))),
      );
      assert.equal(verifications.mock.callCount(), 4);
    } finally {
      verifications.mock.restore();
    }
  });
});

// ---------------------------------------------------------------------------
// Marker tests (AC12, T7).
// ---------------------------------------------------------------------------

describe("nothing caller-controlled is echoed or logged", () => {
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });

  it("markers in the token, kid, clientInfo, methods, tool name, _meta, keys and headers appear nowhere", async () => {
    reset();
    const texts: string[] = [];
    const run = async (data: string | Buffer | Promise<string>) => {
      h.advance(61_000);
      const r = await send(await data);
      texts.push(r.text);
    };
    const m = MARKER;
    // Token claims and kid.
    await run(authed({}, { claims: { note: m, name: m } }));
    await run(authed({}, { claims: { email: `${m}@example.test` } }));
    await run(authed({}, { claims: { sub: undefined, [m]: m } }));
    await run(authed({}, { kid: `kid-${m}` }));
    await run(
      authed({}, { header: { jku: `https://${m}.example/jwks`, x5u: m } }),
    );
    await run(post({ token: m }));
    await run(post({ token: `${m}.${m}.${m}` }));
    // Bodies.
    const initWith = (info: Record<string, unknown>) =>
      rpc("initialize", 1, {
        ...INIT_PARAMS,
        clientInfo: info,
        _meta: { m },
        [m]: m,
      });
    await run(authed({ body: initWith({ name: m, version: m, title: m }) }));
    await run(authed({ body: initWith({ name: "", version: m }) }));
    await run(authed({ body: rpc(`unlisted/${m}`, 1, { [m]: m }) }));
    await run(authed({ body: rpc("tools/call", 1, { name: m }) }));
    await run(
      authed({
        body: rpc("tools/call", 1, {
          name: "get_current_location",
          arguments: { [m]: m },
        }),
      }),
    );
    await run(
      authed({
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "ping",
          [m]: m,
          params: { _meta: { [m]: m } },
        }),
      }),
    );
    await run(
      authed({ body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m }) }),
    );
    await run(authed({ body: `{"${m}": nope` }));
    await run(
      authed({ body: JSON.stringify({ jsonrpc: m, id: 1, method: "ping" }) }),
    );
    await run(
      authed({
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: m.repeat(10),
          method: "ping",
        }),
      }),
    );
    // Headers.
    await run(
      authed({
        headers: [["Accept", `application/json, text/event-stream, ${m}`]],
      }),
    );
    await run(authed({ headers: [["Accept", m]] }));
    await run(authed({ headers: [["MCP-Protocol-Version", m]] }));
    await run(authed({ headers: [["Origin", `https://${m}.example`]] }));
    await run(authed({ headers: [["Content-Type", `text/${m}`]] }));
    await run(authed({ headers: [["Content-Encoding", m]] }));
    await run(
      authed({
        headers: [
          ["Expect", m],
          ["Content-Length", "5"],
        ],
        body: "hello",
      }),
    );
    await run(authed({ path: `/mcp-${m}` }));
    await run(authed({ method: "PUT", body: "" }));
    await run(
      post({ token: null, path: `/${m}?${m}`, host: `${m}.example.test` }),
    );

    const everything = `${texts.join("\n")}\n${h.lines.join("\n")}\n${JSON.stringify(h.calls)}`;
    assert.ok(h.lines.length >= 20, `lines were logged (${h.lines.length})`);
    for (const secret of [MARKER, "boom", "kid-", "test-client", "owner@"]) {
      assert.ok(!everything.includes(secret), `${secret} leaked`);
    }
    assert.ok(
      !/198\.18|127\.0\.0\.1|example\.test|\/mcp|cloudflareaccess/.test(
        h.lines.join("\n"),
      ),
      "address, path or host in the logs",
    );
    // Method fields only on the codes that may carry them.
    const carrying = new Set([
      "mcp.envelope",
      "mcp.method",
      "mcp.params",
      "mcp.ok",
      "mcp.tool_error",
      "mcp.sdk_error",
      "mcp.aborted",
    ]);
    for (const line of h.parsed()) {
      if (!carrying.has(String(line.code))) {
        assert.deepEqual(mcpFields(line), {}, String(line.code));
      }
    }
    // A broad range of codes was exercised.
    for (const code of [
      "mcp.auth_failed",
      "mcp.origin",
      "mcp.not_found",
      "mcp.http_method",
      "mcp.media_type",
      "mcp.expectation",
      "mcp.protocol_version",
      "mcp.bad_json",
      "mcp.envelope",
      "mcp.method",
      "mcp.params",
      "mcp.ok",
      "mcp.sdk_error",
    ]) {
      assert.ok(codes().includes(code), `${code} was exercised: ${codes()}`);
    }
  });

  it("a hostile request that passes the pipeline logs no marker, path, host or address", async () => {
    reset();
    const hostile: string[] = [
      request("GET", `/${MARKER}`, goodHeaders(MCP_HOST, nextIp())),
      request("GET", `/mcp?q=${MARKER}`, goodHeaders(MCP_HOST, nextIp())),
      request("GET", "/mcp", [
        ...goodHeaders(MCP_HOST, nextIp()),
        ["Authorization", `Bearer ${MARKER}`],
      ]),
      request("GET", "/mcp", [
        ...goodHeaders(MCP_HOST, nextIp()),
        ["Cf-Access-Jwt-Assertion", MARKER],
      ]),
      request("GET", "/mcp", [
        ...goodHeaders(MCP_HOST, nextIp()),
        ["Origin", `https://${MARKER}.example`],
      ]),
    ];
    for (const data of hostile) {
      h.advance(61_000);
      await raw(h.ports.mcp, data);
    }
    assert.equal(h.lines.length, hostile.length);
    const all = `${h.lines.join("\n")}${JSON.stringify(h.calls)}`;
    assert.ok(!all.includes(MARKER));
    assert.ok(!/\/mcp|198\.18|127\.0\.0\.1|example\.test/.test(all));
  });
});

// ---------------------------------------------------------------------------
// Read-only (AC13).
// ---------------------------------------------------------------------------

describe("read-only", () => {
  let puts = 0;
  before(async () => {
    h = await startHarness({
      wrapStore: (s) => ({
        ...s,
        put: () => {
          puts++;
        },
      }),
    });
  });
  after(async () => {
    await h.close();
  });

  it("no MCP request writes the store", async () => {
    for (const body of [
      rpc("initialize", 1, INIT_PARAMS),
      rpc("tools/list", 2),
      rpc("tools/call", 3, { name: "get_current_location" }),
      rpc("ping", 4),
      rpc("resources/list", 5),
      rpc("prompts/list", 6),
      rpc("tools/call", 7, { name: "put" }),
    ]) {
      await send(await authed({ body }));
    }
    assert.equal(puts, 0);
  });

  it("tools/list returns exactly one tool, and the capabilities name no other family", async () => {
    const list = await send(await authed({ body: rpc("tools/list", 2) }));
    assert.equal(parseJson(list.body).result.tools.length, 1);
    const init = await send(
      await authed({ body: rpc("initialize", 1, INIT_PARAMS) }),
    );
    const caps = parseJson(init.body).result.capabilities as Record<
      string,
      unknown
    >;
    for (const family of ["resources", "prompts", "logging", "completions"]) {
      assert.equal(family in caps, false, family);
    }
  });
});

// ---------------------------------------------------------------------------
// AC12 spies: the last test.
// ---------------------------------------------------------------------------

describe("spies (AC12)", () => {
  it("no console call, no stderr write, no string chunk on stdout, and no unhandled rejection", () => {
    assert.deepEqual(spied, []);
    assert.deepEqual(unhandled, []);
  });
});
