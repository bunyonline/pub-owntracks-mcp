import type http from "node:http";
import type net from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Config } from "../config.ts";
import { readBody } from "../http/body.ts";
import { sendEmpty } from "../http/busy.ts";
import type { GuardDeps } from "../http/guard.ts";
import { guarded } from "../http/guard.ts";
import { isJsonContentType, parseBody, withinLimits } from "../http/json.ts";
import { routeLabel, runPipeline } from "../http/pipeline.ts";
import type { Limiter } from "../limiter.ts";
import type { Level, McpExtra } from "../log.ts";
import type { Store } from "../store.ts";
import { type AccessResult, verifyAccess } from "./auth.ts";
import { checkEnvelope, requestedVersion } from "./envelope.ts";
import type { KeyStore } from "./jwks.ts";
import { METHOD_NAMES, PROTOCOL_VERSIONS } from "./tables.ts";
import { buildToolResult, TOOL_DESCRIPTION, TOOL_NAME } from "./tool.ts";

const MAX_BODY_BYTES = 65_536;
const MAX_DEPTH = 16;
const MAX_KEYS = 1_024;
const MAX_RESPONSE_BYTES = 256 * 1024;

type Mode = "request" | "continue" | "expectation";

/** What the handler needs from a transport (the SDK's has all of it). */
export interface McpTransportLike {
  handleRequest(
    request: Request,
    options: { parsedBody: unknown },
  ): Promise<Response>;
  close(): Promise<void> | void;
}

/** Test-only hooks; `main.ts` never passes them. */
export interface McpTestHooks {
  transportFactory?: () => McpTransportLike;
  beforeConnect?: () => Promise<void>;
  beforeTool?: () => Promise<void>;
}

export interface McpDeps extends GuardDeps {
  mcp: {
    store: Store;
    keyStore: KeyStore;
    failLimiter: Limiter;
    keyStateLimiter: Limiter;
    issuer: string;
    audience: string;
    /** Already lowercased. */
    ownerEmail: string;
  };
  mcpTest?: McpTestHooks;
}

export interface McpHandlers {
  request: http.RequestListener;
  continue: http.RequestListener;
  expectation: http.RequestListener;
}

/** Every value of a header, from `rawHeaders` (names compared lowercased). */
function headerValues(rawHeaders: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] as string).toLowerCase() === name) {
      out.push(rawHeaders[i + 1] as string);
    }
  }
  return out;
}

function jsonRpcError(
  id: string | number,
  code: number,
  message: string,
): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function isJsonResponse(response: Response): boolean {
  return (
    response.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json") === true
  );
}

/** Discards a body the app will not use; `cancel()` can reject. */
async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // nothing to do: the body is dropped either way
  }
}

/** Reads at most `max` bytes; null when it is over, missing or unreadable. */
async function readCapped(
  response: Response,
  max: number,
): Promise<Buffer | null> {
  const body = response.body;
  if (body === null) return null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch {
    try {
      await reader?.cancel();
    } catch {
      // ignored
    }
    return null;
  }
}

/**
 * The auth phase (steps 4 and 5) of the latest request on a socket. A request
 * pipelined behind it waits for it, so the failure limiter has seen the
 * earlier failures before the next request is checked. The promises only
 * resolve, and a `WeakMap` does not keep a socket alive.
 */
const authTurns = new WeakMap<net.Socket, Promise<void>>();

/**
 * Sockets on which the auth phase wrote a closing refusal (429, 401 or 503).
 * A request pipelined behind it must not be authenticated or counted for an
 * answer that is never sent. Set before the turn ends, so a waiter sees it.
 * Not the closing mark of `busy.ts`: a later request's `Origin` 403 sets that.
 */
const refused = new WeakSet<net.Socket>();

/** Design §5.1 steps 3 to 11 (plan §4.4); steps 1 and 2 are the pipeline. */
export function createMcpHandlers(config: Config, deps: McpDeps): McpHandlers {
  const { store, keyStore, failLimiter, keyStateLimiter } = deps.mcp;

  function make(mode: Mode): http.RequestListener {
    return guarded(
      "mcp",
      deps,
      async (req, res, start, _peer, setRoute): Promise<void> => {
        const route = routeLabel("mcp", req.url);
        setRoute(route);

        const log = (
          status: number,
          code: string,
          tag: string,
          options: {
            sampled?: boolean;
            level?: Level;
            extra?: McpExtra;
          } = {},
        ): void => {
          deps.logger.request({
            listener: "mcp",
            route,
            status,
            code,
            durationMs: deps.now() - start,
            tag,
            sampled: options.sampled ?? false,
            ...(options.level === undefined ? {} : { level: options.level }),
            ...(options.extra === undefined ? {} : { extra: options.extra }),
          });
        };

        // Steps 1 and 2.
        const result = runPipeline(
          {
            rawHeaders: req.rawHeaders,
            remoteAddress: req.socket.remoteAddress,
          },
          config.mcpHostname,
          config.trustedProxies,
        );
        if (!result.ok) {
          log(result.status, result.code, deps.logger.tag(result.peerKey), {
            sampled: true,
          });
          sendEmpty(req, res, result.status, true);
          return;
        }
        const key = result.clientKey;
        const tag = deps.logger.tag(key);
        const socket = req.socket;

        // Step 3: any Origin is refused, before the limiter, uncounted.
        if (headerValues(req.rawHeaders, "origin").length > 0) {
          log(403, "mcp.origin", tag, { sampled: true });
          sendEmpty(req, res, 403, true);
          return;
        }

        // Steps 4 and 5 run one request at a time per socket.
        const previousTurn = authTurns.get(socket);
        let endTurn: () => void = () => {};
        const turn = new Promise<void>((resolve) => {
          endTurn = resolve;
        });
        authTurns.set(socket, turn);
        let verdict: AccessResult;
        try {
          if (previousTurn !== undefined) {
            await previousTurn;
            if (
              refused.has(socket) ||
              socket.destroyed ||
              socket.writableEnded
            ) {
              // Sampled: a pipelined flood behind a closing answer would
              // otherwise write one line per request.
              log(0, "mcp.aborted", tag, { level: "warn", sampled: true });
              if (socket.destroyed || socket.writableFinished) socket.destroy();
              return;
            }
          }

          // Step 4: both buckets.
          const failCheck = failLimiter.check(key);
          const stateCheck = keyStateLimiter.check(key);
          if (failCheck.blocked || stateCheck.blocked) {
            const retryAfter = Math.max(
              failCheck.blocked ? failCheck.retryAfterS : 0,
              stateCheck.blocked ? stateCheck.retryAfterS : 0,
            );
            refused.add(socket);
            log(429, "mcp.rate_limited", tag, { sampled: true });
            sendEmpty(req, res, 429, true, {
              "Retry-After": String(retryAfter),
            });
            return;
          }

          // Step 5: the Access JWT.
          verdict = await verifyAccess(req.rawHeaders, {
            keyStore,
            issuer: deps.mcp.issuer,
            audience: deps.mcp.audience,
            ownerEmail: deps.mcp.ownerEmail,
            now: deps.now,
          });
          if (!verdict.ok) {
            refused.add(socket);
            if (verdict.kind === "token") failLimiter.fail(key);
            else if (verdict.bucket) keyStateLimiter.fail(key);
          }
        } finally {
          endTurn();
          if (authTurns.get(socket) === turn) authTurns.delete(socket);
        }
        // The closing mark is not checked here: a request pipelined behind
        // this one can mark the socket closing while this one awaits auth.
        if (res.destroyed || socket.destroyed || socket.writableEnded) {
          // The client left while a token or key-state fault was decided.
          log(0, "mcp.aborted", tag, { level: "warn", sampled: !verdict.ok });
          if (socket.destroyed || socket.writableFinished) socket.destroy();
          return;
        }
        if (!verdict.ok) {
          if (verdict.kind === "token") {
            log(401, "mcp.auth_failed", tag, { sampled: true });
            sendEmpty(req, res, 401, true, { "WWW-Authenticate": "Bearer" });
          } else {
            log(503, "mcp.key_state", tag, { sampled: true });
            sendEmpty(req, res, 503, true);
          }
          return;
        }

        if (mode === "expectation") {
          log(417, "mcp.expectation", tag);
          sendEmpty(req, res, 417, true);
          return;
        }

        // Step 6.
        const url = req.url ?? "";
        const q = url.indexOf("?");
        const pathOnly = q === -1 ? url : url.slice(0, q);
        if (pathOnly !== "/mcp") {
          log(404, "mcp.not_found", tag);
          sendEmpty(req, res, 404, true);
          return;
        }
        if (req.method !== "POST") {
          log(405, "mcp.http_method", tag);
          sendEmpty(req, res, 405, true, { Allow: "POST" });
          return;
        }

        // Step 7.
        const contentType = headerValues(req.rawHeaders, "content-type")[0];
        if (
          headerValues(req.rawHeaders, "content-encoding").length > 0 ||
          !isJsonContentType(contentType)
        ) {
          log(415, "mcp.media_type", tag);
          sendEmpty(req, res, 415, true);
          return;
        }

        // Step 7a.
        const versions = headerValues(req.rawHeaders, "mcp-protocol-version");
        const versionHeader = versions[0];
        if (
          versions.length > 1 ||
          (versionHeader !== undefined &&
            !PROTOCOL_VERSIONS.includes(versionHeader))
        ) {
          log(400, "mcp.protocol_version", tag);
          sendEmpty(req, res, 400, true);
          return;
        }
        const headerVersion = versionHeader ?? "absent";

        if (mode === "continue") res.writeContinue();

        // Step 8.
        const body = await readBody(req, MAX_BODY_BYTES);
        if (body.kind === "too_large") {
          log(413, "mcp.too_large", tag);
          sendEmpty(req, res, 413, true);
          return;
        }
        if (body.kind === "aborted" || body.kind === "dropped") {
          log(0, "mcp.aborted", tag, { level: "warn" });
          if (
            body.kind === "aborted" ||
            socket.destroyed ||
            socket.writableFinished
          ) {
            socket.destroy();
          }
          return;
        }

        // Steps 9 and 10.
        const reject = (code: string): void => {
          log(400, code, tag);
          sendEmpty(req, res, 400, false);
        };
        const parsed = parseBody(body.bytes);
        if (parsed === null) {
          reject("mcp.bad_json");
          return;
        }
        if (!withinLimits(parsed, MAX_DEPTH, MAX_KEYS)) {
          reject("mcp.limits");
          return;
        }

        // Step 10a.
        const envelope = checkEnvelope(parsed);
        if (!envelope.ok && envelope.code === "envelope") {
          log(400, "mcp.envelope", tag, {
            extra: { kind: "other", header_version: headerVersion },
          });
          sendEmpty(req, res, 400, false);
          return;
        }
        const methodFields = (
          method: string,
          kind: "request" | "notification",
          stripped?: number,
        ): McpExtra => ({
          mcp_method: METHOD_NAMES.has(method) ? method : "other",
          kind,
          header_version: headerVersion,
          ...(method === "initialize"
            ? { requested_version: requestedVersion(parsed) }
            : {}),
          ...(stripped === undefined ? {} : { stripped }),
        });
        if (!envelope.ok) {
          const code = envelope.code === "method" ? "mcp.method" : "mcp.params";
          const extra = methodFields(
            envelope.method,
            envelope.isRequest ? "request" : "notification",
          );
          if (envelope.isRequest && envelope.id !== undefined) {
            const text =
              envelope.code === "method"
                ? jsonRpcError(envelope.id, -32601, "Method not found")
                : jsonRpcError(envelope.id, -32602, "Invalid params");
            log(200, code, tag, { extra });
            res.writeHead(200, {
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(text)),
            });
            res.end(text);
          } else {
            log(202, code, tag, { extra });
            sendEmpty(req, res, 202, false);
          }
          return;
        }

        // Step 11: the SDK, with the app writing every byte.
        const isRequest = Object.hasOwn(envelope.message, "id");
        const okFields = methodFields(
          envelope.method,
          isRequest ? "request" : "notification",
          envelope.stripped,
        );
        const aborted = (): void => {
          log(0, "mcp.aborted", tag, { level: "warn", extra: okFields });
        };

        // Attached before the first await of this step.
        let gone = false as boolean;
        let signalGone: () => void = () => {};
        const goneSignal = new Promise<"gone">((resolve) => {
          signalGone = () => {
            gone = true;
            resolve("gone");
          };
        });
        const onClose = (): void => signalGone();
        res.on("close", onClose);
        if (res.destroyed) signalGone();
        const clientGone = (): boolean =>
          res.destroyed || socket.destroyed || socket.writableEnded;
        // Same rule as after the body read.
        const abortGone = (): void => {
          aborted();
          if (socket.destroyed || socket.writableFinished) socket.destroy();
        };

        // Assigned inside `work`; the casts keep the narrowing honest.
        let toolFailed = false as boolean;
        let server = undefined as McpServer | undefined;
        let transport = undefined as McpTransportLike | undefined;

        // Closing twice is harmless; every close is caught.
        const closePair = (): void => {
          const closing = [server, transport] as const;
          for (const target of closing) {
            if (target === undefined) continue;
            try {
              Promise.resolve(target.close()).catch(() => {});
            } catch {
              // closing must never throw out of the handler
            }
          }
        };

        const work = async (): Promise<Response> => {
          const hooks = deps.mcpTest;
          server = new McpServer({ name: "owntracks-mcp", version: "1.0.0" });
          server.registerTool(
            TOOL_NAME,
            {
              title: "Get current location",
              description: TOOL_DESCRIPTION,
              inputSchema: {},
            },
            async () => {
              try {
                await hooks?.beforeTool?.();
                return { ...buildToolResult(store.get(), deps.now()) };
              } catch {
                toolFailed = true;
                return {
                  isError: true,
                  content: [{ type: "text" as const, text: "Internal error." }],
                };
              }
            },
          );
          let real: WebStandardStreamableHTTPServerTransport | undefined;
          if (hooks?.transportFactory === undefined) {
            real = new WebStandardStreamableHTTPServerTransport({
              sessionIdGenerator: undefined,
              enableJsonResponse: true,
            });
            transport = real;
          } else {
            transport = hooks.transportFactory();
          }
          // The client left during an await: do not touch the pair again,
          // and close it, since a connect may have run after the `finally`.
          const abandoned = (): Response => {
            closePair();
            return new Response(null, { status: 500 });
          };
          await hooks?.beforeConnect?.();
          if (gone) return abandoned();
          if (real !== undefined) await server.connect(real);
          if (gone) return abandoned();

          const headers = new Headers();
          if (contentType !== undefined)
            headers.set("content-type", contentType);
          if (versionHeader !== undefined) {
            headers.set("mcp-protocol-version", versionHeader);
          }
          const accepts = headerValues(req.rawHeaders, "accept");
          if (accepts.length > 0) headers.set("accept", accepts.join(", "));
          const webRequest = new Request("http://localhost/mcp", {
            method: "POST",
            headers,
          });
          return transport.handleRequest(webRequest, {
            parsedBody: envelope.message,
          });
        };

        try {
          if (clientGone()) {
            abortGone();
            return;
          }
          const pending = work();
          // Promise.race already attaches a rejection handler; this line
          // keeps that guarantee explicit if the race is ever restructured.
          pending.catch(() => {});
          const outcome = await Promise.race([pending, goneSignal]);
          res.off("close", onClose);
          if (outcome === "gone") {
            aborted();
            return;
          }
          const response = outcome;

          let answer: { status: number; json: Buffer | null; ok: boolean };
          if (response.status === 200 && isJsonResponse(response)) {
            const bytes = await readCapped(response, MAX_RESPONSE_BYTES);
            answer =
              bytes === null
                ? { status: 500, json: null, ok: false }
                : { status: 200, json: bytes, ok: true };
          } else if (response.status === 202) {
            await discard(response);
            answer = { status: 202, json: null, ok: true };
          } else {
            await discard(response);
            answer = {
              status: response.status === 200 ? 500 : response.status,
              json: null,
              ok: false,
            };
          }

          if (clientGone()) {
            abortGone();
            return;
          }
          if (!answer.ok) {
            log(answer.status, "mcp.sdk_error", tag, { extra: okFields });
            sendEmpty(req, res, answer.status, true);
            return;
          }
          if (toolFailed) {
            log(answer.status, "mcp.tool_error", tag, {
              level: "error",
              extra: okFields,
            });
          } else {
            log(answer.status, "mcp.ok", tag, { extra: okFields });
          }
          if (answer.json === null) {
            sendEmpty(req, res, answer.status, false);
          } else {
            res.writeHead(200, {
              "Content-Type": "application/json",
              "Content-Length": String(answer.json.length),
            });
            res.end(answer.json);
          }
        } finally {
          res.off("close", onClose);
          closePair();
        }
      },
    );
  }

  return {
    request: make("request"),
    continue: make("continue"),
    expectation: make("expectation"),
  };
}
