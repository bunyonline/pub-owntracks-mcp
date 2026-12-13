import assert from "node:assert/strict";
import net from "node:net";
import { after, afterEach, before, describe, it } from "node:test";
import type { Logger } from "../src/log.ts";
import type { Harness } from "./helpers.ts";
import {
  goodHeaders,
  INGEST_HOST,
  MCP_HOST,
  raw,
  request,
  startHarness,
} from "./helpers.ts";

const MARKER = "MARKER-7f3a";
const LISTENERS = ["ingest"] as const;
const ALL = ["mcp", "ingest", "health"] as const;

function lastLine(h: Harness): Record<string, unknown> {
  const all = h.parsed();
  return all[all.length - 1] as Record<string, unknown>;
}

const CLOSE: Array<[string, string]> = [["Connection", "close"]];

describe("pre-auth responses", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  afterEach(() => {
    h.advance(61_000);
  });

  let n = 0;
  for (const listener of LISTENERS) {
    for (const method of ["GET", "POST", "PUT", "OPTIONS"]) {
      for (const path of ["/mcp", "/pub", "/x?y=z"]) {
        const code = "ingest.auth_failed";
        const status = 401;
        it(`${listener} ${method} ${path} -> ${status} ${code}`, async () => {
          // A distinct client each time: failed ingest auths are rate-limited.
          const ip = `203.0.113.${100 + n++}`;
          const r = await raw(
            h.ports[listener],
            request(method, path, [
              ...goodHeaders(INGEST_HOST, ip),
              ["Content-Length", "0"],
            ]),
          );
          assert.equal(r.status, status);
          assert.equal(r.body, "");
          assert.equal(r.headers["content-length"], "0");
          assert.equal(r.headers.connection, "close");
          assert.equal(r.headers["content-type"], undefined);
          if (listener === "ingest") {
            assert.equal(r.headers["www-authenticate"], 'Basic realm="ingest"');
          }
          assert.equal(lastLine(h).code, code);
          assert.equal(lastLine(h).listener, listener);
          assert.ok(r.closed);
        });
      }
    }
  }

  it("uses the peer tag for step-4 failures", async () => {
    await raw(h.ports.mcp, request("GET", "/", [["Host", MCP_HOST]]));
    const failure = lastLine(h);
    assert.equal(failure.code, "client_ip.missing");
    h.advance(61_000);
    await raw(
      h.ports.mcp,
      request("GET", "/", [
        ["Host", MCP_HOST],
        ["CF-Connecting-IP", "garbage"],
      ]),
    );
    assert.equal(lastLine(h).code, "client_ip.malformed");
    assert.equal(
      lastLine(h).client,
      failure.client,
      "step-4 failures use the peer tag",
    );
    assert.match(String(failure.client), /^[0-9a-f]{8}$/);
  });
});

describe("duplicate headers over a raw socket", () => {
  let h: Harness;
  before(async () => {
    // The trusted list excludes 127.0.0.1: duplicates are rejected from any peer.
    h = await startHarness({ trusted: ["10.99.99.99"] });
  });
  after(async () => {
    await h.close();
  });
  const names = [
    "Host",
    "Authorization",
    "Cf-Access-Jwt-Assertion",
    "CF-Connecting-IP",
    "Origin",
    "Content-Type",
    "Content-Encoding",
    "X-Limit-U",
    "X-Limit-D",
  ];
  for (const name of names) {
    it(`two ${name} headers in mixed case -> 400`, async () => {
      h.advance(61_000);
      const lower = name.toLowerCase();
      const base = goodHeaders().filter(([n]) => n.toLowerCase() !== lower);
      const mixed = name
        .split("")
        .map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase()))
        .join("");
      let value = "a";
      if (lower === "host") value = MCP_HOST;
      if (lower === "cf-connecting-ip") value = "203.0.113.9";
      const r = await raw(
        h.ports.mcp,
        request("POST", "/mcp", [...base, [lower, value], [mixed, value]]),
      );
      assert.equal(r.status, 400);
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.equal(lastLine(h).code, "header.duplicate");
    });
  }
});

describe("Host", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  afterEach(() => h.advance(61_000));

  it("no Host over HTTP/1.1 -> 400, Content-Length 0, host.missing", async () => {
    const r = await raw(
      h.ports.mcp,
      request("GET", "/mcp", [["CF-Connecting-IP", "203.0.113.9"]]),
    );
    assert.equal(r.status, 400);
    assert.equal(r.headers["content-length"], "0");
    assert.equal(r.headers["transfer-encoding"], undefined);
    assert.equal(r.body, "");
    assert.equal(lastLine(h).code, "host.missing");
  });
  it("no Host over HTTP/1.0 -> 400, host.missing", async () => {
    const r = await raw(
      h.ports.ingest,
      request("GET", "/pub", [["CF-Connecting-IP", "203.0.113.9"]], "1.0"),
    );
    assert.equal(r.status, 400);
    assert.equal(r.headers["content-length"], "0");
    assert.equal(r.body, "");
    assert.equal(lastLine(h).code, "host.missing");
  });
  it("empty Host -> 400, host.missing", async () => {
    const r = await raw(
      h.ports.mcp,
      request("GET", "/mcp", [
        ["Host", ""],
        ["CF-Connecting-IP", "203.0.113.9"],
      ]),
    );
    assert.equal(r.status, 400);
    assert.equal(r.headers["content-length"], "0");
    assert.equal(r.body, "");
    assert.equal(lastLine(h).code, "host.missing");
  });
  it("wrong host -> 421", async () => {
    const r = await raw(
      h.ports.mcp,
      request("GET", "/mcp", goodHeaders("evil.example.test")),
    );
    assert.equal(r.status, 421);
    assert.equal(r.body, "");
    assert.equal(lastLine(h).code, "host.mismatch");
  });
  it("the other listener's host -> 421", async () => {
    const r = await raw(
      h.ports.mcp,
      request("GET", "/mcp", goodHeaders(INGEST_HOST)),
    );
    assert.equal(r.status, 421);
  });
  it("host:443 -> 421", async () => {
    const r = await raw(
      h.ports.mcp,
      request("GET", "/mcp", goodHeaders(`${MCP_HOST}:443`)),
    );
    assert.equal(r.status, 421);
    assert.equal(r.body, "");
  });
});

describe("peer and client IP", () => {
  let trusted: Harness;
  let untrusted: Harness;
  before(async () => {
    trusted = await startHarness();
    untrusted = await startHarness({ trusted: ["10.99.99.99"] });
  });
  after(async () => {
    await trusted.close();
    await untrusted.close();
  });
  afterEach(() => {
    trusted.advance(61_000);
    untrusted.advance(61_000);
  });

  it("an untrusted peer -> 403 peer.untrusted", async () => {
    const r = await raw(
      untrusted.ports.mcp,
      request("GET", "/mcp", goodHeaders()),
    );
    assert.equal(r.status, 403);
    assert.equal(r.body, "");
    assert.equal(lastLine(untrusted).code, "peer.untrusted");
  });
  it("an untrusted peer -> 403 even with CF-Connecting-IP missing", async () => {
    const r = await raw(
      untrusted.ports.ingest,
      request("GET", "/pub", [["Host", INGEST_HOST]]),
    );
    assert.equal(r.status, 403);
    assert.equal(lastLine(untrusted).code, "peer.untrusted");
  });
  it("a trusted peer with CF-Connecting-IP missing -> 400", async () => {
    const r = await raw(
      trusted.ports.mcp,
      request("GET", "/mcp", [["Host", MCP_HOST]]),
    );
    assert.equal(r.status, 400);
    assert.equal(r.body, "");
    assert.equal(lastLine(trusted).code, "client_ip.missing");
  });
  const bad: Array<[string, string]> = [
    ["too long", "1".repeat(46)],
    ["with a port", "203.0.113.9:443"],
    ["with brackets", "[2001:db8::1]"],
    ["with a zone id", "fe80::1%eth0"],
    ["garbage", "garbage"],
  ];
  for (const [name, value] of bad) {
    it(`a trusted peer with CF-Connecting-IP ${name} -> 400`, async () => {
      const r = await raw(
        trusted.ports.mcp,
        request("GET", "/mcp", goodHeaders(MCP_HOST, value)),
      );
      assert.equal(r.status, 400);
      assert.equal(r.body, "");
      assert.equal(lastLine(trusted).code, "client_ip.malformed");
    });
  }
});

describe("Expect", () => {
  let trusted: Harness;
  let untrusted: Harness;
  before(async () => {
    trusted = await startHarness();
    untrusted = await startHarness({ trusted: ["10.99.99.99"] });
  });
  after(async () => {
    await trusted.close();
    await untrusted.close();
  });
  afterEach(() => {
    trusted.advance(61_000);
    untrusted.advance(61_000);
  });

  function post(headers: Array<[string, string]>, expect: string): string {
    return request("POST", "/mcp", [
      ...headers,
      ["Expect", expect],
      ["Content-Length", "5"],
    ]);
  }
  for (const expect of ["100-continue", "something-else"]) {
    const cases: Array<
      [string, boolean, Array<[string, string]>, number, string]
    > = [
      [
        "missing Host",
        true,
        [["CF-Connecting-IP", "203.0.113.9"]],
        400,
        "host.missing",
      ],
      ["wrong Host", true, goodHeaders("x.example.test"), 421, "host.mismatch"],
      ["untrusted peer", false, goodHeaders(), 403, "peer.untrusted"],
      [
        "missing client ip",
        true,
        [["Host", MCP_HOST]],
        400,
        "client_ip.missing",
      ],
    ];
    for (const [name, isTrusted, headers, status, code] of cases) {
      it(`Expect: ${expect}, ${name} -> ${status}`, async () => {
        const h = isTrusted ? trusted : untrusted;
        const r = await raw(h.ports.mcp, post(headers, expect));
        assert.equal(r.status, status);
        assert.ok(!/HTTP\/1\.1 100/.test(r.text), "no 100 Continue");
        assert.equal(r.body, "");
        assert.equal(lastLine(h).code, code);
      });
    }
  }
  it("Expect: 100-continue never gets 100 even when the body follows", async () => {
    const head = post(goodHeaders(INGEST_HOST), "100-continue");
    const r = await raw(trusted.ports.ingest, head, {
      chunks: [head, "hello"],
    });
    assert.equal(r.status, 401);
    assert.ok(!/HTTP\/1\.1 100/.test(r.text));
  });
});

describe("limits and clientError", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  afterEach(() => h.advance(61_000));

  it("reads the six settings back from all three servers", () => {
    for (const server of [h.servers.mcp, h.servers.ingest, h.servers.health]) {
      // These two exist at runtime but are missing from the type definitions.
      const s = server as typeof server & {
        connectionsCheckingInterval: number;
        maxHeaderSize: number;
      };
      assert.equal(s.headersTimeout, 10_000);
      assert.equal(s.requestTimeout, 15_000);
      assert.equal(s.connectionsCheckingInterval, 1_000);
      assert.equal(s.keepAliveTimeout, 120_000);
      assert.equal(s.maxHeaderSize, 16_384);
      assert.equal(s.maxConnections, 64);
    }
  });

  for (const name of ALL) {
    it(`${name}: a 17 KiB header gets 431 in full, empty body, one http.client_error`, async () => {
      const before = h.calls.length;
      const r = await raw(
        h.ports[name],
        request("GET", "/", [
          ...goodHeaders(),
          ["X-Big", `${MARKER}${"a".repeat(17 * 1024)}`],
        ]),
      );
      assert.equal(r.status, 431);
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.equal(r.headers.connection, "close");
      assert.notEqual(r.error, "ECONNRESET");
      const mine = h.calls.slice(before);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]?.code, "http.client_error");
      assert.equal(mine[0]?.listener, name);
      assert.equal(mine[0]?.route, "other");
      assert.equal(mine[0]?.status, 431);
      assert.equal(mine[0]?.durationMs, 0);
    });
    it(`${name}: a malformed request line gets 400 in full`, async () => {
      const before = h.calls.length;
      const r = await raw(
        h.ports[name],
        `GE T /${MARKER} HTTP/1.1\r\nHost: x\r\n\r\n`,
      );
      assert.equal(r.status, 400);
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.notEqual(r.error, "ECONNRESET");
      const mine = h.calls
        .slice(before)
        .filter((c) => c.code === "http.client_error");
      assert.equal(mine.length, 1);
    });
  }

  it("a client reset logs nothing", async () => {
    const before = h.calls.length;
    await new Promise<void>((resolve) => {
      const s = net.connect(h.ports.mcp, "127.0.0.1", () => {
        s.write("GET /mcp HTTP/1.1\r\nHo");
        s.resetAndDestroy();
        setTimeout(resolve, 150);
      });
      s.on("error", () => {});
    });
    assert.equal(h.calls.slice(before).length, 0);
  });
});

describe("header timeout", () => {
  let h: Harness;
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
  for (const name of ALL) {
    it(`${name}: half-sent headers get 408 within 2 s and one http.client_error call`, async () => {
      const before = h.calls.length;
      const r = await raw(
        h.ports[name],
        `GET /mcp HTTP/1.1\r\nHost: ${MCP_HOST}\r\nX-Part: abc`,
        { timeoutMs: 2500 },
      );
      assert.equal(r.status, 408);
      assert.equal(r.body, "");
      assert.equal(r.headers["content-length"], "0");
      assert.ok(r.closed);
      assert.ok(r.ms < 2000, `closed in ${r.ms} ms`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const mine = h.calls
        .slice(before)
        .filter((c) => c.code === "http.client_error");
      assert.equal(
        mine.length,
        1,
        "the second clientError (not writable) logs nothing",
      );
      assert.equal(mine[0]?.status, 408);
    });
  }
});

describe("health listener", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  afterEach(() => h.advance(61_000));

  it("is bound to 127.0.0.1", () => {
    const a = h.servers.health.address() as net.AddressInfo;
    assert.equal(a.address, "127.0.0.1");
  });
  it("GET /healthz over HTTP/1.1 without Host or CF-Connecting-IP -> 200, empty, no log", async () => {
    const r = await raw(h.ports.health, request("GET", "/healthz", CLOSE));
    assert.equal(r.status, 200);
    assert.equal(r.body, "");
    assert.equal(r.headers["content-length"], "0");
    assert.equal(h.lines.length, 0);
    assert.equal(h.calls.length, 0);
  });
  it("GET /healthz?x -> 200", async () => {
    const r = await raw(h.ports.health, request("GET", "/healthz?x", CLOSE));
    assert.equal(r.status, 200);
    assert.equal(r.body, "");
  });
  const notFound: Array<[string, string]> = [
    ["POST", "/healthz"],
    ["GET", "/"],
    ["GET", "/healthz/"],
    ["GET", "/mcp"],
    ["HEAD", "/healthz"],
  ];
  for (const [method, path] of notFound) {
    it(`${method} ${path} -> 404`, async () => {
      const r = await raw(
        h.ports.health,
        request(method, path, [["Content-Length", "0"], ...CLOSE]),
      );
      assert.equal(r.status, 404);
      assert.equal(r.body, "");
    });
  }
  it("logs health.not_found with the shared route label and the peer tag", async () => {
    await raw(
      h.ports.health,
      request("POST", "/healthz", [["Content-Length", "0"], ...CLOSE]),
    );
    let o = lastLine(h);
    assert.equal(o.code, "health.not_found");
    assert.equal(o.route, "healthz");
    assert.equal(o.listener, "health");
    assert.equal(o.status, 404);
    assert.equal(o.level, "warn");
    assert.match(String(o.client), /^[0-9a-f]{8}$/);
    h.advance(61_000);
    await raw(h.ports.health, request("GET", "/", CLOSE));
    o = lastLine(h);
    assert.equal(o.route, "other");
  });
});

describe("marker test: nothing caller-controlled reaches the logs", () => {
  it("logs no marker for any hostile input", async () => {
    const h = await startHarness();
    try {
      const big: Array<[string, string]> = [
        ["X-Big", `${MARKER}${"a".repeat(17 * 1024)}`],
      ];
      const hostile: Array<[number, string]> = [
        [h.ports.mcp, request("GET", "/mcp", goodHeaders(MCP_HOST, MARKER))],
        [
          h.ports.mcp,
          request("GET", "/mcp", goodHeaders(`${MARKER}.example.test`)),
        ],
        [
          h.ports.mcp,
          request("GET", "/mcp", [
            ["Host", MCP_HOST],
            ["host", MARKER],
          ]),
        ],
        [h.ports.mcp, `GE T /${MARKER} HTTP/1.1\r\nHost: x\r\n\r\n`],
        [h.ports.mcp, request("GET", "/", [...goodHeaders(), ...big])],
        [
          h.ports.ingest,
          request("POST", `/pub?u=${MARKER}`, [
            ...goodHeaders(INGEST_HOST),
            ["X-Limit-U", MARKER],
          ]),
        ],
        [
          h.ports.health,
          request("GET", `/${MARKER}?${MARKER}`, [["X-A", MARKER]]),
        ],
        [h.ports.health, `GE T /${MARKER} HTTP/1.1\r\n\r\n`],
      ];
      for (const [port, data] of hostile) {
        h.advance(61_000);
        await raw(port, data);
      }
      assert.ok(
        h.lines.length >= hostile.length - 2,
        `lines were logged (${h.lines.length})`,
      );
      const all = h.lines.join("\n");
      assert.ok(!all.includes("MARKER"), "marker in log output");
      assert.ok(
        !JSON.stringify(h.calls).includes("MARKER"),
        "marker in log calls",
      );
      for (const l of h.lines) {
        assert.ok(
          !/\/mcp|\/pub|203\.0\.113|127\.0\.0\.1|example\.test/.test(l),
          `address, path or host in ${l}`,
        );
      }
    } finally {
      await h.close();
    }
  });
});

describe("handler failures", () => {
  function thrower(mode: "once" | "always", sinkThrows = false) {
    let thrown = false;
    const attempts = { sink: 0, tag: 0 };
    const wrap = (l: Logger): Logger => ({
      ...l,
      tag(a: string) {
        attempts.tag++;
        if (mode === "always" || !thrown) {
          thrown = true;
          throw new Error(`boom ${MARKER}`);
        }
        return l.tag(a);
      },
      request(c) {
        attempts.sink++;
        if (sinkThrows) throw new Error(`sink ${MARKER}`);
        l.request(c);
      },
    });
    return { wrap, attempts };
  }

  it("a dependency that throws on every call -> still 500, no uncaughtException, next request answered", async () => {
    const t = thrower("always", true);
    const h = await startHarness({ wrapLogger: t.wrap });
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      for (let i = 0; i < 2; i++) {
        const r = await raw(
          h.ports.ingest,
          request("GET", "/pub", goodHeaders(INGEST_HOST)),
        );
        assert.equal(r.status, 500);
        assert.equal(r.body, "");
        assert.equal(r.headers.connection, "close");
      }
      const r3 = await raw(h.ports.health, request("GET", "/nothing", CLOSE));
      assert.equal(r3.status, 500, "health handler also answers 500");
      assert.deepEqual(uncaught, []);
      assert.ok(t.attempts.sink >= 2, "the sink was tried");
      assert.equal(h.lines.length, 0);
    } finally {
      process.off("uncaughtException", onUncaught);
      await h.close();
    }
  });

  it("a throw inside clientError destroys the socket; the server stays up", async () => {
    const t = thrower("once");
    const h = await startHarness({ wrapLogger: t.wrap });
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
      // A request rejected by pipeline steps 1 and 2 checks that the MCP
      // listener is still alive.
      const r2 = await raw(
        h.ports.mcp,
        request("GET", "/mcp", [["CF-Connecting-IP", "203.0.113.9"]]),
      );
      assert.equal(r2.status, 400);
      assert.equal(lastLine(h).code, "host.missing");
      assert.deepEqual(uncaught, []);
    } finally {
      process.off("uncaughtException", onUncaught);
      await h.close();
    }
  });
});
