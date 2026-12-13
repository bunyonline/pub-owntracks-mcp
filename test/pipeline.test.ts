import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { routeLabel, runPipeline } from "../src/http/pipeline.ts";

const HOST = "mcp.example.test";
const TRUSTED = new Set(["172.18.0.1", "2001:db8::1"]);

function run(
  rawHeaders: string[],
  peer: string | undefined = "172.18.0.1",
  hostname = HOST,
) {
  return runPipeline({ rawHeaders, remoteAddress: peer }, hostname, TRUSTED);
}

const GOOD = ["Host", HOST, "CF-Connecting-IP", "203.0.113.9"];

const DUP_HEADERS = [
  "host",
  "authorization",
  "cf-access-jwt-assertion",
  "cf-connecting-ip",
  "origin",
  "content-type",
  "content-encoding",
  "x-limit-u",
  "x-limit-d",
];

describe("runPipeline", () => {
  it("passes with a client key", () => {
    assert.deepEqual(run(GOOD), { ok: true, clientKey: "203.0.113.9" });
  });
  it("derives the /64 key for IPv6 clients", () => {
    assert.deepEqual(
      run(["host", HOST, "cf-connecting-ip", "2001:db8:5:6:7::1"]),
      { ok: true, clientKey: "2001:db8:5:6::/64" },
    );
  });
  it("normalizes a mapped client address", () => {
    assert.deepEqual(
      run(["host", HOST, "cf-connecting-ip", "::ffff:203.0.113.9"]),
      { ok: true, clientKey: "203.0.113.9" },
    );
  });
  it("normalizes a mapped peer before the trusted check", () => {
    assert.equal(run(GOOD, "::ffff:172.18.0.1").ok, true);
  });

  for (const name of DUP_HEADERS) {
    it(`duplicate ${name} gives 400 header.duplicate`, () => {
      const dup = [name, "a", name.toUpperCase(), "b"];
      const base = GOOD.filter((_, i) => {
        const n = (GOOD[i - (i % 2)] as string).toLowerCase();
        return n !== name;
      });
      assert.deepEqual(run([...base, ...dup]), {
        ok: false,
        status: 400,
        code: "header.duplicate",
        peerKey: "172.18.0.1",
      });
      // also from an untrusted peer
      const r = run([...base, ...dup], "10.9.9.9");
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.status, 400);
        assert.equal(r.code, "header.duplicate");
        assert.equal(r.peerKey, "10.9.9.9");
      }
    });
  }
  it("the duplicate check wins over a missing host", () => {
    const r = run(["Origin", "a", "origin", "b"]);
    assert.equal(r.ok === false && r.code, "header.duplicate");
  });
  it("a duplicate of an unlisted header is fine", () => {
    assert.equal(run([...GOOD, "X-Other", "1", "x-other", "2"]).ok, true);
  });

  it("missing host gives 400 host.missing", () => {
    const r = run(["CF-Connecting-IP", "203.0.113.9"]);
    assert.deepEqual(r, {
      ok: false,
      status: 400,
      code: "host.missing",
      peerKey: "172.18.0.1",
    });
  });
  it("empty host gives 400 host.missing", () => {
    const r = run(["Host", "", "CF-Connecting-IP", "203.0.113.9"]);
    assert.equal(r.ok === false && r.code, "host.missing");
  });
  it("wrong host gives 421", () => {
    const r = run(["Host", "other.example.test", ...GOOD.slice(2)]);
    assert.equal(r.ok === false && r.status, 421);
    assert.equal(r.ok === false && r.code, "host.mismatch");
  });
  it("host with a port gives 421", () => {
    const r = run(["Host", `${HOST}:443`, ...GOOD.slice(2)]);
    assert.equal(r.ok === false && r.status, 421);
  });
  it("host with a trailing dot gives 421", () => {
    const r = run(["Host", `${HOST}.`, ...GOOD.slice(2)]);
    assert.equal(r.ok === false && r.status, 421);
  });
  it("an uppercase host passes", () => {
    assert.equal(run(["HOST", HOST.toUpperCase(), ...GOOD.slice(2)]).ok, true);
  });

  it("untrusted peer gives 403 even when CF-Connecting-IP is missing", () => {
    const r = run(["Host", HOST], "10.9.9.9");
    assert.deepEqual(r, {
      ok: false,
      status: 403,
      code: "peer.untrusted",
      peerKey: "10.9.9.9",
    });
  });
  it("a missing peer is untrusted with peerKey unknown", () => {
    const r = runPipeline(
      { rawHeaders: GOOD, remoteAddress: undefined },
      HOST,
      TRUSTED,
    );
    assert.deepEqual(r, {
      ok: false,
      status: 403,
      code: "peer.untrusted",
      peerKey: "unknown",
    });
  });
  it("an unparseable peer is untrusted with peerKey unknown", () => {
    const r = run(GOOD, "fe80::1%eth0");
    assert.equal(r.ok === false && r.peerKey, "unknown");
    assert.equal(r.ok === false && r.status, 403);
  });
  it("host mismatch wins over an untrusted peer", () => {
    const r = run(["Host", "x.example.test"], "10.9.9.9");
    assert.equal(r.ok === false && r.status, 421);
  });

  it("missing client ip gives 400 client_ip.missing", () => {
    const r = run(["Host", HOST]);
    assert.deepEqual(r, {
      ok: false,
      status: 400,
      code: "client_ip.missing",
      peerKey: "172.18.0.1",
    });
  });
  const badIps = [
    "1.2.3.4:80",
    "[::1]",
    "[::1]:80",
    "fe80::1%eth0",
    "garbage",
    "1.2.3.4, 5.6.7.8",
    "",
    "a".repeat(46),
  ];
  for (const v of badIps) {
    it(`client ip ${JSON.stringify(v)} gives 400 client_ip.malformed`, () => {
      const r = run(["Host", HOST, "CF-Connecting-IP", v]);
      assert.equal(r.ok === false && r.status, 400);
      assert.equal(r.ok === false && r.code, "client_ip.malformed");
      assert.equal(r.ok === false && r.peerKey, "172.18.0.1");
    });
  }
});

describe("routeLabel", () => {
  it("labels only the listener's own path", () => {
    assert.equal(routeLabel("mcp", "/mcp"), "mcp");
    assert.equal(routeLabel("ingest", "/pub"), "pub");
    assert.equal(routeLabel("health", "/healthz"), "healthz");
  });
  it("uses the path before any ?", () => {
    assert.equal(routeLabel("mcp", "/mcp?x=MARKER-7f3a"), "mcp");
    assert.equal(routeLabel("health", "/healthz?x"), "healthz");
    assert.equal(routeLabel("mcp", "/x?/mcp"), "other");
  });
  it("labels everything else other", () => {
    assert.equal(routeLabel("mcp", "/pub"), "other");
    assert.equal(routeLabel("ingest", "/mcp"), "other");
    assert.equal(routeLabel("health", "/mcp"), "other");
    assert.equal(routeLabel("mcp", "/mcp/"), "other");
    assert.equal(routeLabel("mcp", "//mcp"), "other");
    assert.equal(routeLabel("mcp", "/%6dcp"), "other");
    assert.equal(routeLabel("mcp", "/MCP"), "other");
    assert.equal(routeLabel("mcp", "http://mcp.example.test/mcp"), "other");
    assert.equal(routeLabel("mcp", "*"), "other");
    assert.equal(routeLabel("mcp", ""), "other");
    assert.equal(routeLabel("mcp", undefined), "other");
  });
});
