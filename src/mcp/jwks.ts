import * as jose from "jose";

// JWKS key store (design §3.4, plan §4.2). The only outbound request the app
// makes (invariant 9): one GET to the configured URL. Nothing here logs, and
// no error carries text from the response, the keys or the network.

export type LifecycleCode =
  | "jwks.refresh_failed"
  | "jwks.stale"
  | "jwks.refreshed";

export type RefreshResult = "refreshed" | "cooldown" | "failed";

export interface KeyStoreOptions {
  url: string;
  fetch?: typeof globalThis.fetch;
  /** Milliseconds. */
  now: () => number;
  onLifecycle: (code: LifecycleCode) => void;
}

export interface KeyStore {
  /** One fetch; rejects with code `jwks.load_failed` if no usable key results. */
  load(): Promise<void>;
  keySet(): ReturnType<typeof jose.createLocalJWKSet>;
  has(kid: string): boolean;
  isStale(): boolean;
  refreshForKid(): Promise<RefreshResult>;
  start(): void;
  stop(): void;
}

const FETCH_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_KEYS = 16;
const MAX_KID_LENGTH = 128;
const COOLDOWN_MS = 60_000;
const HOURLY_MS = 3_600_000;
const STALE_AFTER_MS = 48 * 3_600_000;
const FAILURE_LOG_INTERVAL_MS = 10 * 60_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keeps a key only if it passes the plan §4.2 filter, with allowed members. */
function filterKey(value: unknown): jose.JWK | null {
  if (!isObject(value)) return null;
  const { kty, kid, use, alg, n, e } = value;
  if (kty !== "RSA") return null;
  if (typeof kid !== "string" || kid.length < 1) return null;
  if (kid.length > MAX_KID_LENGTH) return null;
  if (use !== undefined && use !== "sig") return null;
  if (alg !== undefined && alg !== "RS256") return null;
  if (typeof n !== "string" || typeof e !== "string") return null;
  const key: jose.JWK = { kty, kid, n, e };
  if (alg !== undefined) key.alg = alg;
  if (use !== undefined) key.use = use;
  return key;
}

/** Duplicated kids are dropped entirely, then at most 16 keys are kept. */
function selectKeys(raw: unknown[]): jose.JWK[] {
  const kept: jose.JWK[] = [];
  for (const value of raw) {
    const key = filterKey(value);
    if (key !== null) kept.push(key);
  }
  const counts = new Map<string, number>();
  for (const key of kept) {
    const kid = key.kid as string;
    counts.set(kid, (counts.get(kid) ?? 0) + 1);
  }
  return kept
    .filter((key) => counts.get(key.kid as string) === 1)
    .slice(0, MAX_KEYS);
}

class TimeoutSignal extends Error {}

/** Reads the body as a stream; null when it passes the cap. */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  onReader: (reader: ReadableStreamDefaultReader<Uint8Array>) => void,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  onReader(reader);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function createKeyStore(options: KeyStoreOptions): KeyStore {
  const { url, now } = options;
  const fetchFn = options.fetch ?? globalThis.fetch;

  let cachedKids = new Set<string>();
  let localSet = jose.createLocalJWKSet({ keys: [] });
  let lastSuccess: number | undefined;
  let inFlight: Promise<boolean> | null = null;
  let cooldownUntil = Number.NEGATIVE_INFINITY;
  let lastFailureLog: number | undefined;
  let failing = false;
  let staleLogged = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;

  function lifecycle(code: LifecycleCode): void {
    try {
      options.onLifecycle(code);
    } catch {
      // A broken sink must not break key handling.
    }
  }

  /** One fetch. Never rejects; returns the selected keys or null. */
  async function fetchKeys(): Promise<jose.JWK[] | null> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      if (new URL(url).protocol !== "https:") return null;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new TimeoutSignal());
        }, FETCH_TIMEOUT_MS);
      });
      const work = (async (): Promise<jose.JWK[] | null> => {
        const response = await fetchFn(url, {
          redirect: "error",
          signal: controller.signal,
          headers: { accept: "application/json" },
        });
        if (controller.signal.aborted) {
          // The timer won in the same tick: do not start reading.
          await response.body?.cancel().catch(() => {});
          return null;
        }
        if (response.status !== 200 || response.body === null) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        const bytes = await readCapped(response.body, (r) => {
          reader = r;
        });
        if (bytes === null) return null;
        const parsed: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
        if (!isObject(parsed) || !Array.isArray(parsed.keys)) return null;
        const keys = selectKeys(parsed.keys);
        return keys.length > 0 ? keys : null;
      })();
      // If the timeout wins, `work` may still reject later: keep it handled.
      work.catch(() => {});
      return await Promise.race([work, timeout]);
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (reader !== undefined) {
        // Releases a stalled body; harmless when it is already closed.
        reader.cancel().catch(() => {});
      }
    }
  }

  /** Single flight for every fetch. Never rejects. */
  function runFetch(quiet: boolean): Promise<boolean> {
    if (inFlight !== null) return inFlight;
    const promise = (async (): Promise<boolean> => {
      const keys = await fetchKeys();
      const t = now();
      if (keys === null) {
        if (!quiet) {
          failing = true;
          if (
            lastFailureLog === undefined ||
            t - lastFailureLog >= FAILURE_LOG_INTERVAL_MS
          ) {
            lastFailureLog = t;
            lifecycle("jwks.refresh_failed");
          }
        }
        return false;
      }
      const wasStale =
        lastSuccess !== undefined && t - lastSuccess > STALE_AFTER_MS;
      const recovering = failing || staleLogged || wasStale;
      cachedKids = new Set(keys.map((k) => k.kid as string));
      localSet = jose.createLocalJWKSet({ keys });
      lastSuccess = t;
      failing = false;
      staleLogged = false;
      lastFailureLog = undefined;
      if (recovering) lifecycle("jwks.refreshed");
      return true;
    })().finally(() => {
      inFlight = null;
    });
    inFlight = promise;
    return promise;
  }

  function checkStale(): boolean {
    if (lastSuccess === undefined) return true;
    const stale = now() - lastSuccess > STALE_AFTER_MS;
    if (stale && !staleLogged) {
      staleLogged = true;
      lifecycle("jwks.stale");
    }
    return stale;
  }

  function arm(): void {
    timer = setTimeout(() => {
      timer = null;
      if (!running) return;
      arm();
      try {
        checkStale();
      } catch {
        // never reaches the timer
      }
      runFetch(false).catch(() => {});
    }, HOURLY_MS);
    timer.unref();
  }

  return {
    async load() {
      const ok = await runFetch(true);
      if (!ok) {
        throw Object.assign(new Error("jwks.load_failed"), {
          code: "jwks.load_failed",
        });
      }
    },
    keySet() {
      return localSet;
    },
    has(kid) {
      return cachedKids.has(kid);
    },
    isStale() {
      return checkStale();
    },
    async refreshForKid() {
      try {
        const t = now();
        if (inFlight !== null) {
          if (t >= cooldownUntil) cooldownUntil = t + COOLDOWN_MS;
          return (await inFlight) ? "refreshed" : "failed";
        }
        if (t < cooldownUntil) return "cooldown";
        cooldownUntil = t + COOLDOWN_MS;
        return (await runFetch(false)) ? "refreshed" : "failed";
      } catch {
        return "failed";
      }
    },
    start() {
      if (running) return;
      running = true;
      arm();
    },
    stop() {
      running = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
