import { clientKey, normalizePeer, parseIp } from "../net.ts";

export interface RequestHead {
  rawHeaders: readonly string[];
  remoteAddress: string | undefined;
}

export type PipelineResult =
  | { ok: true; clientKey: string }
  | { ok: false; status: number; code: string; peerKey: string };

/** Headers that must occur at most once (design §8). */
const SINGLE_VALUED = new Set([
  "host",
  "authorization",
  "cf-access-jwt-assertion",
  "cf-connecting-ip",
  "origin",
  "content-type",
  "content-encoding",
  "x-limit-u",
  "x-limit-d",
]);

/** First value of a header from rawHeaders (names compared case-insensitively). */
function headerValue(
  rawHeaders: readonly string[],
  name: string,
): string | undefined {
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] as string).toLowerCase() === name) {
      return rawHeaders[i + 1] as string;
    }
  }
  return undefined;
}

/**
 * Design §4.3/§5.1 steps 1 to 4. Pure function of the head and the config.
 * Each step returns at once on failure.
 */
export function runPipeline(
  head: RequestHead,
  hostname: string,
  trustedProxies: ReadonlySet<string>,
): PipelineResult {
  const peer = normalizePeer(head.remoteAddress);
  const peerKey = peer ?? "unknown";
  const fail = (status: number, code: string): PipelineResult => ({
    ok: false,
    status,
    code,
    peerKey,
  });

  // 1. Duplicates.
  const counts = new Map<string, number>();
  for (let i = 0; i < head.rawHeaders.length; i += 2) {
    const name = (head.rawHeaders[i] as string).toLowerCase();
    if (SINGLE_VALUED.has(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const n of counts.values()) {
    if (n > 1) return fail(400, "header.duplicate");
  }

  // 2. Host.
  const host = headerValue(head.rawHeaders, "host");
  if (host === undefined || host === "") return fail(400, "host.missing");
  if (host.toLowerCase() !== hostname) return fail(421, "host.mismatch");

  // 3. Peer.
  if (peer === null || !trustedProxies.has(peer)) {
    return fail(403, "peer.untrusted");
  }

  // 4. Client IP.
  const raw = headerValue(head.rawHeaders, "cf-connecting-ip");
  if (raw === undefined) return fail(400, "client_ip.missing");
  const ip = parseIp(raw);
  if (ip === null) return fail(400, "client_ip.malformed");
  return { ok: true, clientKey: clientKey(ip) };
}

const OWN_PATH = {
  mcp: ["/mcp", "mcp"],
  ingest: ["/pub", "pub"],
  health: ["/healthz", "healthz"],
} as const;

/** Fixed route label, a function of the listener and the path before any `?`. */
export function routeLabel(
  listener: "mcp" | "ingest" | "health",
  url: string | undefined,
): string {
  if (url === undefined) return "other";
  const q = url.indexOf("?");
  const pathOnly = q === -1 ? url : url.slice(0, q);
  const [path, label] = OWN_PATH[listener];
  return pathOnly === path ? label : "other";
}
