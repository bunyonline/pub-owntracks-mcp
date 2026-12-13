import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { inspect } from "node:util";
import type { Point } from "../src/ingest/schema.ts";
import type { StoreFs } from "../src/store.ts";
import { createStore } from "../src/store.ts";

const T0 = 1_800_000_000_000; // ms
const SECONDS0 = T0 / 1000;
const DIR = "/fake/state";

function pt(n: number, over: Partial<Point> = {}): Point {
  return {
    lat: 50 + n / 1000,
    lon: 8,
    tst: SECONDS0 - 1000 + n,
    received_at: SECONDS0,
    ...over,
  };
}

// ---- in-memory fs with failure hooks -----------------------------------------

class FakeFs implements StoreFs {
  files = new Map<string, string>();
  fail = new Map<string, Error>(); // step -> error (persistent until deleted)
  gate: { step: string; promise: Promise<void> } | null = null;
  opened = 0;
  closed = 0;
  attempts = 0; // tmp opens
  renames = 0;
  starts: number[] = []; // clock at each tmp open
  clock: () => number;
  constructor(clock: () => number) {
    this.clock = clock;
  }

  private async step(name: string): Promise<void> {
    if (this.gate?.step === name) await this.gate.promise;
    const e = this.fail.get(name);
    if (e) throw e;
  }
  tmpFiles(): string[] {
    return [...this.files.keys()].filter((k) => k.endsWith(".tmp"));
  }
  async open(p: string, _flags: string, _mode?: number) {
    const isDir = p === DIR;
    if (!isDir) {
      this.attempts++;
      this.starts.push(this.clock());
    }
    await this.step(isDir ? "opendir" : "open");
    if (!isDir) this.files.set(p, "");
    this.opened++;
    return {
      writeFile: async (data: string) => {
        await this.step("write");
        this.files.set(p, data);
      },
      sync: async () => {
        await this.step(isDir ? "dirsync" : "fsync");
      },
      close: async () => {
        this.closed++;
      },
    };
  }
  async rename(from: string, to: string) {
    await this.step("rename");
    const v = this.files.get(from);
    if (v === undefined) {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    }
    this.files.delete(from);
    this.files.set(to, v);
    this.renames++;
  }
  async readFile(p: string, _enc: "utf8") {
    const v = this.files.get(p);
    if (v === undefined) {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    }
    return v;
  }
  async readdir(_d: string) {
    return [...this.files.keys()].map((k) => path.basename(k));
  }
  async unlink(p: string) {
    await this.step("unlink");
    if (!this.files.delete(p)) {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    }
  }
  latest(): unknown {
    const v = this.files.get(path.join(DIR, "latest.json"));
    return v === undefined ? undefined : JSON.parse(v);
  }
}

const settle = async () => {
  for (let i = 0; i < 15; i++) await new Promise((r) => setImmediate(r));
};

function fakeSetup(opts: { writeIntervalMs?: number } = {}) {
  let clock = T0;
  const fs = new FakeFs(() => clock);
  const lifecycle: string[] = [];
  const store = createStore({
    stateDir: DIR,
    now: () => clock,
    onLifecycle: (c) => lifecycle.push(c),
    fs,
    ...opts,
  });
  return {
    fs,
    store,
    lifecycle,
    async advance(ms: number) {
      clock += ms;
      mock.timers.tick(ms);
      await settle();
    },
    /** Steps the injected clock only, as a wall-clock jump would. */
    step(ms: number) {
      clock += ms;
    },
  };
}

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
});
afterEach(() => {
  mock.timers.reset();
});

describe("store: write rate", () => {
  it("the first put after idle writes at once", async () => {
    const s = fakeSetup();
    s.store.put(pt(1));
    await settle();
    assert.equal(s.fs.renames, 1);
    assert.deepEqual(s.fs.latest(), { version: 1, point: pt(1) });
    assert.deepEqual(s.store.get(), pt(1));
    s.store.close();
  });
  it("puts inside the window write once more at the trailing edge, the last point", async () => {
    const s = fakeSetup();
    s.store.put(pt(1));
    await settle();
    await s.advance(1000);
    s.store.put(pt(2));
    s.store.put(pt(3));
    assert.deepEqual(s.store.get(), pt(3), "memory updates at once");
    await s.advance(3999);
    assert.equal(s.fs.renames, 1, "not yet");
    await s.advance(1);
    assert.equal(s.fs.renames, 2);
    assert.deepEqual(s.fs.latest(), { version: 1, point: pt(3) });
    assert.equal(s.fs.starts.length, 2);
    assert.equal((s.fs.starts[1] as number) - (s.fs.starts[0] as number), 5000);
    await s.advance(60_000);
    assert.equal(s.fs.renames, 2, "no further write without a put");
    s.store.close();
  });
  it("a backward clock step delays the trailing write by at most one window", async () => {
    const s = fakeSetup();
    s.store.put(pt(1));
    await settle();
    assert.equal(s.fs.renames, 1);
    s.step(-3_600_000);
    s.store.put(pt(2));
    await s.advance(3000);
    s.store.put(pt(3));
    await s.advance(1999);
    assert.equal(s.fs.renames, 1, "not yet");
    await s.advance(1);
    assert.equal(s.fs.renames, 2, "a later put does not restart the window");
    assert.deepEqual(s.fs.latest(), { version: 1, point: pt(3) });
    s.store.close();
  });

  it("a put after the window with nothing pending writes at once", async () => {
    const s = fakeSetup();
    s.store.put(pt(1));
    await settle();
    await s.advance(5000);
    s.store.put(pt(2));
    await settle();
    assert.equal(s.fs.renames, 2);
    assert.deepEqual(s.fs.latest(), { version: 1, point: pt(2) });
    s.store.close();
  });
  it("writes start at least writeIntervalMs apart under a steady stream", async () => {
    const s = fakeSetup();
    for (let i = 0; i < 40; i++) {
      s.store.put(pt(i));
      await s.advance(1000);
    }
    for (let i = 1; i < s.fs.starts.length; i++) {
      assert.ok(
        (s.fs.starts[i] as number) - (s.fs.starts[i - 1] as number) >= 5000,
      );
    }
    assert.ok(s.fs.renames >= 7 && s.fs.renames <= 9, String(s.fs.renames));
    s.store.close();
  });
  it("honours a custom writeIntervalMs", async () => {
    const s = fakeSetup({ writeIntervalMs: 1000 });
    s.store.put(pt(1));
    await settle();
    s.store.put(pt(2));
    await s.advance(1000);
    assert.equal(s.fs.renames, 2);
    s.store.close();
  });
  it("a put during a running write is written after it, in the next window", async () => {
    const s = fakeSetup();
    let release: () => void = () => {};
    s.fs.gate = {
      step: "write",
      promise: new Promise<void>((r) => {
        release = r;
      }),
    };
    s.store.put(pt(1));
    await settle();
    assert.equal(s.fs.renames, 0);
    s.store.put(pt(2));
    s.fs.gate = null;
    release();
    await settle();
    assert.equal(s.fs.renames, 1);
    await s.advance(5000);
    assert.equal(s.fs.renames, 2);
    assert.deepEqual(s.fs.latest(), { version: 1, point: pt(2) });
    s.store.close();
  });
  it("close() cancels the pending timer and writes nothing", async () => {
    const s = fakeSetup();
    s.store.put(pt(1));
    await settle();
    s.store.put(pt(2));
    s.store.close();
    await s.advance(60_000);
    assert.equal(s.fs.renames, 1);
  });
});

describe("store: flush", () => {
  it("writes a pending point at once", async () => {
    const s = fakeSetup();
    s.store.put(pt(1));
    await settle();
    s.store.put(pt(2));
    await s.store.flush();
    assert.deepEqual(s.fs.latest(), { version: 1, point: pt(2) });
    assert.equal(s.fs.renames, 2);
    s.store.close();
  });
  it("with nothing pending resolves without writing", async () => {
    const s = fakeSetup();
    await s.store.flush();
    assert.equal(s.fs.attempts, 0);
    const t = fakeSetup();
    t.store.put(pt(1));
    await settle();
    await t.store.flush();
    assert.equal(t.fs.renames, 1);
    s.store.close();
    t.store.close();
  });
  it("waits for a running write", async () => {
    const s = fakeSetup();
    let release: () => void = () => {};
    s.fs.gate = {
      step: "write",
      promise: new Promise<void>((r) => {
        release = r;
      }),
    };
    s.store.put(pt(1));
    await settle();
    let done = false;
    const p = s.store.flush().then(() => {
      done = true;
    });
    await settle();
    assert.equal(done, false);
    release();
    await p;
    assert.equal(s.fs.renames, 1);
    assert.equal(s.fs.attempts, 1, "no extra write");
    s.store.close();
  });
  it("first running write fails, the extra attempt succeeds -> resolves, no onLifecycle", async () => {
    const s = fakeSetup();
    let release: () => void = () => {};
    let n = 0;
    const realOpen = s.fs.open.bind(s.fs);
    s.fs.open = async (p: string, f: string, m?: number) => {
      const h = await realOpen(p, f, m);
      const w = h.writeFile;
      h.writeFile = async (d: string) => {
        n++;
        if (n === 1) {
          await new Promise<void>((r) => {
            release = r;
          });
          throw new Error("MARKER-disk");
        }
        return w(d);
      };
      return h;
    };
    s.store.put(pt(1));
    await settle();
    const p = s.store.flush();
    await settle();
    assert.equal(s.fs.attempts, 1);
    release();
    await p;
    assert.equal(s.fs.attempts, 2, "exactly one more attempt");
    assert.deepEqual(s.fs.latest(), { version: 1, point: pt(1) });
    assert.deepEqual(s.lifecycle, []);
    assert.deepEqual(s.fs.tmpFiles(), []);
    s.store.close();
  });
  it("first running write fails and the extra attempt fails -> flush rejects, no onLifecycle, no values", async () => {
    const s = fakeSetup();
    let release: () => void = () => {};
    s.fs.gate = {
      step: "write",
      promise: new Promise<void>((r) => {
        release = r;
      }),
    };
    s.fs.fail.set("write", new Error("MARKER-disk"));
    s.store.put(pt(1, { lat: 51.123456 }));
    await settle();
    const outcome = s.store.flush().then(
      () => null,
      (e: unknown) => e,
    );
    await settle();
    release();
    const err = (await outcome) as Error & { code?: string };
    assert.ok(err instanceof Error);
    assert.equal(s.fs.attempts, 2, "exactly one more attempt");
    assert.equal(err.code, "store.write_failed");
    assert.equal(err.message, "store.write_failed");
    assert.equal(err.cause, undefined);
    const dump = `${err.stack}${inspect(err)}${JSON.stringify(err)}`;
    assert.equal(dump.includes("MARKER"), false);
    assert.equal(dump.includes("51.123456"), false);
    assert.deepEqual(s.lifecycle, []);
    assert.deepEqual(s.fs.tmpFiles(), []);
    await s.advance(600_000);
    assert.deepEqual(s.lifecycle, [], "never again after flush");
    s.store.close();
  });
  it("pending after an earlier failure: flush makes one attempt and rejects if it fails", async () => {
    const s = fakeSetup();
    s.fs.fail.set("rename", new Error("MARKER-x"));
    s.store.put(pt(1));
    await settle();
    assert.deepEqual(s.lifecycle, ["store.write_failed"]);
    const before = s.fs.attempts;
    await assert.rejects(
      s.store.flush(),
      (e: Error & { code?: string }) => e.code === "store.write_failed",
    );
    assert.equal(s.fs.attempts, before + 1);
    assert.deepEqual(s.lifecycle, ["store.write_failed"]);
    s.store.close();
  });
  it("pending after an earlier failure: flush resolves when the attempt succeeds", async () => {
    const s = fakeSetup();
    s.fs.fail.set("rename", new Error("x"));
    s.store.put(pt(1));
    await settle();
    s.fs.fail.clear();
    await s.store.flush();
    assert.deepEqual(s.fs.latest(), { version: 1, point: pt(1) });
    s.store.close();
  });
});

describe("store: write failures", () => {
  for (const step of [
    "open",
    "write",
    "fsync",
    "rename",
    "dirsync",
    "opendir",
  ]) {
    it(`a failure at ${step}: memory served, point pending, one lifecycle, no temp file, handles closed`, async () => {
      const s = fakeSetup();
      s.fs.fail.set(step, new Error("MARKER-fail"));
      s.store.put(pt(1));
      await settle();
      assert.deepEqual(s.store.get(), pt(1));
      assert.deepEqual(s.lifecycle, ["store.write_failed"]);
      assert.deepEqual(s.fs.tmpFiles(), []);
      assert.equal(s.fs.closed, s.fs.opened, "every handle closed");
      assert.equal(s.fs.attempts, 1);
      // retried at the next window, and written once the fault is gone
      s.fs.fail.clear();
      await s.advance(4999);
      assert.equal(s.fs.attempts, 1);
      await s.advance(1);
      assert.equal(s.fs.attempts, 2);
      assert.deepEqual(s.fs.latest(), { version: 1, point: pt(1) });
      assert.deepEqual(s.fs.tmpFiles(), []);
      assert.equal(s.fs.closed, s.fs.opened);
      s.store.close();
    });
  }
  it("a temp-file removal that fails is ignored (best effort)", async () => {
    const s = fakeSetup();
    s.fs.fail.set("rename", new Error("x"));
    s.fs.fail.set("unlink", new Error("y"));
    s.store.put(pt(1));
    await settle();
    assert.deepEqual(s.lifecycle, ["store.write_failed"]);
    s.store.close();
  });
  it("repeated failures leave no files behind and log at most once per 10 minutes", async () => {
    const s = fakeSetup();
    s.fs.fail.set("rename", new Error("x"));
    s.store.put(pt(1));
    await settle();
    assert.equal(s.lifecycle.length, 1);
    for (let t = 5; t < 600; t += 5) await s.advance(5000);
    assert.equal(s.lifecycle.length, 1, "still one at 595 s");
    assert.deepEqual(s.fs.tmpFiles(), []);
    await s.advance(5000); // 600 s after the first line
    assert.equal(s.lifecycle.length, 2);
    for (let t = 5; t < 600; t += 5) await s.advance(5000);
    assert.equal(s.lifecycle.length, 2);
    await s.advance(5000);
    assert.equal(s.lifecycle.length, 3);
    assert.deepEqual(s.fs.tmpFiles(), []);
    s.store.close();
  });
  it("a successful write ends the episode: the next failure logs again at once", async () => {
    const s = fakeSetup();
    s.fs.fail.set("rename", new Error("x"));
    s.store.put(pt(1));
    await settle();
    assert.equal(s.lifecycle.length, 1);
    s.fs.fail.clear();
    await s.advance(5000);
    assert.equal(s.fs.renames, 1);
    s.fs.fail.set("rename", new Error("x"));
    s.store.put(pt(2));
    await s.advance(5000);
    assert.equal(s.lifecycle.length, 2);
    s.store.close();
  });
  it("a throwing onLifecycle does not break the store", async () => {
    const clock = T0;
    const fs = new FakeFs(() => clock);
    fs.fail.set("rename", new Error("x"));
    const store = createStore({
      stateDir: DIR,
      now: () => clock,
      onLifecycle: () => {
        throw new Error("boom");
      },
      fs,
    });
    store.put(pt(1));
    await settle();
    assert.deepEqual(store.get(), pt(1));
    store.close();
  });
});

// ---- load ------------------------------------------------------------------------

describe("store: load (real file system)", () => {
  let dir = "";
  beforeEach(async () => {
    mock.timers.reset(); // real timers for the real fs
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "otm-store-"));
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const mk = () =>
    createStore({
      stateDir: dir,
      now: () => T0,
      onLifecycle: () => {},
    });
  const file = (point: unknown, version: unknown = 1) =>
    JSON.stringify({ version, point });
  const code = async (s: ReturnType<typeof mk>) => {
    try {
      await s.load();
    } catch (e) {
      const err = e as Error & { code?: string };
      assert.equal(err.message, err.code, "the message is the code only");
      assert.equal(err.cause, undefined);
      return err.code;
    }
    return "ok";
  };

  it("a missing file is an empty state", async () => {
    const s = mk();
    await s.load();
    assert.equal(s.get(), null);
  });
  it("writes 0600, leaves no temp file, and a new store loads it", async () => {
    const s = mk();
    await s.load();
    s.put(pt(1));
    await s.flush();
    s.close();
    const names = await fsp.readdir(dir);
    assert.deepEqual(names, ["latest.json"]);
    const st = await fsp.stat(path.join(dir, "latest.json"));
    assert.equal(st.mode & 0o777, 0o600);
    assert.deepEqual(
      JSON.parse(await fsp.readFile(path.join(dir, "latest.json"), "utf8")),
      { version: 1, point: pt(1) },
    );
    const s2 = mk();
    await s2.load();
    assert.deepEqual(s2.get(), pt(1));
  });
  it("a second write replaces the first, still no temp file", async () => {
    const s = mk();
    s.put(pt(1));
    await s.flush();
    s.put(pt(2));
    await s.flush();
    s.close();
    assert.deepEqual(await fsp.readdir(dir), ["latest.json"]);
    const s2 = mk();
    await s2.load();
    assert.deepEqual(s2.get(), pt(2));
  });
  it("accepts a full point", async () => {
    const full = pt(1, {
      acc: 1,
      alt: 2,
      vac: 3,
      vel: 4,
      cog: 5,
      batt: 6,
      bs: 3,
    });
    await fsp.writeFile(path.join(dir, "latest.json"), file(full));
    const s = mk();
    await s.load();
    assert.deepEqual(s.get(), full);
  });
  const invalid: Array<[string, string]> = [
    ["invalid JSON", "{"],
    ["empty file", ""],
    ["a top-level array", "[]"],
    [
      "an unknown top-level key",
      JSON.stringify({ version: 1, point: pt(1), x: 1 }),
    ],
    ["version 2", file(pt(1), 2)],
    ["an unknown key in point", file({ ...pt(1), x: 1 })],
    ["a string field in point", file({ ...pt(1), SSID: "MARKER-ssid" })],
    ["received_at 0", file({ ...pt(1), received_at: 0 })],
    ["received_at 4294967296", file({ ...pt(1), received_at: 4294967296 })],
    ["tst 0", file({ ...pt(1), tst: 0 })],
    ["lat out of range", file({ ...pt(1), lat: 91 })],
  ];
  for (const [name, content] of invalid) {
    it(`rejects with state.invalid: ${name}`, async () => {
      await fsp.writeFile(path.join(dir, "latest.json"), content);
      assert.equal(await code(mk()), "state.invalid");
    });
  }
  it("rejects with state.invalid when latest.json is unreadable (a directory)", async () => {
    await fsp.mkdir(path.join(dir, "latest.json"));
    assert.equal(await code(mk()), "state.invalid");
  });
  it("rejects with state.invalid when the state dir cannot be read", async () => {
    await fsp.rm(dir, { recursive: true });
    assert.equal(await code(mk()), "state.invalid");
  });
  it("errors carry no file content, path or value", async () => {
    await fsp.writeFile(
      path.join(dir, "latest.json"),
      file({
        ...pt(1),
        topic: "MARKER-topic",
        SSID: "MARKER-ssid",
        lat: "MARKER-lat",
      }),
    );
    let err: unknown;
    try {
      await mk().load();
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof Error);
    const dump = `${err.message}${err.stack}${inspect(err)}${JSON.stringify(err)}${Object.getOwnPropertyNames(err)}`;
    assert.equal(dump.includes("MARKER"), false);
    assert.equal(dump.includes(dir), false);
    assert.equal(dump.includes("latest.json"), false);
  });
  it("invalid JSON content never appears in the error", async () => {
    await fsp.writeFile(path.join(dir, "latest.json"), '{"MARKER-json": ');
    let err: unknown;
    try {
      await mk().load();
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof Error);
    assert.equal(
      `${err.message}${err.stack}${inspect(err)}`.includes("MARKER"),
      false,
    );
  });
  it("a tst 301 s in the future -> state.future; 300 s -> accepted", async () => {
    await fsp.writeFile(
      path.join(dir, "latest.json"),
      file(pt(1, { tst: SECONDS0 + 301 })),
    );
    assert.equal(await code(mk()), "state.future");
    await fsp.writeFile(
      path.join(dir, "latest.json"),
      file(pt(1, { tst: SECONDS0 + 300 })),
    );
    const s = mk();
    await s.load();
    assert.equal(s.get()?.tst, SECONDS0 + 300);
  });
  it("removes stale temp files and leaves other files alone", async () => {
    await fsp.writeFile(path.join(dir, "latest.json.abc123.tmp"), "junk");
    await fsp.writeFile(path.join(dir, "latest.json.zz.tmp"), "junk");
    await fsp.writeFile(path.join(dir, "other.tmp"), "keep");
    await fsp.writeFile(path.join(dir, "latest.json"), file(pt(1)));
    const s = mk();
    await s.load();
    assert.deepEqual((await fsp.readdir(dir)).sort(), [
      "latest.json",
      "other.tmp",
    ]);
    assert.deepEqual(s.get(), pt(1));
  });
});

describe("store: load (injected fs)", () => {
  it("a temp-file removal failure -> state.invalid with no values", async () => {
    const s = fakeSetup();
    s.fs.files.set(path.join(DIR, "latest.json.q.tmp"), "MARKER-content");
    s.fs.fail.set("unlink", new Error(`MARKER-unlink ${DIR}`));
    let err: unknown;
    try {
      await s.store.load();
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof Error);
    assert.equal((err as Error & { code?: string }).code, "state.invalid");
    assert.equal(err.message, "state.invalid");
    assert.equal(`${err.stack}${inspect(err)}`.includes("MARKER"), false);
    assert.equal(`${err.stack}${inspect(err)}`.includes(DIR), false);
    s.store.close();
  });
  it("removes a stale temp file", async () => {
    const s = fakeSetup();
    s.fs.files.set(path.join(DIR, "latest.json.q.tmp"), "x");
    await s.store.load();
    assert.deepEqual(s.fs.tmpFiles(), []);
    s.store.close();
  });
});
