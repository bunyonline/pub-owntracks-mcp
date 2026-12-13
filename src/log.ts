import crypto from "node:crypto";
import { METHOD_NAMES, PROTOCOL_VERSIONS } from "./mcp/tables.ts";

export type Level = "info" | "warn" | "error" | "fatal";
export type Sink = (line: string) => void;
export type ListenerName = "mcp" | "ingest" | "health";

const defaultSink: Sink = (line) => {
  process.stdout.write(`${line}\n`);
};

// ---- lifecycle lines ------------------------------------------------------

/** The only fields each lifecycle code may carry. */
const LIFECYCLE_FIELDS = {
  "server.start": ["ports"],
  "server.stop": [],
  "server.listen_failed": ["listener"],
  "config.invalid": ["key"],
  "process.uncaught": ["name"],
  "state.invalid": [],
  "state.future": [],
  "store.write_failed": [],
  "jwks.load_failed": [],
  "jwks.refresh_failed": [],
  "jwks.stale": [],
  "jwks.refreshed": [],
} as const;

export type LifecycleCode = keyof typeof LIFECYCLE_FIELDS;

/** Plain function: needs no logger instance. Unknown fields are dropped. */
export function writeLifecycle(
  code: LifecycleCode,
  level: Level,
  fields: Record<string, unknown>,
  sink: Sink = defaultSink,
): void {
  const line: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    code,
  };
  for (const name of LIFECYCLE_FIELDS[code] as readonly string[]) {
    if (name in fields) line[name] = fields[name];
  }
  sink(JSON.stringify(line));
}

// ---- request lines --------------------------------------------------------

const SCHEMA_FIELDS: readonly string[] = ["lat", "lon", "tst", "other"];
const SCHEMA_ISSUES: readonly string[] = ["missing", "type", "range", "other"];

/** The only extra request-line fields: fixed lists and a small integer. */
export type RequestExtra =
  | {
      field: "lat" | "lon" | "tst" | "other";
      issue: "missing" | "type" | "range" | "other";
    }
  | { dropped: number }
  | McpExtra;

/** MCP method fields (plan §4.9): fixed-table values and a small count. */
export interface McpExtra {
  mcp_method?: string;
  kind?: "request" | "notification" | "other";
  requested_version?: string;
  header_version?: string;
  stripped?: number;
}

export interface RequestCall {
  listener: ListenerName;
  route: string;
  status: number;
  code: string;
  durationMs: number;
  /** The 8-hex client or peer tag from `logger.tag`. */
  tag: string;
  /** Explicit: never derived from the status. */
  sampled: boolean;
  /** Overrides the level derived from the status. */
  level?: Level;
  /** `field`/`issue` only with `ingest.schema`; `dropped` only with `ingest.stored`; the MCP method fields only with the `mcp.*` codes of plan §4.9. */
  extra?: RequestExtra;
}

export interface Logger {
  /** HMAC-SHA256 under this process's random key, 8 hex characters. */
  tag(address: string): string;
  request(call: RequestCall): void;
  /** Number of entries in the sampling state (for tests). */
  samplingSize(): number;
}

export interface LoggerOptions {
  sink?: Sink;
  now?: () => number;
  /** Sees every request-line call before sampling. */
  observer?: (call: RequestCall) => void;
  key?: Buffer;
}

const WINDOW_MS = 60_000;
const MAX_ENTRIES = 10_000;

function levelFor(status: number): Level {
  if (status >= 500) return "error";
  if (status >= 400) return "warn";
  return "info";
}

interface Window {
  start: number;
  suppressed: number;
}

type McpKey = keyof McpExtra;

const MCP_ROUTING_KEYS: readonly McpKey[] = [
  "mcp_method",
  "kind",
  "header_version",
  "requested_version",
];
const MCP_FULL_KEYS: readonly McpKey[] = [...MCP_ROUTING_KEYS, "stripped"];

/** Which MCP request-line code may carry which keys (plan §4.9). */
const MCP_CODE_KEYS: Record<string, readonly McpKey[]> = {
  "mcp.envelope": ["kind", "header_version"],
  "mcp.method": MCP_ROUTING_KEYS,
  "mcp.params": MCP_ROUTING_KEYS,
  "mcp.ok": MCP_FULL_KEYS,
  "mcp.tool_error": MCP_FULL_KEYS,
  "mcp.sdk_error": MCP_FULL_KEYS,
  "mcp.aborted": MCP_FULL_KEYS,
};

function copyMcpExtra(
  code: string,
  extra: Record<string, unknown>,
  line: Record<string, unknown>,
): void {
  const allowed = MCP_CODE_KEYS[code];
  if (allowed === undefined) return;
  const kinds =
    code === "mcp.envelope" ? ["other"] : ["request", "notification"];
  const method = extra.mcp_method;
  for (const key of allowed) {
    const value = extra[key];
    switch (key) {
      case "mcp_method":
        if (
          typeof value === "string" &&
          (value === "other" || METHOD_NAMES.has(value))
        ) {
          line.mcp_method = value;
        }
        break;
      case "kind":
        if (typeof value === "string" && kinds.includes(value)) {
          line.kind = value;
        }
        break;
      case "header_version":
        if (
          typeof value === "string" &&
          (value === "absent" || PROTOCOL_VERSIONS.includes(value))
        ) {
          line.header_version = value;
        }
        break;
      case "requested_version":
        if (
          method === "initialize" &&
          typeof value === "string" &&
          (value === "other" || PROTOCOL_VERSIONS.includes(value))
        ) {
          line.requested_version = value;
        }
        break;
      case "stripped":
        if (
          typeof value === "number" &&
          Number.isInteger(value) &&
          value >= 0 &&
          value <= 1024
        ) {
          line.stripped = value;
        }
        break;
    }
  }
}

/** Copies the allowed extra keys by name; anything else is ignored. */
function copyExtra(call: RequestCall, line: Record<string, unknown>): void {
  const extra = call.extra as Record<string, unknown> | undefined;
  if (extra === undefined || extra === null) return;
  if (call.code === "ingest.schema") {
    const { field, issue } = extra;
    if (typeof field === "string" && SCHEMA_FIELDS.includes(field)) {
      line.field = field;
    }
    if (typeof issue === "string" && SCHEMA_ISSUES.includes(issue)) {
      line.issue = issue;
    }
  } else if (call.code === "ingest.stored") {
    const { dropped } = extra;
    if (
      typeof dropped === "number" &&
      Number.isInteger(dropped) &&
      dropped >= 0 &&
      dropped <= 7
    ) {
      line.dropped = dropped;
    }
  } else if (call.code.startsWith("mcp.")) {
    copyMcpExtra(call.code, extra, line);
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const sink = options.sink ?? defaultSink;
  const now = options.now ?? Date.now;
  const key = options.key ?? crypto.randomBytes(32);
  const windows = new Map<string, Window>();

  function write(call: RequestCall, suppressed: number): void {
    const line: Record<string, unknown> = {
      ts: new Date(now()).toISOString(),
      level: call.level ?? levelFor(call.status),
      listener: call.listener,
      route: call.route,
      status: call.status,
      code: call.code,
      duration_ms: call.durationMs,
      client: call.tag,
    };
    copyExtra(call, line);
    if (suppressed > 0) line.suppressed = suppressed;
    sink(JSON.stringify(line));
  }

  return {
    tag(address) {
      return crypto
        .createHmac("sha256", key)
        .update(address)
        .digest("hex")
        .slice(0, 8);
    },
    request(call) {
      options.observer?.(call);
      if (!call.sampled) {
        write(call, 0);
        return;
      }
      const k = `${call.tag}|${call.code}`;
      const t = now();
      const entry = windows.get(k);
      if (entry === undefined) {
        windows.set(k, { start: t, suppressed: 0 });
        if (windows.size > MAX_ENTRIES) {
          const oldest = windows.keys().next().value;
          if (oldest !== undefined) windows.delete(oldest);
        }
        write(call, 0);
        return;
      }
      // A hit moves the entry to the end (least recently used goes first).
      windows.delete(k);
      windows.set(k, entry);
      if (t - entry.start < WINDOW_MS) {
        entry.suppressed++;
        return;
      }
      const suppressed = entry.suppressed;
      entry.start = t;
      entry.suppressed = 0;
      write(call, suppressed);
    },
    samplingSize() {
      return windows.size;
    },
  };
}
