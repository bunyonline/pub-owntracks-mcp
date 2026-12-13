import type http from "node:http";

export type BodyResult =
  | { kind: "ok"; bytes: Buffer }
  | { kind: "too_large" }
  | { kind: "aborted" }
  | { kind: "dropped" };

/**
 * Reads a request body of at most `maxBytes`, counting while it streams
 * (`Content-Length` is never trusted). Never rejects, settles once, and
 * removes every listener it added when it settles (plan §4.4).
 */
export function readBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<BodyResult> {
  const socket = req.socket;
  // Up front: events that fired before this call will not fire again.
  if (!req.complete && (req.destroyed || req.aborted || socket.destroyed)) {
    return Promise.resolve({ kind: "aborted" });
  }
  if (socket.destroyed || socket.writableEnded) {
    return Promise.resolve({ kind: "dropped" });
  }
  return new Promise<BodyResult>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const settle = (result: BodyResult): void => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onAbort);
      req.off("aborted", onAbort);
      req.off("close", onAbort);
      if (result.kind === "too_large") req.pause();
      resolve(result);
    };
    function onData(chunk: Buffer): void {
      total += chunk.length;
      if (total > maxBytes) {
        settle({ kind: "too_large" });
        return;
      }
      chunks.push(chunk);
    }
    function onEnd(): void {
      // Not `isClosing`: a later pipelined request may have marked the socket
      // closing already, and this one must still be answered in order.
      if (socket.destroyed || socket.writableEnded) {
        settle({ kind: "dropped" });
        return;
      }
      settle({ kind: "ok", bytes: Buffer.concat(chunks) });
    }
    function onAbort(): void {
      settle({ kind: "aborted" });
    }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onAbort);
    req.on("aborted", onAbort);
    req.on("close", onAbort);
  });
}
