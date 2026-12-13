export interface LimiterOptions {
  /** Milliseconds. */
  now: () => number;
  max?: number;
  windowMs?: number;
  maxBuckets?: number;
}

export type CheckResult =
  | { blocked: false }
  | { blocked: true; retryAfterS: number };

export interface Limiter {
  check(key: string): CheckResult;
  fail(key: string): void;
  size(): number;
}

/**
 * Sliding-window failed-auth limiter. A bucket keeps up to `max` failure
 * timestamps; the Map's insertion order is the LRU order.
 */
export function createLimiter(options: LimiterOptions): Limiter {
  const { now } = options;
  const max = options.max ?? 10;
  const windowMs = options.windowMs ?? 600_000;
  const maxBuckets = options.maxBuckets ?? 10_000;
  const buckets = new Map<string, number[]>();

  /** Drops timestamps that left the window. Deletes an emptied bucket. */
  function live(key: string, t: number): number[] | undefined {
    const bucket = buckets.get(key);
    if (bucket === undefined) return undefined;
    let drop = 0;
    while (drop < bucket.length && (bucket[drop] as number) + windowMs <= t) {
      drop++;
    }
    if (drop > 0) bucket.splice(0, drop);
    if (bucket.length === 0) {
      buckets.delete(key);
      return undefined;
    }
    return bucket;
  }

  function touch(key: string, bucket: number[]): void {
    buckets.delete(key);
    buckets.set(key, bucket);
  }

  return {
    check(key) {
      const t = now();
      const bucket = live(key, t);
      if (bucket === undefined) return { blocked: false };
      touch(key, bucket);
      if (bucket.length < max) return { blocked: false };
      const oldest = bucket[0] as number;
      const retryAfterS = Math.max(
        1,
        Math.ceil((oldest + windowMs - t) / 1000),
      );
      return { blocked: true, retryAfterS };
    },
    fail(key) {
      const t = now();
      const bucket = live(key, t) ?? [];
      // A full bucket is blocked: another failure must not extend the window.
      if (bucket.length < max) bucket.push(t);
      touch(key, bucket);
      if (buckets.size > maxBuckets) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
    },
    size() {
      return buckets.size;
    },
  };
}
