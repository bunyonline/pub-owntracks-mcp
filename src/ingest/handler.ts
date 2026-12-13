import type http from "node:http";
import type { Config } from "../config.ts";
import { readBody } from "../http/body.ts";
import { sendEmpty, sendJsonEmptyArray } from "../http/busy.ts";
import type { GuardDeps } from "../http/guard.ts";
import { guarded } from "../http/guard.ts";
import { isJsonContentType, parseBody, withinLimits } from "../http/json.ts";
import { routeLabel, runPipeline } from "../http/pipeline.ts";
import type { Limiter } from "../limiter.ts";
import type { Level, RequestExtra } from "../log.ts";
import type { Store } from "../store.ts";
import { parseBasic, verifyBasic } from "./auth.ts";
import { identityMatches } from "./identity.ts";
import { parseLocation } from "./schema.ts";

const MAX_BODY_BYTES = 16_384;
const MAX_DEPTH = 8;
const MAX_KEYS = 512;
const MAX_FUTURE_S = 300;

type Mode = "request" | "continue" | "expectation";

export interface IngestDeps extends GuardDeps {
  ingest: { store: Store; limiter: Limiter };
}

export interface IngestHandlers {
  request: http.RequestListener;
  continue: http.RequestListener;
  expectation: http.RequestListener;
}

/** Design §4.3 steps 3 to 16 (plan §4.4); steps 1 and 2 are the pipeline. */
export function createIngestHandlers(
  config: Config,
  deps: IngestDeps,
): IngestHandlers {
  const { store, limiter } = deps.ingest;
  const expected = {
    userDigest: config.ingestUserDigest,
    passDigest: config.ingestPassDigest,
  };

  function make(mode: Mode): http.RequestListener {
    return guarded(
      "ingest",
      deps,
      async (req, res, start, _peer, setRoute): Promise<void> => {
        const route = routeLabel("ingest", req.url);
        setRoute(route);

        const log = (
          status: number,
          code: string,
          tag: string,
          options: {
            sampled?: boolean;
            level?: Level;
            extra?: RequestExtra;
          } = {},
        ): void => {
          deps.logger.request({
            listener: "ingest",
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
          config.ingestHostname,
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

        // Step 3.
        const check = limiter.check(key);
        if (check.blocked) {
          log(429, "ingest.rate_limited", tag, { sampled: true });
          sendEmpty(req, res, 429, true, {
            "Retry-After": String(check.retryAfterS),
          });
          return;
        }

        // Step 4.
        const cred = parseBasic(req.rawHeaders);
        if (cred === null || !verifyBasic(cred, expected)) {
          limiter.fail(key);
          log(401, "ingest.auth_failed", tag, { sampled: true });
          sendEmpty(req, res, 401, true, {
            "WWW-Authenticate": 'Basic realm="ingest"',
          });
          return;
        }

        if (mode === "expectation") {
          log(417, "ingest.expectation", tag);
          sendEmpty(req, res, 417, true);
          return;
        }

        // Step 5.
        const url = req.url ?? "";
        const q = url.indexOf("?");
        const pathOnly = q === -1 ? url : url.slice(0, q);
        if (pathOnly !== "/pub") {
          log(404, "ingest.not_found", tag);
          sendEmpty(req, res, 404, true);
          return;
        }
        if (req.method !== "POST") {
          log(405, "ingest.method", tag);
          sendEmpty(req, res, 405, true, { Allow: "POST" });
          return;
        }

        // Step 6.
        const contentType = req.headers["content-type"];
        if (
          req.headers["content-encoding"] !== undefined ||
          (contentType !== undefined && !isJsonContentType(contentType))
        ) {
          log(415, "ingest.media_type", tag);
          sendEmpty(req, res, 415, true);
          return;
        }

        if (mode === "continue") res.writeContinue();

        // Step 7.
        const body = await readBody(req, MAX_BODY_BYTES);
        if (body.kind === "too_large") {
          log(413, "ingest.too_large", tag);
          sendEmpty(req, res, 413, true);
          return;
        }
        if (body.kind === "aborted" || body.kind === "dropped") {
          log(0, "ingest.aborted", tag, { level: "warn" });
          const socket = req.socket;
          if (
            body.kind === "aborted" ||
            socket.destroyed ||
            socket.writableFinished
          ) {
            socket.destroy();
          }
          return;
        }

        const nowS = Math.floor(deps.now() / 1000);
        const answer = (code: string, extra?: RequestExtra): void => {
          log(200, code, tag, extra === undefined ? {} : { extra });
          sendJsonEmptyArray(req, res);
        };
        const reject = (status: number, code: string): void => {
          log(status, code, tag);
          sendEmpty(req, res, status, false);
        };

        // Steps 8 and 9.
        if (body.bytes.length === 0) {
          answer("ingest.empty");
          return;
        }
        if (!isJsonContentType(contentType)) {
          reject(415, "ingest.media_type");
          return;
        }

        // Steps 10 and 11.
        const payload = parseBody(body.bytes);
        if (payload === null) {
          reject(400, "ingest.bad_json");
          return;
        }
        if (!withinLimits(payload, MAX_DEPTH, MAX_KEYS)) {
          reject(400, "ingest.limits");
          return;
        }

        // Step 12.
        const type = Object.hasOwn(payload, "_type")
          ? payload._type
          : undefined;
        if (typeof type !== "string") {
          reject(400, "ingest.envelope");
          return;
        }
        if (type !== "location") {
          answer("ingest.ignored_type");
          return;
        }

        // Step 13.
        if (
          !identityMatches(
            payload,
            req.rawHeaders,
            cred.user,
            config.deviceName,
          )
        ) {
          answer("ingest.identity_mismatch");
          return;
        }

        // Step 14.
        const parsed = parseLocation(payload, nowS);
        if (!parsed.ok) {
          answer("ingest.schema", { field: parsed.field, issue: parsed.issue });
          return;
        }

        // Step 15.
        const { point } = parsed;
        if (point.tst > nowS + MAX_FUTURE_S) {
          answer("ingest.future");
          return;
        }
        const current = store.get();
        if (current !== null && point.tst <= current.tst) {
          answer("ingest.stale");
          return;
        }

        // Step 16.
        store.put(point);
        answer("ingest.stored", { dropped: parsed.dropped });
      },
    );
  }

  return {
    request: make("request"),
    continue: make("continue"),
    expectation: make("expectation"),
  };
}
