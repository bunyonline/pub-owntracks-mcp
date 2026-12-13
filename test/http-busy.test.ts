import assert from "node:assert/strict";
import http from "node:http";
import type net from "node:net";
import { describe, it } from "node:test";
import {
  isAnswered,
  isBusy,
  isClosing,
  markBusy,
  markClosing,
  sendEmpty,
  sendJsonEmptyArray,
} from "../src/http/busy.ts";
import { connect, parseResponses } from "./helpers.ts";

function fakeSocket(
  state: { destroyed?: boolean; writableEnded?: boolean } = {},
): net.Socket {
  return {
    destroyed: false,
    writableEnded: false,
    ...state,
  } as unknown as net.Socket;
}

describe("busy and closing marks", () => {
  it("a fresh socket is neither busy nor closing", () => {
    const s = fakeSocket();
    assert.equal(isBusy(s), false);
    assert.equal(isClosing(s), false);
  });
  it("markBusy marks only that socket, and never marks closing", () => {
    const a = fakeSocket();
    const b = fakeSocket();
    markBusy(a);
    assert.equal(isBusy(a), true);
    assert.equal(isBusy(b), false);
    assert.equal(isClosing(a), false);
  });
  it("markClosing marks only that socket, and never marks busy", () => {
    const a = fakeSocket();
    const b = fakeSocket();
    markClosing(a);
    assert.equal(isClosing(a), true);
    assert.equal(isClosing(b), false);
    assert.equal(isBusy(a), false);
  });
  it("marks are never removed", () => {
    const a = fakeSocket();
    markBusy(a);
    markClosing(a);
    markBusy(a);
    assert.equal(isBusy(a), true);
    assert.equal(isClosing(a), true);
  });
});

describe("isAnswered", () => {
  it("is false for a live, unmarked socket", () => {
    assert.equal(isAnswered(fakeSocket()), false);
  });
  it("is true for a destroyed socket", () => {
    assert.equal(isAnswered(fakeSocket({ destroyed: true })), true);
  });
  it("is true when the writable side has ended", () => {
    assert.equal(isAnswered(fakeSocket({ writableEnded: true })), true);
  });
  it("is true for a socket marked closing", () => {
    const s = fakeSocket();
    markClosing(s);
    assert.equal(isAnswered(s), true);
  });
  it("a busy mark alone does not make a socket answered", () => {
    const s = fakeSocket();
    markBusy(s);
    assert.equal(isAnswered(s), false);
  });
});

describe("response helpers", () => {
  async function serve(
    handler: http.RequestListener,
  ): Promise<{ port: number; close(): Promise<void> }> {
    const server = http.createServer({ requireHostHeader: false }, handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return {
      port: (server.address() as net.AddressInfo).port,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    };
  }

  it("sendEmpty without close: Content-Length 0, no Connection: close, no closing mark", async () => {
    let closingAfter: boolean | null = null;
    const s = await serve((req, res) => {
      sendEmpty(req, res, 404, false);
      closingAfter = isClosing(req.socket);
    });
    try {
      const c = await connect(s.port);
      c.send("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
      assert.ok(await c.waitFor((t) => t.includes("\r\n\r\n")));
      const [r] = parseResponses(c.text());
      assert.equal(r?.status, 404);
      assert.equal(r?.headers["content-length"], "0");
      assert.notEqual(r?.headers.connection, "close");
      assert.equal(r?.body, "");
      assert.equal(closingAfter, false);
      c.destroy();
    } finally {
      await s.close();
    }
  });

  it("sendEmpty with close marks the socket closing before writing and sends the extra headers", async () => {
    let closingBefore: boolean | null = null;
    const s = await serve((req, res) => {
      const orig = res.writeHead.bind(res);
      res.writeHead = ((...args: unknown[]) => {
        closingBefore = isClosing(req.socket);
        return (orig as (...a: unknown[]) => http.ServerResponse)(...args);
      }) as typeof res.writeHead;
      sendEmpty(req, res, 405, true, { Allow: "POST" });
    });
    try {
      const c = await connect(s.port);
      c.send("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
      assert.ok(await c.closed(), "server closes the connection");
      const [r] = parseResponses(c.text());
      assert.equal(r?.status, 405);
      assert.equal(r?.headers.allow, "POST");
      assert.equal(r?.headers["content-length"], "0");
      assert.equal(r?.headers.connection, "close");
      assert.equal(closingBefore, true);
    } finally {
      await s.close();
    }
  });

  it("sendEmpty on a response queued behind an unfinished one still marks req.socket", async () => {
    const seen: Array<{ socketNull: boolean; closing: boolean }> = [];
    const held: http.ServerResponse[] = [];
    const s = await serve((req, res) => {
      if (held.length === 0) {
        held.push(res);
        return;
      }
      const socketNull = res.socket === null;
      sendEmpty(req, res, 418, true, { "Retry-After": "7" });
      seen.push({ socketNull, closing: isClosing(req.socket) });
      // The first answer is finished only now.
      const first = held[0] as http.ServerResponse;
      first.writeHead(200, { "Content-Length": "0" });
      first.end();
    });
    try {
      const c = await connect(s.port);
      c.send(
        "GET /a HTTP/1.1\r\nHost: x\r\n\r\nGET /b HTTP/1.1\r\nHost: x\r\n\r\n",
      );
      assert.ok(await c.closed(), "closed after the Connection: close answer");
      const all = parseResponses(c.text());
      assert.equal(all.length, 2);
      assert.equal(all[0]?.status, 200);
      assert.equal(all[1]?.status, 418);
      assert.equal(all[1]?.headers["retry-after"], "7");
      assert.equal(all[1]?.headers.connection, "close");
      assert.deepEqual(seen, [{ socketNull: true, closing: true }]);
    } finally {
      await s.close();
    }
  });

  it("sendJsonEmptyArray: 200, application/json, Content-Length 2, body [], no Connection: close", async () => {
    const s = await serve((req, res) => {
      sendJsonEmptyArray(req, res);
    });
    try {
      const c = await connect(s.port);
      c.send("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
      assert.ok(await c.waitFor((t) => t.endsWith("[]")));
      const [r] = parseResponses(c.text());
      assert.equal(r?.status, 200);
      assert.equal(r?.headers["content-type"], "application/json");
      assert.equal(r?.headers["content-length"], "2");
      assert.equal(r?.body, "[]");
      assert.notEqual(r?.headers.connection, "close");
      c.destroy();
    } finally {
      await s.close();
    }
  });
});
