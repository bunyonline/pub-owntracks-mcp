import { z } from "zod";
import { PROTOCOL_VERSIONS } from "./tables.ts";

// Design §5.3, plan §4.5. Nothing from a failed check, and no zod message,
// leaves this module: results carry fixed codes and the validated id only.

export type EnvelopeResult =
  | { ok: false; code: "envelope" }
  | {
      ok: false;
      code: "method" | "params";
      method: string;
      id?: string | number;
      isRequest: boolean;
    }
  | {
      ok: true;
      /** The validated method string. */
      method: string;
      /** A new object built from the kept fields only. */
      message: Record<string, unknown>;
      /** Own keys removed (top level, params, clientInfo). */
      stripped: number;
    };

const methodSchema = z.string().min(1).max(64);
const idSchema = z.union([
  z.string().min(1).max(64),
  z.number().refine((n) => Number.isSafeInteger(n)),
]);
const initializeParams = z.object({
  protocolVersion: z.string().min(1).max(32),
  clientInfo: z.object({
    name: z.string().min(1).max(128),
    version: z.string().min(1).max(128),
  }),
});
const toolCallParams = z.object({
  name: z.literal("get_current_location"),
  arguments: z.strictObject({}).optional(),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(object: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** Own keys of `object` that are not in `kept`. */
function removed(object: Record<string, unknown>, kept: string[]): number {
  let n = 0;
  for (const key of Object.keys(object)) if (!kept.includes(key)) n++;
  return n;
}

type Kind = "request" | "notification";

/** The allowlist: method and kind (design §5.3 table). */
const ALLOWED: Record<string, Kind> = {
  initialize: "request",
  "notifications/initialized": "notification",
  ping: "request",
  "tools/list": "request",
  "tools/call": "request",
};

export function checkEnvelope(value: Record<string, unknown>): EnvelopeResult {
  if (own(value, "jsonrpc") !== "2.0") return { ok: false, code: "envelope" };
  const method = methodSchema.safeParse(own(value, "method"));
  if (!method.success) return { ok: false, code: "envelope" };
  const isRequest = Object.hasOwn(value, "id");
  let id: string | number | undefined;
  if (isRequest) {
    const parsed = idSchema.safeParse(value.id);
    if (!parsed.success) return { ok: false, code: "envelope" };
    id = parsed.data;
  }
  const rawParams = own(value, "params");
  if (Object.hasOwn(value, "params") && !isPlainObject(rawParams)) {
    return { ok: false, code: "envelope" };
  }
  const params = isPlainObject(rawParams) ? rawParams : undefined;
  const name = method.data;

  const failure = (code: "method" | "params"): EnvelopeResult =>
    id === undefined
      ? { ok: false, code, method: name, isRequest }
      : { ok: false, code, method: name, id, isRequest };

  const kind: Kind = isRequest ? "request" : "notification";
  if (!Object.hasOwn(ALLOWED, name) || ALLOWED[name] !== kind) {
    return failure("method");
  }

  let stripped = removed(value, ["jsonrpc", "method", "id", "params"]);
  const message: Record<string, unknown> = { jsonrpc: "2.0" };
  if (id !== undefined) message.id = id;
  message.method = name;

  if (name === "initialize") {
    if (params === undefined) return failure("params");
    const parsed = initializeParams.safeParse(params);
    if (!parsed.success) return failure("params");
    const info = params.clientInfo as Record<string, unknown>;
    stripped += removed(params, [
      "protocolVersion",
      "clientInfo",
      "capabilities",
    ]);
    stripped += removed(info, ["name", "version"]);
    message.params = {
      protocolVersion: parsed.data.protocolVersion,
      capabilities: {},
      clientInfo: {
        name: parsed.data.clientInfo.name,
        version: parsed.data.clientInfo.version,
      },
    };
  } else if (name === "tools/call") {
    if (params === undefined) return failure("params");
    const parsed = toolCallParams.safeParse(params);
    if (!parsed.success) return failure("params");
    stripped += removed(params, ["name", "arguments"]);
    message.params = { name: "get_current_location", arguments: {} };
  } else if (params !== undefined) {
    // ping, tools/list, notifications/initialized: nothing kept.
    stripped += Object.keys(params).length;
  }
  return { ok: true, method: name, message, stripped };
}

/**
 * The `protocolVersion` an `initialize` message asked for, if it is one the
 * SDK supports; otherwise "other" (missing, wrong type or unsupported).
 */
export function requestedVersion(value: Record<string, unknown>): string {
  const params = own(value, "params");
  if (!isPlainObject(params)) return "other";
  const version = own(params, "protocolVersion");
  return typeof version === "string" && PROTOCOL_VERSIONS.includes(version)
    ? version
    : "other";
}
