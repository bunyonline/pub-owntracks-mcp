import fs from "node:fs";
import path from "node:path";
import { sha256 } from "./ingest/auth.ts";
import { parseIp } from "./net.ts";

export interface Config {
  mcpHostname: string;
  ingestHostname: string;
  listenAddress: string;
  mcpPort: number;
  ingestPort: number;
  healthPort: number;
  trustedProxies: ReadonlySet<string>;
  stateDir: string;
  /** SHA-256 digests only: no plaintext credential is kept. */
  ingestUserDigest: Buffer;
  ingestPassDigest: Buffer;
  deviceName: string;
  /** Lowercased. */
  ownerEmail: string;
  accessTeam: string;
  accessAud: string;
}

/** A failure names the env key only, never a value. */
export type ConfigResult =
  | { ok: true; config: Config }
  | { ok: false; key: string };

type Env = Record<string, string | undefined>;

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const DIGITS = /^[0-9]+$/;

function parseHostname(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const host = value.toLowerCase();
  if (host.length < 1 || host.length > 253) return null;
  const labels = host.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((l) => LABEL.test(l))) return null;
  if (DIGITS.test(labels[labels.length - 1] as string)) return null;
  return host;
}

function parsePort(value: string | undefined): number | null {
  if (typeof value !== "string") return null;
  if (!/^[0-9]{1,5}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= 65535 ? n : null;
}

function parseProxies(value: string | undefined): Set<string> | null {
  if (typeof value !== "string") return null;
  const entries = value.split(",");
  if (entries.length < 1 || entries.length > 16) return null;
  const out = new Set<string>();
  for (const e of entries) {
    const ip = parseIp(e);
    if (ip === null) return null;
    out.add(ip);
  }
  return out;
}

function checkStateDir(value: string | undefined): string | null {
  if (typeof value !== "string" || value === "") return null;
  if (!path.isAbsolute(value)) return null;
  try {
    if (!fs.statSync(value).isDirectory()) return null;
    fs.accessSync(value, fs.constants.W_OK);
  } catch {
    return null;
  }
  return value;
}

const MAX_SECRET_FILE_BYTES = 1024;
const USERNAME = /^[A-Za-z0-9._-]{1,64}$/;
const PASSWORD = /^[\x21-\x7e]{32,256}$/;
const DEVICE = /^[A-Za-z0-9._-]{1,64}$/;
const ACCESS_TEAM = /^[a-z0-9-]{1,63}$/;
const ACCESS_AUD = /^[a-f0-9]{64}$/;
const EMAIL_ALLOWED = /^[\x21-\x7e]+$/;

/**
 * Plan §4.1: 3-254 characters, all printable ASCII (no whitespace, control or
 * non-ASCII character, so lowercasing cannot fold anything), exactly one `@`,
 * non-empty local part and domain.
 */
function parseOwnerEmail(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  if (value.length < 3 || value.length > 254) return null;
  if (!EMAIL_ALLOWED.test(value)) return null;
  const parts = value.split("@");
  if (parts.length !== 2) return null;
  if (parts[0] === "" || parts[1] === "") return null;
  return value.toLowerCase();
}

/**
 * Reads a secret file: an absolute path to a regular file of at most 1 KiB.
 * Returns the UTF-8 text without one trailing `\r\n` or `\n`, or null.
 */
function readSecretFile(value: string | undefined): string | null {
  if (typeof value !== "string" || value === "") return null;
  if (!path.isAbsolute(value)) return null;
  try {
    const stat = fs.statSync(value);
    if (!stat.isFile() || stat.size > MAX_SECRET_FILE_BYTES) return null;
    const bytes = fs.readFileSync(value);
    if (bytes.length > MAX_SECRET_FILE_BYTES) return null;
    const text = bytes.toString("utf8");
    if (text.endsWith("\r\n")) return text.slice(0, -2);
    if (text.endsWith("\n")) return text.slice(0, -1);
    return text;
  } catch {
    return null;
  }
}

/** Validates the environment in table order; the first failing key wins. */
export function loadConfig(env: Env): ConfigResult {
  const fail = (key: string): ConfigResult => ({ ok: false, key });

  const mcpHostname = parseHostname(env.OTM_MCP_HOSTNAME);
  if (mcpHostname === null) return fail("OTM_MCP_HOSTNAME");

  const ingestHostname = parseHostname(env.OTM_INGEST_HOSTNAME);
  if (ingestHostname === null || ingestHostname === mcpHostname) {
    return fail("OTM_INGEST_HOSTNAME");
  }

  const listenAddress =
    typeof env.OTM_LISTEN_ADDRESS === "string"
      ? parseIp(env.OTM_LISTEN_ADDRESS)
      : null;
  if (listenAddress === null) return fail("OTM_LISTEN_ADDRESS");

  const mcpPort = parsePort(env.OTM_MCP_PORT);
  if (mcpPort === null) return fail("OTM_MCP_PORT");

  const ingestPort = parsePort(env.OTM_INGEST_PORT);
  if (ingestPort === null || ingestPort === mcpPort) {
    return fail("OTM_INGEST_PORT");
  }

  const healthPort = parsePort(env.OTM_HEALTH_PORT);
  if (
    healthPort === null ||
    healthPort === mcpPort ||
    healthPort === ingestPort
  ) {
    return fail("OTM_HEALTH_PORT");
  }

  const trustedProxies = parseProxies(env.OTM_TRUSTED_PROXIES);
  if (trustedProxies === null) return fail("OTM_TRUSTED_PROXIES");

  const stateDir = checkStateDir(env.OTM_STATE_DIR);
  if (stateDir === null) return fail("OTM_STATE_DIR");

  const username = readSecretFile(env.OTM_INGEST_USERNAME_FILE);
  if (username === null || !USERNAME.test(username)) {
    return fail("OTM_INGEST_USERNAME_FILE");
  }

  const password = readSecretFile(env.OTM_INGEST_PASSWORD_FILE);
  if (password === null || !PASSWORD.test(password) || password === username) {
    return fail("OTM_INGEST_PASSWORD_FILE");
  }

  const deviceName = env.OTM_DEVICE_NAME;
  if (typeof deviceName !== "string" || !DEVICE.test(deviceName)) {
    return fail("OTM_DEVICE_NAME");
  }

  const ownerEmail = parseOwnerEmail(env.OTM_OWNER_EMAIL);
  if (ownerEmail === null) return fail("OTM_OWNER_EMAIL");

  const accessTeam = env.OTM_ACCESS_TEAM;
  if (typeof accessTeam !== "string" || !ACCESS_TEAM.test(accessTeam)) {
    return fail("OTM_ACCESS_TEAM");
  }

  const accessAud = env.OTM_ACCESS_AUD;
  if (typeof accessAud !== "string" || !ACCESS_AUD.test(accessAud)) {
    return fail("OTM_ACCESS_AUD");
  }

  return {
    ok: true,
    config: {
      mcpHostname,
      ingestHostname,
      listenAddress,
      mcpPort,
      ingestPort,
      healthPort,
      trustedProxies,
      stateDir,
      ingestUserDigest: sha256(username),
      ingestPassDigest: sha256(password),
      deviceName,
      ownerEmail,
      accessTeam,
      accessAud,
    },
  };
}
