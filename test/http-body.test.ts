import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type http from "node:http";
import { describe, it } from "node:test";
import { readBody } from "../src/http/body.ts";
import { markClosing } from "../src/http/busy.ts";

interface FakeSocket {
  destroyed: boolean;
  writableEnded: boolean;
}

class FakeReq extends EventEmitter {
  complete = false;
  destroyed = false;
  aborted = false;
  paused = 0;
  socket: FakeSocket = { destroyed: false, writableEnded: false };
  pause(): this {
    this.paused++;
    return this;
  }
}

const EVENTS = ["data", "end", "error", "aborted", "close"];

function asReq(r: FakeReq): http.IncomingMessage {
  return r as unknown as http.IncomingMessage;
}

function listenerTotal(r: FakeReq): number {
  return EVENTS.reduce((n, e) => n + r.listenerCount(e), 0);
}

/** True when the promise settles within a tick or two, without any event. */
async function settledAtOnce<T>(p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const never = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("waited for events")), 200);
  });
  try {
    return await Promise.race([p, never]);
  } finally {
    clearTimeout(timer);
  }
}

describe("readBody: reading", () => {
  it("collects the chunks in order", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 100);
    r.emit("data", Buffer.from("ab"));
    r.emit("data", Buffer.from("cd"));
    r.complete = true;
    r.emit("end");
    const out = await p;
    assert.equal(out.kind, "ok");
    if (out.kind === "ok") assert.equal(out.bytes.toString(), "abcd");
  });
  it("an empty body is ok with zero bytes", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 100);
    r.complete = true;
    r.emit("end");
    const out = await p;
    assert.equal(out.kind, "ok");
    if (out.kind === "ok") assert.equal(out.bytes.length, 0);
  });
  it("exactly maxBytes is ok", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 4);
    r.emit("data", Buffer.from("abcd"));
    r.complete = true;
    r.emit("end");
    assert.equal((await p).kind, "ok");
  });
  it("maxBytes + 1 is too_large, pauses the request, and removes every listener", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 4);
    r.emit("data", Buffer.from("abc"));
    r.emit("data", Buffer.from("de"));
    assert.equal((await p).kind, "too_large");
    assert.equal(r.paused, 1);
    assert.equal(listenerTotal(r), 0);
  });
  it("a count over the limit across many small chunks is too_large", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    for (let i = 0; i < 11; i++) r.emit("data", Buffer.from("x"));
    assert.equal((await p).kind, "too_large");
  });
  it("removes every listener when it ends ok", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    assert.ok(listenerTotal(r) > 0);
    r.complete = true;
    r.emit("end");
    await p;
    assert.equal(listenerTotal(r), 0);
  });
});

describe("readBody: aborted reads", () => {
  for (const event of ["error", "aborted"]) {
    it(`a ${event} event settles aborted and removes the listeners`, async () => {
      const r = new FakeReq();
      const p = readBody(asReq(r), 10);
      r.emit("data", Buffer.from("ab"));
      r.emit(event, event === "error" ? new Error("x") : undefined);
      assert.equal((await p).kind, "aborted");
      assert.equal(listenerTotal(r), 0);
    });
  }
  it("close with the request incomplete settles aborted", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    r.emit("close");
    assert.equal((await p).kind, "aborted");
    assert.equal(listenerTotal(r), 0);
  });
  it("close with the request complete but before end settles aborted", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    r.complete = true;
    r.emit("close");
    assert.equal((await p).kind, "aborted");
    assert.equal(listenerTotal(r), 0);
  });
  it("settles once: events after the first outcome change nothing", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    r.emit("aborted");
    r.complete = true;
    r.emit("end");
    r.emit("data", Buffer.from("x"));
    assert.equal((await p).kind, "aborted");
  });
  it("never rejects, whatever the events", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    r.emit("error", new Error("MARKER-7f3a"));
    const out = await p;
    assert.equal(out.kind, "aborted");
    assert.ok(!JSON.stringify(out).includes("MARKER"));
  });
});

describe("readBody: up-front checks (no events needed)", () => {
  const aborted: Array<[string, (r: FakeReq) => void]> = [
    [
      "req.destroyed",
      (r) => {
        r.destroyed = true;
      },
    ],
    [
      "req.aborted",
      (r) => {
        r.aborted = true;
      },
    ],
    [
      "a destroyed socket",
      (r) => {
        r.socket.destroyed = true;
      },
    ],
  ];
  for (const [name, setup] of aborted) {
    it(`incomplete request with ${name} -> aborted at once`, async () => {
      const r = new FakeReq();
      setup(r);
      const out = await settledAtOnce(readBody(asReq(r), 10));
      assert.equal(out.kind, "aborted");
      assert.equal(listenerTotal(r), 0, "no listener was attached");
    });
  }
  it("complete request, destroyed socket -> dropped at once", async () => {
    const r = new FakeReq();
    r.complete = true;
    r.socket.destroyed = true;
    const out = await settledAtOnce(readBody(asReq(r), 10));
    assert.equal(out.kind, "dropped");
    assert.equal(listenerTotal(r), 0);
  });
  it("complete request, writable side ended -> dropped at once", async () => {
    const r = new FakeReq();
    r.complete = true;
    r.socket.writableEnded = true;
    const out = await settledAtOnce(readBody(asReq(r), 10));
    assert.equal(out.kind, "dropped");
  });
  it("incomplete request, writable side ended (socket alive) -> dropped at once", async () => {
    const r = new FakeReq();
    r.socket.writableEnded = true;
    const out = await settledAtOnce(readBody(asReq(r), 10));
    assert.equal(out.kind, "dropped");
  });
  it("a live incomplete request is not settled up front", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    assert.ok(listenerTotal(r) > 0);
    r.complete = true;
    r.emit("end");
    assert.equal((await p).kind, "ok");
  });
});

describe("readBody: after the read", () => {
  it("a destroyed socket at the end -> dropped", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    r.emit("data", Buffer.from("ab"));
    r.socket.destroyed = true;
    r.complete = true;
    r.emit("end");
    assert.equal((await p).kind, "dropped");
    assert.equal(listenerTotal(r), 0);
  });
  it("a writable side that ended -> dropped", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    r.socket.writableEnded = true;
    r.complete = true;
    r.emit("end");
    assert.equal((await p).kind, "dropped");
  });
  it("a socket marked closing is NOT dropped: this request is still answered", async () => {
    const r = new FakeReq();
    const p = readBody(asReq(r), 10);
    markClosing(r.socket as never);
    r.emit("data", Buffer.from("ab"));
    r.complete = true;
    r.emit("end");
    const out = await p;
    assert.equal(out.kind, "ok");
  });
});
