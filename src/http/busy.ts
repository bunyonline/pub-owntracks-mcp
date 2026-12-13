import type http from "node:http";
import type net from "node:net";

// Module-level marks; a mark is never removed (plan §4.4).
const busy = new WeakSet<net.Socket>();
const closing = new WeakSet<net.Socket>();

/** A request handler has started on this socket, or something was written on it. */
export function markBusy(socket: net.Socket): void {
  busy.add(socket);
}

export function isBusy(socket: net.Socket): boolean {
  return busy.has(socket);
}

/** An answer with `Connection: close` (or a `clientError` answer) is going out. */
export function markClosing(socket: net.Socket): void {
  closing.add(socket);
}

export function isClosing(socket: net.Socket): boolean {
  return closing.has(socket);
}

/** The socket is destroyed, its writable side ended, or it is marked closing. */
export function isAnswered(socket: net.Socket): boolean {
  return socket.destroyed || socket.writableEnded || isClosing(socket);
}

/**
 * Empty answer with `Content-Length: 0`. With `close` it adds
 * `Connection: close` and marks the socket closing before writing. The socket
 * is always `req.socket`: a response queued behind an unfinished one has
 * `res.socket === null`.
 */
export function sendEmpty(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  close: boolean,
  extraHeaders?: Record<string, string>,
): void {
  const headers: Record<string, string> = {
    ...extraHeaders,
    "Content-Length": "0",
  };
  if (close) {
    headers.Connection = "close";
    markClosing(req.socket);
  }
  res.writeHead(status, headers);
  res.end();
}

/** A 200 with the body `[]`; keep-alive is left to Node. */
export function sendJsonEmptyArray(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": "2",
  });
  res.end("[]");
}
