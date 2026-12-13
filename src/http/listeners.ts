import http from "node:http";
import type net from "node:net";
import type { Config } from "../config.ts";
import { createIngestHandlers } from "../ingest/handler.ts";
import type { Limiter } from "../limiter.ts";
import type { ListenerName } from "../log.ts";
import type { McpDeps } from "../mcp/handler.ts";
import { createMcpHandlers } from "../mcp/handler.ts";
import { normalizePeer } from "../net.ts";
import type { Store } from "../store.ts";
import { isBusy, markClosing, sendEmpty } from "./busy.ts";
import type { GuardDeps } from "./guard.ts";
import { guarded, safeTag } from "./guard.ts";
import { routeLabel } from "./pipeline.ts";

export interface Deps extends GuardDeps {
  ingest: { store: Store; limiter: Limiter };
  mcp: McpDeps["mcp"];
  /** Test-only; `main.ts` never passes it. */
  mcpTest?: McpDeps["mcpTest"];
}

/** Test-only lower bounds; `main.ts` never passes this. */
export interface Overrides {
  headersTimeout?: number;
  requestTimeout?: number;
  connectionsCheckingInterval?: number;
}

export interface Listeners {
  mcp: http.Server;
  ingest: http.Server;
  health: http.Server;
}

export const HEALTH_ADDRESS = "127.0.0.1";

type Kind = "request" | "continue" | "expectation";

function makeServer(
  overrides: Overrides | undefined,
  handlers: Partial<Record<Kind, http.RequestListener>>,
): http.Server {
  const server = http.createServer(
    {
      headersTimeout: overrides?.headersTimeout ?? 10_000,
      requestTimeout: overrides?.requestTimeout ?? 15_000,
      connectionsCheckingInterval:
        overrides?.connectionsCheckingInterval ?? 1_000,
      keepAliveTimeout: 120_000,
      maxHeaderSize: 16_384,
      requireHostHeader: false,
    },
    handlers.request,
  );
  server.maxConnections = 64;
  if (handlers.continue) server.on("checkContinue", handlers.continue);
  if (handlers.expectation) server.on("checkExpectation", handlers.expectation);
  return server;
}

function healthHandler(deps: Deps): http.RequestListener {
  return guarded("health", deps, (req, res, start, peer, setRoute) => {
    const route = routeLabel("health", req.url);
    setRoute(route);
    const q = req.url?.indexOf("?") ?? -1;
    const path = q === -1 ? req.url : req.url?.slice(0, q);
    if (req.method === "GET" && path === "/healthz") {
      sendEmpty(req, res, deps.mcp.keyStore.isStale() ? 503 : 200, false);
      return;
    }
    deps.logger.request({
      listener: "health",
      route,
      status: 404,
      code: "health.not_found",
      durationMs: deps.now() - start,
      tag: deps.logger.tag(peer ?? "unknown"),
      sampled: true,
    });
    sendEmpty(req, res, 404, false);
  });
}

function clientErrorHandler(name: ListenerName, deps: Deps) {
  return (err: Error, socket: net.Socket): void => {
    const start = deps.now();
    let peer: string | null = null;
    let status = 0;
    try {
      // A socket that carried a request is never written to again.
      if (isBusy(socket)) {
        socket.destroy();
        return;
      }
      peer = normalizePeer(socket.remoteAddress);
      const code = (err as NodeJS.ErrnoException).code;
      if (!socket.writable || code === "ECONNRESET") {
        socket.destroy();
        return;
      }
      let text: string;
      if (code === "HPE_HEADER_OVERFLOW") {
        status = 431;
        text = "Request Header Fields Too Large";
      } else if (code === "ERR_HTTP_REQUEST_TIMEOUT") {
        status = 408;
        text = "Request Timeout";
      } else {
        status = 400;
        text = "Bad Request";
      }
      markClosing(socket);
      socket.end(
        `HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      );
      socket.once("finish", () => socket.destroy());
      deps.logger.request({
        listener: name,
        route: "other",
        status,
        code: "http.client_error",
        durationMs: 0,
        tag: deps.logger.tag(peer ?? "unknown"),
        sampled: true,
      });
    } catch {
      try {
        socket.destroy();
      } catch {
        // nothing more can be done
      }
      try {
        deps.logger.request({
          listener: name,
          route: "other",
          status: 0,
          code: "internal.error",
          durationMs: deps.now() - start,
          tag: safeTag(deps.logger, peer),
          sampled: true,
          level: "error",
        });
      } catch {
        // logging must never throw out of the handler
      }
    }
  };
}

export function createListeners(
  config: Config,
  deps: Deps,
  overrides?: Overrides,
): Listeners {
  const build = (
    name: ListenerName,
    handlers: Partial<Record<Kind, http.RequestListener>>,
  ) => {
    const server = makeServer(overrides, handlers);
    server.on("clientError", clientErrorHandler(name, deps));
    return server;
  };
  const same = (handler: http.RequestListener) => ({
    request: handler,
    continue: handler,
    expectation: handler,
  });
  return {
    mcp: build("mcp", createMcpHandlers(config, deps)),
    ingest: build("ingest", createIngestHandlers(config, deps)),
    health: build("health", same(healthHandler(deps))),
  };
}

export class ListenError extends Error {
  listener: ListenerName;
  constructor(listener: ListenerName) {
    super("listen failed");
    this.name = "ListenError";
    this.listener = listener;
  }
}

/** Binds all three servers; rejects with the first listener that fails. */
export async function listenAll(
  listeners: Listeners,
  config: Config,
): Promise<void> {
  const bind = (
    name: ListenerName,
    server: http.Server,
    port: number,
    host: string,
  ) =>
    new Promise<void>((resolve, reject) => {
      const onError = () => reject(new ListenError(name));
      server.once("error", onError);
      server.listen({ port, host }, () => {
        server.off("error", onError);
        resolve();
      });
    });
  await Promise.all([
    bind("mcp", listeners.mcp, config.mcpPort, config.listenAddress),
    bind("ingest", listeners.ingest, config.ingestPort, config.listenAddress),
    bind("health", listeners.health, config.healthPort, HEALTH_ADDRESS),
  ]);
}
