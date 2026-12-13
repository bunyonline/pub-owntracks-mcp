import * as jose from "jose";
import type { KeyStore, RefreshResult } from "./jwks.ts";

// JWT verification (design §3.2 and §3.3, plan §4.3). This module never
// logs and never throws. A failure says only "token" or "key_state": nothing
// about which check failed, and nothing from the token, leaves it.

export type AccessResult =
  | { ok: true }
  | { ok: false; kind: "token" }
  | { ok: false; kind: "key_state"; bucket: boolean };

export interface AccessDeps {
  keyStore: Pick<KeyStore, "keySet" | "has" | "isStale" | "refreshForKid">;
  issuer: string;
  audience: string;
  /** Already lowercased. */
  ownerEmail: string;
  /** Milliseconds. */
  now: () => number;
}

const HEADER_NAME = "cf-access-jwt-assertion";
const MAX_TOKEN_LENGTH = 8 * 1024;
const MAX_HEADER_DECODED = 1024;
const MAX_KID_LENGTH = 128;
const REFRESH_CAP_MS = 5_000;
const CLOCK_TOLERANCE_S = 30;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

const TOKEN: AccessResult = { ok: false, kind: "token" };

/** Both assume the team name was already validated (`^[a-z0-9-]{1,63}$`). */
export function buildIssuer(team: string): string {
  return `https://${team}.cloudflareaccess.com`;
}

export function buildJwksUrl(team: string): string {
  return `${buildIssuer(team)}/cdn-cgi/access/certs`;
}

/** The single header value, or null for none, several, empty or too long. */
function singleToken(rawHeaders: string[]): string | null {
  let found: string | null = null;
  let count = 0;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] as string).toLowerCase() === HEADER_NAME) {
      count++;
      found = rawHeaders[i + 1] as string;
    }
  }
  if (count !== 1 || found === null) return null;
  if (found.length === 0 || found.length > MAX_TOKEN_LENGTH) return null;
  return found;
}

/** Plan §4.3 step 2: three parts, a small JSON header with alg and kid. */
function parseStructure(token: string): { kid: string } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  for (const part of parts) {
    // A length of 1 mod 4 is never valid base64url (jose rejects it too).
    if (part.length === 0 || part.length % 4 === 1 || !BASE64URL.test(part)) {
      return null;
    }
  }
  const headerPart = parts[0] as string;
  // 4 base64url characters carry at most 3 bytes.
  if (headerPart.length > Math.ceil((MAX_HEADER_DECODED * 4) / 3) + 3) {
    return null;
  }
  const bytes = Buffer.from(headerPart, "base64url");
  if (bytes.length > MAX_HEADER_DECODED) return null;
  let header: unknown;
  try {
    header = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return null;
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) {
    return null;
  }
  const { alg, kid } = header as Record<string, unknown>;
  if (alg !== "RS256") return null;
  if (
    typeof kid !== "string" ||
    kid.length < 1 ||
    kid.length > MAX_KID_LENGTH
  ) {
    return null;
  }
  return { kid };
}

/** `refreshForKid()` awaited with a 5 s cap; the cap's timer is always cleared. */
async function refreshWithCap(
  keyStore: AccessDeps["keyStore"],
): Promise<RefreshResult | "cap"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<"cap">((resolve) => {
    timer = setTimeout(() => resolve("cap"), REFRESH_CAP_MS);
  });
  const refresh = (async (): Promise<RefreshResult> => {
    try {
      return await keyStore.refreshForKid();
    } catch {
      return "failed";
    }
  })();
  try {
    return await Promise.race([refresh, cap]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function refreshInBackground(keyStore: AccessDeps["keyStore"]): void {
  try {
    Promise.resolve(keyStore.refreshForKid()).catch(() => {});
  } catch {
    // never reaches the caller
  }
}

export async function verifyAccess(
  rawHeaders: string[],
  deps: AccessDeps,
): Promise<AccessResult> {
  try {
    // 1. Exactly one header, non-empty, at most 8 KiB.
    const token = singleToken(rawHeaders);
    if (token === null) return TOKEN;

    // 2. Structure, whatever the key state.
    const structure = parseStructure(token);
    if (structure === null) return TOKEN;
    const { kid } = structure;

    // 3. Key state.
    const { keyStore } = deps;
    if (keyStore.isStale()) {
      if (!keyStore.has(kid)) refreshInBackground(keyStore);
      return { ok: false, kind: "key_state", bucket: false };
    }
    if (!keyStore.has(kid)) {
      const outcome = await refreshWithCap(keyStore);
      if (outcome !== "refreshed") {
        return { ok: false, kind: "key_state", bucket: true };
      }
      if (!keyStore.has(kid)) return TOKEN;
    }

    // 4. Signature, issuer, audience, expiry, not-before.
    let payload: jose.JWTPayload;
    try {
      ({ payload } = await jose.jwtVerify(token, keyStore.keySet(), {
        algorithms: ["RS256"],
        issuer: deps.issuer,
        audience: deps.audience,
        clockTolerance: CLOCK_TOLERANCE_S,
        requiredClaims: ["exp", "sub"],
        currentDate: new Date(deps.now()),
      }));
    } catch {
      return TOKEN;
    }

    // 5. Identity.
    const { email, sub } = payload as Record<string, unknown>;
    // Printable ASCII only, so `toLowerCase` lowercases ASCII and nothing
    // else (U+212A would otherwise fold to `k`).
    if (typeof email !== "string" || !PRINTABLE_ASCII.test(email)) return TOKEN;
    if (email.toLowerCase() !== deps.ownerEmail) return TOKEN;
    if (typeof sub !== "string" || sub.length === 0) return TOKEN;
    return { ok: true };
  } catch {
    return TOKEN;
  }
}
