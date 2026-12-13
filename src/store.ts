import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Point } from "./ingest/schema.ts";
import { parseStoredFile } from "./ingest/schema.ts";

/** The subset of `node:fs/promises` the store uses (injectable for tests). */
export interface StoreFileHandle {
  writeFile(data: string): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface StoreFs {
  open(path: string, flags: string, mode?: number): Promise<StoreFileHandle>;
  rename(from: string, to: string): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  readdir(path: string): Promise<string[]>;
  unlink(path: string): Promise<void>;
}

const realFs: StoreFs = {
  open: (p, flags, mode) => fsp.open(p, flags, mode),
  rename: (a, b) => fsp.rename(a, b),
  readFile: (p, enc) => fsp.readFile(p, enc),
  readdir: (p) => fsp.readdir(p),
  unlink: (p) => fsp.unlink(p),
};

export interface StoreOptions {
  stateDir: string;
  /** Milliseconds. */
  now: () => number;
  onLifecycle: (code: "store.write_failed") => void;
  writeIntervalMs?: number;
  fs?: StoreFs;
}

export interface Store {
  load(): Promise<void>;
  get(): Point | null;
  put(point: Point): void;
  flush(): Promise<void>;
  close(): void;
}

export type StoreErrorCode =
  | "state.invalid"
  | "state.future"
  | "store.write_failed";

/** An error that carries a fixed code and nothing else (invariant 4). */
function codeError(code: StoreErrorCode): Error & { code: StoreErrorCode } {
  return Object.assign(new Error(code), { code });
}

const FAILURE_LOG_INTERVAL_MS = 600_000;
const MAX_FUTURE_S = 300;
const TEMP_FILE = /^latest\.json\..+\.tmp$/;

export function createStore(options: StoreOptions): Store {
  const { stateDir, now, onLifecycle } = options;
  const writeIntervalMs = options.writeIntervalMs ?? 5000;
  const fs = options.fs ?? realFs;
  const file = path.join(stateDir, "latest.json");

  let current: Point | null = null;
  let pending = false;
  let running: Promise<boolean> | null = null;
  let lastStart: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushed = false;
  let closed = false;
  let lastEpisodeLog: number | null = null;

  function clearTimer(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  /** One write: temp file + fsync, rename, directory fsync. */
  async function writeOnce(point: Point): Promise<void> {
    const tmp = path.join(
      stateDir,
      `latest.json.${crypto.randomBytes(8).toString("hex")}.tmp`,
    );
    let renamed = false;
    try {
      const handle = await fs.open(tmp, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ version: 1, point }));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmp, file);
      renamed = true;
      const dir = await fs.open(stateDir, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch (error) {
      if (!renamed) {
        try {
          await fs.unlink(tmp);
        } catch {
          // best effort; ENOENT included
        }
      }
      throw error;
    }
  }

  function reportFailure(): void {
    if (flushed) return;
    const t = now();
    if (
      lastEpisodeLog !== null &&
      t - lastEpisodeLog < FAILURE_LOG_INTERVAL_MS
    ) {
      return;
    }
    lastEpisodeLog = t;
    try {
      onLifecycle("store.write_failed");
    } catch {
      // a failing callback must not break the store
    }
  }

  /** Starts a write of the current point. Resolves true on success. */
  function startWrite(): Promise<boolean> {
    clearTimer();
    lastStart = now();
    pending = false;
    const point = current as Point;
    const attempt: Promise<boolean> = writeOnce(point).then(
      () => {
        lastEpisodeLog = null;
        return true;
      },
      () => {
        pending = true;
        reportFailure();
        return false;
      },
    );
    const tracked: Promise<boolean> = attempt.then((ok) => {
      if (running === tracked) running = null;
      schedule();
      return ok;
    });
    running = tracked;
    return tracked;
  }

  /** Decides when the pending point is written. */
  function schedule(): void {
    // An armed timer already ends the current window; it writes the latest point.
    if (!pending || running !== null || flushed || closed || timer !== null) {
      return;
    }
    const t = now();
    // Clamped to one window: a backward clock step must not delay the write.
    const wait =
      lastStart === null
        ? 0
        : Math.min(
            writeIntervalMs,
            Math.max(0, lastStart + writeIntervalMs - t),
          );
    if (wait === 0) {
      void startWrite();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      // The window has passed in real time: write now, without re-reading the
      // wall clock (a backward step would otherwise re-arm the timer).
      if (pending && running === null && !flushed && !closed) void startWrite();
    }, wait);
    timer.unref();
  }

  return {
    async load() {
      let names: string[];
      try {
        names = await fs.readdir(stateDir);
      } catch {
        throw codeError("state.invalid");
      }
      for (const name of names) {
        if (!TEMP_FILE.test(name)) continue;
        try {
          await fs.unlink(path.join(stateDir, name));
        } catch {
          throw codeError("state.invalid");
        }
      }
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === "ENOENT") {
          current = null;
          return;
        }
        throw codeError("state.invalid");
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw codeError("state.invalid");
      }
      const point = parseStoredFile(value);
      if (point === null) throw codeError("state.invalid");
      if (point.tst > Math.floor(now() / 1000) + MAX_FUTURE_S) {
        throw codeError("state.future");
      }
      current = point;
    },
    get() {
      return current;
    },
    put(point) {
      current = point;
      pending = true;
      schedule();
    },
    async flush() {
      flushed = true;
      clearTimer();
      if (running !== null) await running;
      if (!pending) return;
      const ok = await startWrite();
      if (!ok) throw codeError("store.write_failed");
    },
    close() {
      closed = true;
      clearTimer();
    },
  };
}
