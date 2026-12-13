import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import * as jose from "jose";
import type { Secrets } from "./helpers.ts";
import {
  freePorts,
  ingestPost,
  locationBody,
  makeSecrets,
  raw,
} from "./helpers.ts";

const MAIN = path.resolve(import.meta.dirname, "../src/main.ts");
const TEAM = "test-team";
const JWKS_URL = `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`;
let stateDir = "";
let secrets: Secrets;
let jwksBody = "";

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "otm-proc-"));
  secrets = makeSecrets();
  // A generated key; the stub serves its public half (invariant 3).
  const pair = await jose.generateKeyPair("RS256", { extractable: true });
  const jwk = {
    ...(await jose.exportJWK(pair.publicKey)),
    kid: "kid-proc",
    alg: "RS256",
    use: "sig",
  };
  jwksBody = JSON.stringify({ keys: [jwk] });
});
after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  secrets.cleanup();
});

const children: ChildProcess[] = [];
afterEach(() => {
  for (const p of children.splice(0)) {
    if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
  }
});

async function exited(c: { exit: Promise<number | null> }, ms = 5000) {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`child did not exit within ${ms} ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([c.exit, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function env(
  ports: [number, number, number],
  dir: string = stateDir,
): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    OTM_MCP_HOSTNAME: "mcp.example.test",
    OTM_INGEST_HOSTNAME: "ingest.example.test",
    OTM_LISTEN_ADDRESS: "127.0.0.1",
    OTM_MCP_PORT: String(ports[0]),
    OTM_INGEST_PORT: String(ports[1]),
    OTM_HEALTH_PORT: String(ports[2]),
    OTM_TRUSTED_PROXIES: "127.0.0.1",
    OTM_STATE_DIR: dir,
    OTM_INGEST_USERNAME_FILE: secrets.usernameFile,
    OTM_INGEST_PASSWORD_FILE: secrets.passwordFile,
    OTM_DEVICE_NAME: secrets.deviceName,
    OTM_OWNER_EMAIL: "owner@example.test",
    OTM_ACCESS_TEAM: TEAM,
    OTM_ACCESS_AUD: "ab".repeat(32),
  };
}

type Jwks = "ok" | "fail" | "wrong-url";

/**
 * The preload every spawned process gets (AC11): it replaces
 * `globalThis.fetch`, so no test reaches a non-loopback address. The stub
 * writes nothing to stdout or stderr.
 */
function fetchStub(mode: Jwks): string {
  const url = JSON.stringify(JWKS_URL);
  const body = JSON.stringify(jwksBody);
  if (mode === "fail") {
    return "globalThis.fetch = async () => { throw new TypeError('stub'); };";
  }
  return `globalThis.fetch = async (u) => String(u) === ${url} ? new Response(${body}, { status: 200 }) : new Response('', { status: 404 });`;
}

function freshStateDir(): string {
  return fs.mkdtempSync(path.join(stateDir, "case-"));
}

function nowS(): number {
  return Math.floor(Date.now() / 1000);
}

async function postLocation(port: number, tst: number): Promise<number | null> {
  const body = locationBody(tst);
  const r = await raw(
    port,
    ingestPost({
      auth: `Basic ${Buffer.from(`${secrets.username}:${secrets.password}`).toString("base64")}`,
      user: secrets.username,
      device: secrets.deviceName,
      body,
      headers: [["Connection", "close"]],
    }),
  );
  assert.equal(r.body, "[]", r.text);
  return r.status;
}

async function waitForFile(file: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fs.existsSync(file)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("state file was not written");
}

interface Child {
  proc: ChildProcess;
  out: () => string;
  err: () => string;
  lines: () => Array<Record<string, unknown>>;
  exit: Promise<number | null>;
  waitFor(code: string, ms?: number): Promise<void>;
}

function start(
  e: Record<string, string>,
  preload?: string,
  jwks: Jwks = "ok",
): Child {
  const imports = [fetchStub(jwks), ...(preload ? [preload] : [])].flatMap(
    (code) => ["--import", `data:text/javascript,${encodeURIComponent(code)}`],
  );
  const args = [...imports, MAIN];
  const proc = spawn(process.execPath, args, { env: e });
  children.push(proc);
  let out = "";
  let err = "";
  proc.stdout?.on("data", (d) => {
    out += d.toString();
  });
  proc.stderr?.on("data", (d) => {
    err += d.toString();
  });
  const exit = new Promise<number | null>((resolve) =>
    proc.on("close", (c) => resolve(c)),
  );
  const lines = () =>
    out
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  return {
    proc,
    out: () => out,
    err: () => err,
    lines,
    exit,
    async waitFor(code, ms = 5000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (lines().some((l) => l.code === code)) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timeout waiting for ${code}; out=${out} err=${err}`);
    },
  };
}

describe("process", () => {
  it("an invalid value exits 1 with a single config.invalid line naming the key", async () => {
    const e = env([1, 2, 3]);
    e.OTM_MCP_PORT = "MARKER-7f3a";
    const c = start(e);
    assert.equal(await exited(c), 1);
    const lines = c.lines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.code, "config.invalid");
    assert.equal(lines[0]?.level, "fatal");
    assert.equal(lines[0]?.key, "OTM_MCP_PORT");
    assert.ok(!c.out().includes("MARKER"));
  });

  for (const [key, value] of [
    ["OTM_OWNER_EMAIL", "no-at-sign"],
    ["OTM_ACCESS_TEAM", "Bad.Team"],
    ["OTM_ACCESS_AUD", "abc"],
  ] as const) {
    it(`an invalid ${key} exits 1 with config.invalid naming it and no value`, async () => {
      const e = env([1, 2, 3]);
      e[key] = value;
      const c = start(e);
      assert.equal(await exited(c), 1);
      assert.equal(c.lines().length, 1);
      assert.equal(c.lines()[0]?.code, "config.invalid");
      assert.equal(c.lines()[0]?.key, key);
      assert.ok(!c.out().includes(value));
    });
  }

  it("a JWKS that cannot be loaded logs jwks.load_failed, exits 1 and listens on nothing (AC11)", async () => {
    const ports = await freePorts();
    const c = start(env(ports), undefined, "fail");
    assert.equal(await exited(c), 1);
    const lines = c.lines();
    assert.equal(lines.length, 1, c.out());
    assert.equal(lines[0]?.code, "jwks.load_failed");
    assert.equal(lines[0]?.level, "fatal");
    assert.equal(Object.keys(lines[0] ?? {}).length, 3, "ts, level, code only");
    assert.equal(c.err(), "");
    for (const port of ports) {
      const refused = await new Promise<boolean>((resolve) => {
        const s = net.connect(port, "127.0.0.1");
        s.on("connect", () => {
          s.destroy();
          resolve(false);
        });
        s.on("error", () => resolve(true));
      });
      assert.ok(refused, `nothing listens on ${port}`);
    }
  });

  it("the JWKS is fetched from the URL built from the team name only", async () => {
    const ports = await freePorts();
    const e = env(ports);
    e.OTM_ACCESS_TEAM = "other-team";
    const c = start(e);
    assert.equal(await exited(c), 1);
    assert.equal(c.lines()[0]?.code, "jwks.load_failed");
  });

  it("with a valid JWKS the process starts after the JWKS load and health answers", async () => {
    const ports = await freePorts();
    const c = start(env(ports));
    await c.waitFor("server.start");
    assert.equal(c.lines()[0]?.code, "server.start", "nothing logged before");
    const health = await fetch(`http://127.0.0.1:${ports[2]}/healthz`);
    assert.equal(health.status, 200);
    c.proc.kill("SIGTERM");
    assert.equal(await exited(c), 0);
    assert.equal(c.err(), "");
  });

  it("a totally empty environment fails on the first key", async () => {
    const c = start({ PATH: process.env.PATH ?? "" });
    assert.equal(await exited(c), 1);
    assert.equal(c.lines().length, 1);
    assert.equal(c.lines()[0]?.key, "OTM_MCP_HOSTNAME");
  });

  it("starts, logs server.start, and stops on SIGTERM within 2 s", async () => {
    const ports = await freePorts();
    const c = start(env(ports));
    await c.waitFor("server.start");
    const startLine = c.lines().find((l) => l.code === "server.start");
    assert.deepEqual(startLine?.ports, {
      mcp: ports[0],
      ingest: ports[1],
      health: ports[2],
    });
    const res = await fetch(`http://127.0.0.1:${ports[2]}/healthz`);
    assert.equal(res.status, 200);
    const t0 = Date.now();
    c.proc.kill("SIGTERM");
    assert.equal(await exited(c), 0);
    assert.ok(Date.now() - t0 < 2000, "stopped at once");
    assert.equal(c.lines().filter((l) => l.code === "server.stop").length, 1);
  });

  it("stops on SIGINT within 2 s", async () => {
    const ports = await freePorts();
    const c = start(env(ports));
    await c.waitFor("server.start");
    const t0 = Date.now();
    c.proc.kill("SIGINT");
    assert.equal(await exited(c), 0);
    assert.ok(Date.now() - t0 < 2000, "stopped at once");
    assert.equal(c.lines().filter((l) => l.code === "server.stop").length, 1);
  });

  it("two SIGTERMs with an open connection log server.stop once and exit 0", async () => {
    const ports = await freePorts();
    const c = start(env(ports));
    await c.waitFor("server.start");
    const sock = net.connect(ports[0], "127.0.0.1");
    sock.on("error", () => {});
    await new Promise<void>((r) => sock.on("connect", () => r()));
    sock.write("GET /mcp HTTP/1.1\r\nHost: mcp.example.test\r\nX-Part: a");
    await new Promise((r) => setTimeout(r, 100));
    c.proc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 100));
    c.proc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      c.lines().filter((l) => l.code === "server.stop").length,
      0,
      "still waiting for the connection",
    );
    sock.destroy();
    assert.equal(await exited(c), 0);
    assert.equal(c.lines().filter((l) => l.code === "server.stop").length, 1);
  });

  it("a port in use logs server.listen_failed and exits 1", async () => {
    const ports = await freePorts();
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(ports[1], "127.0.0.1", r));
    try {
      const c = start(env(ports));
      assert.equal(await exited(c), 1);
      const failed = c.lines().find((l) => l.code === "server.listen_failed");
      assert.ok(failed, c.out());
      assert.equal(failed?.level, "fatal");
      assert.equal(failed?.listener, "ingest");
      assert.ok(!c.lines().some((l) => l.code === "process.uncaught"));
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });

  it("an invalid state file logs state.invalid, exits 1, and prints no file content", async () => {
    const ports = await freePorts();
    const dir = freshStateDir();
    fs.writeFileSync(
      path.join(dir, "latest.json"),
      '{"version":1,"point":MARKER-7f3a',
    );
    const c = start(env(ports, dir));
    assert.equal(await exited(c), 1);
    const lines = c.lines();
    assert.equal(lines.length, 1, c.out());
    assert.equal(lines[0]?.code, "state.invalid");
    assert.equal(lines[0]?.level, "fatal");
    assert.ok(!c.out().includes("MARKER"));
    assert.equal(c.err(), "");
  });

  it("a state file with a future tst logs state.future and exits 1", async () => {
    const ports = await freePorts();
    const dir = freshStateDir();
    fs.writeFileSync(
      path.join(dir, "latest.json"),
      JSON.stringify({
        version: 1,
        point: {
          lat: 1,
          lon: 2,
          tst: nowS() + 100_000,
          received_at: nowS(),
        },
      }),
    );
    const c = start(env(ports, dir));
    assert.equal(await exited(c), 1);
    const lines = c.lines();
    assert.equal(lines.length, 1, c.out());
    assert.equal(lines[0]?.code, "state.future");
    assert.equal(lines[0]?.level, "fatal");
    assert.equal(c.err(), "");
  });

  it("a SIGTERM with a pending point leaves the point in the file", async () => {
    const ports = await freePorts();
    const dir = freshStateDir();
    const c = start(env(ports, dir));
    await c.waitFor("server.start");
    const t = nowS();
    assert.equal(await postLocation(ports[1], t), 200);
    await waitForFile(path.join(dir, "latest.json"));
    assert.equal(await postLocation(ports[1], t + 1), 200);
    c.proc.kill("SIGTERM");
    assert.equal(await exited(c), 0);
    const stored = JSON.parse(
      fs.readFileSync(path.join(dir, "latest.json"), "utf8"),
    );
    assert.equal(stored.point.tst, t + 1, "the pending point was flushed");
    assert.equal(stored.point.lat, 51.123456);
    assert.equal(
      c.lines().filter((l) => l.code === "store.write_failed").length,
      0,
    );
    assert.equal(c.lines().filter((l) => l.code === "server.stop").length, 1);
    assert.deepEqual(
      fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")),
      [],
    );
  });

  it("a SIGTERM with a pending point and an unwritable state dir logs one store.write_failed, then server.stop, exit 0", async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("running as root: the directory stays writable");
      return;
    }
    const ports = await freePorts();
    const dir = freshStateDir();
    const c = start(env(ports, dir));
    await c.waitFor("server.start");
    const tst = nowS();
    try {
      assert.equal(await postLocation(ports[1], tst), 200);
      await waitForFile(path.join(dir, "latest.json"));
      fs.chmodSync(dir, 0o500);
      assert.equal(await postLocation(ports[1], tst + 1), 200);
      c.proc.kill("SIGTERM");
      assert.equal(await exited(c), 0);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    const lines = c.lines();
    assert.equal(
      lines.filter((l) => l.code === "store.write_failed").length,
      1,
      c.out(),
    );
    const failed = lines.find((l) => l.code === "store.write_failed");
    assert.equal(failed?.level, "error");
    assert.equal(lines.filter((l) => l.code === "server.stop").length, 1);
    assert.ok(!lines.some((l) => l.code === "process.uncaught"));
    assert.ok(
      lines.findIndex((l) => l.code === "store.write_failed") <
        lines.findIndex((l) => l.code === "server.stop"),
      "write_failed comes before server.stop",
    );
    assert.equal(c.err(), "");
    assert.ok(!c.out().includes("51.1234"), "no coordinates in the output");
    const stored = JSON.parse(
      fs.readFileSync(path.join(dir, "latest.json"), "utf8"),
    );
    assert.equal(stored.point.tst, tst, "the first point is still on disk");
  });

  it("a failing log write during a fatal event still exits 1, with nothing on stderr", async () => {
    const ports = await freePorts();
    const trigger = `process.once("SIGUSR2", () => { process.stdout.write = () => { throw new Error("MARKER-7f3a"); }; throw new TypeError("MARKER-7f3a"); });`;
    const c = start(env(ports), trigger);
    await c.waitFor("server.start");
    c.proc.kill("SIGUSR2");
    assert.equal(await exited(c), 1);
    assert.equal(c.err(), "");
    assert.ok(!c.out().includes("MARKER"));
  });

  it("two fatal events log process.uncaught once (one-shot guard)", async () => {
    const ports = await freePorts();
    const trigger = `process.once("SIGUSR2", () => { process.emit("uncaughtException", new Error("a")); process.emit("uncaughtException", new Error("b")); });`;
    const c = start(env(ports), trigger);
    await c.waitFor("server.start");
    c.proc.kill("SIGUSR2");
    assert.equal(await exited(c), 1);
    assert.equal(
      c.lines().filter((l) => l.code === "process.uncaught").length,
      1,
      c.out(),
    );
    assert.equal(c.err(), "");
  });

  const fatalCases: Array<[string, string, string]> = [
    [
      "an uncaught TypeError logs only its name",
      'throw new TypeError("MARKER-7f3a");',
      "TypeError",
    ],
    [
      "an unhandled rejection with a bad error name logs name Error",
      'const e = new Error("MARKER-7f3a"); e.name = "Bad Name MARKER-7f3a"; Promise.reject(e);',
      "Error",
    ],
    ["a thrown string logs name Error", 'throw "MARKER-7f3a";', "Error"],
    [
      "an unhandled rejection with a string reason logs name Error",
      'Promise.reject("MARKER-7f3a");',
      "Error",
    ],
  ];
  for (const [title, preload, name] of fatalCases) {
    it(`${title}, exits 1, leaks nothing`, async () => {
      const ports = await freePorts();
      const trigger = `process.once("SIGUSR2", () => { ${preload} });`;
      const c = start(env(ports), trigger);
      await c.waitFor("server.start");
      c.proc.kill("SIGUSR2");
      assert.equal(await exited(c), 1);
      const fatal = c.lines().filter((l) => l.code === "process.uncaught");
      assert.equal(fatal.length, 1, c.out());
      assert.equal(fatal[0]?.level, "fatal");
      assert.equal(fatal[0]?.name, name);
      assert.ok(!c.out().includes("MARKER"));
      assert.ok(!c.err().includes("MARKER"));
      assert.equal(c.err(), "");
    });
  }
});
