import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import * as jose from "jose";
import type { Config } from "../src/config.ts";
import type { Deps, Overrides } from "../src/http/listeners.ts";
import { createListeners, listenAll } from "../src/http/listeners.ts";
import { sha256 } from "../src/ingest/auth.ts";
import type { Limiter } from "../src/limiter.ts";
import { createLimiter } from "../src/limiter.ts";
import type { Logger, RequestCall } from "../src/log.ts";
import { createLogger } from "../src/log.ts";
import { buildIssuer, buildJwksUrl } from "../src/mcp/auth.ts";
import type { KeyStore } from "../src/mcp/jwks.ts";
import { createKeyStore } from "../src/mcp/jwks.ts";
import type { Store } from "../src/store.ts";
import { createStore } from "../src/store.ts";

export const MCP_HOST = "mcp.example.test";
export const INGEST_HOST = "ingest.example.test";

export interface Secrets {
  dir: string;
  usernameFile: string;
  passwordFile: string;
  username: string;
  password: string;
  deviceName: string;
  cleanup(): void;
}

/** Generated throwaway credentials in a fresh temp directory. */
export function makeSecrets(): Secrets {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otm-secrets-"));
  const username = `user-${crypto.randomBytes(6).toString("hex")}`;
  const password = crypto.randomBytes(24).toString("hex");
  const deviceName = `dev-${crypto.randomBytes(5).toString("hex")}`;
  const usernameFile = path.join(dir, "ingest_username");
  const passwordFile = path.join(dir, "ingest_password");
  fs.writeFileSync(usernameFile, `${username}\n`);
  fs.writeFileSync(passwordFile, `${password}\n`);
  return {
    dir,
    usernameFile,
    passwordFile,
    username,
    password,
    deviceName,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export const OWNER_EMAIL = "owner@example.test";
export const TEAM = "test-team";

export type FetchImpl = (
  url: unknown,
  init?: RequestInit,
) => Promise<Response> | Response;

export interface SignOptions {
  /** Merged over the default claims; an `undefined` value removes a claim. */
  claims?: Record<string, unknown>;
  /** Protected header `kid` (default: the harness key's). */
  kid?: string | undefined;
  /** Signs with this private key instead of the harness key. */
  key?: CryptoKey;
  /** Extra or replaced protected header members. */
  header?: Record<string, unknown>;
}

export interface JwksControl {
  /** Replaces the `fetch` the key store uses; `null` restores the default. */
  setFetch(impl: FetchImpl | null): void;
  /** Number of fetches the key store has made. */
  calls(): number;
  /** Adds a freshly generated key to the served set; returns its private key. */
  publish(kid: string): Promise<CryptoKey>;
  /** A freshly generated key that is never served. */
  stranger(): Promise<CryptoKey>;
  /** The default response body of the served set. */
  body(): string;
}

export interface HarnessOptions {
  /** Passed as `deps.mcpTest`. */
  mcpTest?: Deps["mcpTest"];
  trusted?: string[];
  overrides?: Overrides;
  wrapLogger?: (logger: Logger) => Logger;
  wrapStore?: (store: Store) => Store;
  sink?: (line: string) => void;
}

export interface Harness {
  config: Config;
  /** Plaintext test credentials; `Config` holds only digests. */
  username: string;
  password: string;
  store: Store;
  limiter: Limiter;
  failLimiter: Limiter;
  keyStateLimiter: Limiter;
  keyStore: KeyStore;
  issuer: string;
  audience: string;
  jwks: JwksControl;
  /** Signs an Access-style token with the harness clock. */
  sign(options?: SignOptions): Promise<string>;
  stateDir: string;
  /** `Authorization` header value for the test credentials. */
  basic(): string;
  /** The harness clock in whole seconds. */
  nowS(): number;
  servers: ReturnType<typeof createListeners>;
  ports: { mcp: number; ingest: number; health: number };
  lines: string[];
  calls: RequestCall[];
  parsed(): Array<Record<string, unknown>>;
  advance(ms: number): void;
  close(): Promise<void>;
}

export async function startHarness(
  options: HarnessOptions = {},
): Promise<Harness> {
  const lines: string[] = [];
  const calls: RequestCall[] = [];
  let time = Date.parse("2026-03-01T12:00:00.000Z");
  const now = () => time;
  const base = createLogger({
    sink: options.sink ?? ((l) => lines.push(l)),
    now,
    observer: (c) => calls.push(c),
  });
  const logger = options.wrapLogger ? options.wrapLogger(base) : base;
  const secrets = makeSecrets();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "otm-state-"));
  const realStore = createStore({ stateDir, now, onLifecycle: () => {} });
  const store = options.wrapStore ? options.wrapStore(realStore) : realStore;
  const limiter = createLimiter({ now });
  const failLimiter = createLimiter({ now });
  const keyStateLimiter = createLimiter({ now });
  const issuer = buildIssuer(TEAM);
  const audience = crypto.randomBytes(32).toString("hex");
  const mainKey = await jose.generateKeyPair("RS256", { extractable: true });
  const mainKid = "kid-main";
  const publicKeys: jose.JWK[] = [
    {
      ...(await jose.exportJWK(mainKey.publicKey)),
      kid: mainKid,
      alg: "RS256",
      use: "sig",
    },
  ];
  const served = () => JSON.stringify({ keys: publicKeys });
  const defaultFetch: FetchImpl = () => new Response(served(), { status: 200 });
  let fetchImpl: FetchImpl = defaultFetch;
  let fetchCalls = 0;
  const keyStore = createKeyStore({
    url: buildJwksUrl(TEAM),
    fetch: ((url: unknown, init?: RequestInit) => {
      fetchCalls++;
      return Promise.resolve(fetchImpl(url, init));
    }) as typeof fetch,
    now,
    onLifecycle: () => {},
  });
  await keyStore.load();
  const jwks: JwksControl = {
    setFetch: (impl) => {
      fetchImpl = impl ?? defaultFetch;
    },
    calls: () => fetchCalls,
    publish: async (kid) => {
      const pair = await jose.generateKeyPair("RS256", { extractable: true });
      publicKeys.push({
        ...(await jose.exportJWK(pair.publicKey)),
        kid,
        alg: "RS256",
        use: "sig",
      });
      return pair.privateKey;
    },
    stranger: async () =>
      (await jose.generateKeyPair("RS256", { extractable: true })).privateKey,
    body: served,
  };
  const sign = async (o: SignOptions = {}): Promise<string> => {
    const iat = Math.floor(time / 1000);
    const claims: Record<string, unknown> = {
      iss: issuer,
      aud: [audience],
      email: OWNER_EMAIL,
      sub: "subject-1",
      iat,
      exp: iat + 900,
      ...o.claims,
    };
    for (const [k, v] of Object.entries(claims)) {
      if (v === undefined) delete claims[k];
    }
    const header: Record<string, unknown> = {
      alg: "RS256",
      kid: "kid" in o ? o.kid : mainKid,
      ...o.header,
    };
    for (const [k, v] of Object.entries(header)) {
      if (v === undefined) delete header[k];
    }
    return new jose.SignJWT(claims as jose.JWTPayload)
      .setProtectedHeader(header as jose.CompactJWSHeaderParameters)
      .sign(o.key ?? mainKey.privateKey);
  };
  const config: Config = {
    mcpHostname: MCP_HOST,
    ingestHostname: INGEST_HOST,
    listenAddress: "127.0.0.1",
    mcpPort: 0,
    ingestPort: 0,
    healthPort: 0,
    trustedProxies: new Set(options.trusted ?? ["127.0.0.1"]),
    stateDir,
    ingestUserDigest: sha256(secrets.username),
    ingestPassDigest: sha256(secrets.password),
    deviceName: secrets.deviceName,
    ownerEmail: OWNER_EMAIL,
    accessTeam: TEAM,
    accessAud: audience,
  };
  const servers = createListeners(
    config,
    {
      logger,
      now,
      ingest: { store, limiter },
      mcp: {
        store,
        keyStore,
        failLimiter,
        keyStateLimiter,
        issuer,
        audience,
        ownerEmail: OWNER_EMAIL,
      },
      ...(options.mcpTest === undefined ? {} : { mcpTest: options.mcpTest }),
    },
    options.overrides,
  );
  await listenAll(servers, config);
  const port = (s: net.Server) => (s.address() as net.AddressInfo).port;
  return {
    config,
    username: secrets.username,
    password: secrets.password,
    store,
    limiter,
    failLimiter,
    keyStateLimiter,
    keyStore,
    issuer,
    audience,
    jwks,
    sign,
    stateDir,
    basic: () =>
      `Basic ${Buffer.from(`${secrets.username}:${secrets.password}`).toString("base64")}`,
    nowS: () => Math.floor(time / 1000),
    servers,
    ports: {
      mcp: port(servers.mcp),
      ingest: port(servers.ingest),
      health: port(servers.health),
    },
    lines,
    calls,
    parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
    advance(ms) {
      time += ms;
    },
    async close() {
      keyStore.stop();
      for (const s of [servers.mcp, servers.ingest, servers.health]) {
        s.closeAllConnections();
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
      try {
        await realStore.flush();
      } catch {
        // a failed write is not a test failure
      }
      realStore.close();
      secrets.cleanup();
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

export interface RawResult {
  text: string;
  status: number | null;
  headers: Record<string, string>;
  body: string;
  closed: boolean;
  error: string | null;
  ms: number;
}

export function parseResponse(text: string): {
  status: number | null;
  headers: Record<string, string>;
  body: string;
} {
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(text);
  const split = text.indexOf("\r\n\r\n");
  const headers: Record<string, string> = {};
  let body = "";
  if (split >= 0) {
    for (const line of text.slice(0, split).split("\r\n").slice(1)) {
      const i = line.indexOf(":");
      if (i > 0)
        headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
    }
    body = text.slice(split + 4);
  }
  return { status: m ? Number(m[1]) : null, headers, body };
}

export interface RawOptions {
  timeoutMs?: number;
  /** Chunks written one after the other (default: a single write). */
  chunks?: Array<string | Buffer>;
  /** Close our side after writing (half-close). */
  end?: boolean;
}

/** Send raw bytes over a TCP socket and read until the server closes it. */
export function raw(
  port: number,
  data: string | Buffer,
  options: RawOptions = {},
): Promise<RawResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = net.connect(port, "127.0.0.1");
    const parts: Buffer[] = [];
    let closed = false;
    let error: string | null = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      const text = Buffer.concat(parts).toString("latin1");
      resolve({
        text,
        ...parseResponse(text),
        closed,
        error,
        ms: Date.now() - start,
      });
    };
    const timer = setTimeout(finish, options.timeoutMs ?? 3000);
    socket.on("data", (d: Buffer) => parts.push(d));
    socket.on("error", (e) => {
      error = (e as NodeJS.ErrnoException).code ?? "error";
    });
    socket.on("close", () => {
      closed = true;
      finish();
    });
    socket.on("connect", () => {
      for (const c of options.chunks ?? [data]) socket.write(c);
      if (options.end) socket.end();
    });
  });
}

export function request(
  method: string,
  path: string,
  headers: Array<[string, string]>,
  version = "1.1",
): string {
  const head = headers.map(([n, v]) => `${n}: ${v}\r\n`).join("");
  return `${method} ${path} HTTP/${version}\r\n${head}\r\n`;
}

export function goodHeaders(
  host: string = MCP_HOST,
  ip = "203.0.113.9",
): Array<[string, string]> {
  return [
    ["Host", host],
    ["CF-Connecting-IP", ip],
  ];
}

/** Three free ports, found by holding three sockets open at once. */
export async function freePorts(): Promise<[number, number, number]> {
  const servers = [net.createServer(), net.createServer(), net.createServer()];
  const ports: number[] = [];
  for (const s of servers) {
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    ports.push((s.address() as net.AddressInfo).port);
  }
  for (const s of servers) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  return ports as [number, number, number];
}

export interface ParsedResponse {
  status: number | null;
  headers: Record<string, string>;
  body: string;
}

/** Splits back-to-back responses (every one has a Content-Length). */
export function parseResponses(text: string): ParsedResponse[] {
  const out: ParsedResponse[] = [];
  let rest = text;
  while (rest.length > 0) {
    const split = rest.indexOf("\r\n\r\n");
    if (split < 0) throw new Error("unparsed trailing bytes: incomplete head");
    const head = parseResponse(rest.slice(0, split + 4));
    const length = Number(head.headers["content-length"] ?? "0");
    const bodyStart = split + 4;
    if (rest.length < bodyStart + length) {
      throw new Error(
        "unparsed trailing bytes: body shorter than Content-Length",
      );
    }
    out.push({ ...head, body: rest.slice(bodyStart, bodyStart + length) });
    rest = rest.slice(bodyStart + length);
  }
  return out;
}

export interface Conn {
  send(data: string | Buffer): void;
  text(): string;
  /** Resolves true when `predicate(text)` holds, false on timeout. */
  waitFor(predicate: (text: string) => boolean, ms?: number): Promise<boolean>;
  /** Resolves true when the socket has closed, false on timeout. */
  closed(ms?: number): Promise<boolean>;
  destroy(): void;
}

/** An open raw connection for tests that write in several steps. */
export async function connect(port: number): Promise<Conn> {
  const socket = net.connect(port, "127.0.0.1");
  const parts: Buffer[] = [];
  let isClosed = false;
  socket.on("data", (d: Buffer) => parts.push(d));
  socket.on("error", () => {});
  socket.on("close", () => {
    isClosed = true;
  });
  await new Promise<void>((resolve) => socket.on("connect", () => resolve()));
  const text = () => Buffer.concat(parts).toString("latin1");
  const until = async (check: () => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return true;
      await new Promise((r) => setTimeout(r, 10));
    }
    return check();
  };
  return {
    send: (data) => {
      socket.write(data);
    },
    text,
    waitFor: (predicate, ms = 2000) => until(() => predicate(text()), ms),
    closed: (ms = 2000) => until(() => isClosed, ms),
    destroy: () => socket.destroy(),
  };
}

export interface IngestPostOptions {
  auth: string;
  user: string;
  device: string;
  body: string | Buffer;
  ip?: string;
  /** Extra headers; they replace the default of the same name. */
  headers?: Array<[string, string]>;
  path?: string;
  method?: string;
  /** Default headers to leave out (case-insensitive). */
  omit?: string[];
}

/** A complete authenticated `POST /pub` (as the phone sends it). */
export function ingestPost(o: IngestPostOptions): string {
  const defaults: Array<[string, string]> = [
    ["Host", INGEST_HOST],
    ["CF-Connecting-IP", o.ip ?? "203.0.113.9"],
    ["Authorization", o.auth],
    ["Content-Type", "application/json"],
    ["X-Limit-U", o.user],
    ["X-Limit-D", o.device],
    ["Content-Length", String(Buffer.byteLength(o.body))],
  ];
  const extra = o.headers ?? [];
  const replaced = new Set([
    ...extra.map(([n]) => n.toLowerCase()),
    ...(o.omit ?? []).map((n) => n.toLowerCase()),
  ]);
  const headers = [
    ...defaults.filter(([n]) => !replaced.has(n.toLowerCase())),
    ...extra,
  ];
  const head = request(o.method ?? "POST", o.path ?? "/pub", headers);
  return (
    head + (typeof o.body === "string" ? o.body : o.body.toString("latin1"))
  );
}

/** A location body with the usual extra fields. */
export function locationBody(
  tst: number,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    _type: "location",
    lat: 51.123456,
    lon: -0.654321,
    tst,
    acc: 12,
    ...extra,
  });
}
