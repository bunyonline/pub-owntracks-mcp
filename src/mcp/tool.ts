import type { Point } from "../ingest/schema.ts";

// Design §5.2, plan §4.6. The output is built field by field from numbers
// and fixed strings; the stored point is never spread.

export const TOOL_NAME = "get_current_location";

export const TOOL_DESCRIPTION =
  "Returns the latest location reported by the owner's phone (OwnTracks). The values come from the phone; each result includes device_time and age_seconds so you can judge how current it is. Takes no arguments.";

const NO_LOCATION_TEXT = "No location has been reported yet.";
const BATTERY_STATUS = ["unknown", "unplugged", "charging", "full"] as const;

export interface ToolResult {
  structuredContent: Record<string, unknown>;
  content: Array<{ type: "text"; text: string }>;
}

function badPoint(): Error {
  const error = new Error("tool.bad_point");
  (error as Error & { code: string }).code = "tool.bad_point";
  return error;
}

function required(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw badPoint();
  return value;
}

function isoFromSeconds(seconds: number): string {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) throw badPoint();
  return date.toISOString();
}

export function buildToolResult(
  point: Point | null,
  nowMs: number,
): ToolResult {
  if (point === null) {
    return {
      structuredContent: { status: "no_location" },
      content: [{ type: "text", text: NO_LOCATION_TEXT }],
    };
  }
  const lat = required(point.lat);
  const lon = required(point.lon);
  const tst = required(point.tst);
  const receivedAt = required(point.received_at);

  const out: Record<string, unknown> = {
    status: "ok",
    latitude: lat,
    longitude: lon,
  };
  const optional: Array<[string, unknown]> = [
    ["accuracy_m", point.acc],
    ["altitude_m", point.alt],
    ["vertical_accuracy_m", point.vac],
    ["speed_kmh", point.vel],
    ["course_deg", point.cog],
    ["battery_pct", point.batt],
  ];
  for (const [key, value] of optional) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  const bs: unknown = point.bs;
  if (typeof bs === "number" && Number.isInteger(bs) && bs >= 0 && bs <= 3) {
    out.battery_status = BATTERY_STATUS[bs];
  }
  out.device_time = isoFromSeconds(tst);
  out.received_at = isoFromSeconds(receivedAt);
  out.age_seconds = Math.max(0, Math.floor(nowMs / 1000) - tst);
  return {
    structuredContent: out,
    content: [{ type: "text", text: JSON.stringify(out) }],
  };
}
