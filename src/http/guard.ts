import type http from "node:http";
import type { ListenerName, Logger } from "../log.ts";
import { normalizePeer } from "../net.ts";
import { isAnswered, markBusy, sendEmpty } from "./busy.ts";

export interface GuardDeps {
  logger: Logger;
  now: () => number;
}

const FALLBACK_TAG = "00000000";

/** Tag of the peer, then of "unknown", then the fixed value; never throws. */
export function safeTag(logger: Logger, peer: string | null): string {
  try {
    return logger.tag(peer ?? "unknown");
  } catch {
    try {
      return logger.tag("unknown");
    } catch {
      return FALLBACK_TAG;
    }
  }
}

/**
 * Runs a request-style handler (sync or async) inside a try/catch. On a throw
 * or a rejection it answers 500 (or destroys the socket if headers went out),
 * then logs `internal.error` from its own inner try/catch. The server keeps
 * running, and no rejection ever escapes.
 *
 * Before anything else it marks the socket busy. A socket that was already
 * answered (destroyed, writable side ended, or marked closing) gets nothing:
 * no handler, no log, no write.
 */
export function guarded(
  name: ListenerName,
  deps: GuardDeps,
  body: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    start: number,
    peer: string | null,
    setRoute: (r: string) => void,
  ) => void | Promise<void>,
): http.RequestListener {
  return (req, res) => {
    const socket = req.socket;
    markBusy(socket);
    if (isAnswered(socket)) {
      // Never cut an earlier answer short.
      if (socket.destroyed || socket.writableFinished) socket.destroy();
      return;
    }
    const start = deps.now();
    let peer: string | null = null;
    let route = "other";
    const fail = (): void => {
      let status = 0;
      try {
        if (!res.headersSent) {
          sendEmpty(req, res, 500, true);
          status = 500;
        } else {
          socket.destroy();
        }
      } catch {
        try {
          socket.destroy();
        } catch {
          // nothing more can be done
        }
      }
      try {
        deps.logger.request({
          listener: name,
          route,
          status,
          code: "internal.error",
          durationMs: deps.now() - start,
          tag: safeTag(deps.logger, peer),
          sampled: true,
          level: "error",
        });
      } catch {
        // logging must never throw out of the handler
      }
    };
    try {
      peer = normalizePeer(socket.remoteAddress);
      const result = body(req, res, start, peer, (r) => {
        route = r;
      });
      if (result !== undefined) result.then(undefined, fail);
    } catch {
      fail();
    }
  };
}
