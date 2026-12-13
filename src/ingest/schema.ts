import { z } from "zod";

export interface Point {
  lat: number;
  lon: number;
  tst: number;
  received_at: number;
  acc?: number;
  alt?: number;
  vac?: number;
  vel?: number;
  cog?: number;
  batt?: number;
  bs?: number;
}

type Field = "lat" | "lon" | "tst" | "other";
type Issue = "missing" | "type" | "range" | "other";

interface Rule {
  min: number;
  max: number;
  int: boolean;
}

// Design §4.5. The key order here is the key order of a stored point.
const REQUIRED = {
  lat: { min: -90, max: 90, int: false },
  lon: { min: -180, max: 180, int: false },
  tst: { min: 1, max: 4294967295, int: true },
} as const satisfies Record<string, Rule>;

const OPTIONAL = {
  acc: { min: 0, max: 100000, int: false },
  alt: { min: -1000, max: 100000, int: false },
  vac: { min: 0, max: 100000, int: false },
  vel: { min: 0, max: 2000, int: false },
  cog: { min: 0, max: 360, int: false },
  batt: { min: 0, max: 100, int: true },
  bs: { min: 0, max: 3, int: true },
} as const satisfies Record<string, Rule>;

const REQUIRED_KEYS = ["lat", "lon", "tst"] as const;
const OPTIONAL_KEYS = [
  "acc",
  "alt",
  "vac",
  "vel",
  "cog",
  "batt",
  "bs",
] as const;
const RECEIVED_AT: Rule = { min: 1, max: 4294967295, int: true };

function numberSchema(rule: Rule) {
  const base = z.number();
  return (rule.int ? base.int() : base).min(rule.min).max(rule.max);
}

const locationSchema = z.object({
  lat: numberSchema(REQUIRED.lat),
  lon: numberSchema(REQUIRED.lon),
  tst: numberSchema(REQUIRED.tst),
  acc: numberSchema(OPTIONAL.acc).optional().catch(undefined),
  alt: numberSchema(OPTIONAL.alt).optional().catch(undefined),
  vac: numberSchema(OPTIONAL.vac).optional().catch(undefined),
  vel: numberSchema(OPTIONAL.vel).optional().catch(undefined),
  cog: numberSchema(OPTIONAL.cog).optional().catch(undefined),
  batt: numberSchema(OPTIONAL.batt).optional().catch(undefined),
  bs: numberSchema(OPTIONAL.bs).optional().catch(undefined),
});

const storedSchema = z.strictObject({
  version: z.literal(1),
  point: z.strictObject({
    lat: numberSchema(REQUIRED.lat),
    lon: numberSchema(REQUIRED.lon),
    tst: numberSchema(REQUIRED.tst),
    acc: numberSchema(OPTIONAL.acc).optional(),
    alt: numberSchema(OPTIONAL.alt).optional(),
    vac: numberSchema(OPTIONAL.vac).optional(),
    vel: numberSchema(OPTIONAL.vel).optional(),
    cog: numberSchema(OPTIONAL.cog).optional(),
    batt: numberSchema(OPTIONAL.batt).optional(),
    bs: numberSchema(OPTIONAL.bs).optional(),
    received_at: numberSchema(RECEIVED_AT),
  }),
});

/** Decided here, not from zod's codes (design §4.5, plan §4.6). */
function requiredIssue(
  payload: Record<string, unknown>,
  key: keyof typeof REQUIRED,
): Issue | null {
  if (!Object.hasOwn(payload, key)) return "missing";
  const v = payload[key];
  if (typeof v !== "number") return "type";
  const rule: Rule = REQUIRED[key];
  if (!Number.isFinite(v) || (rule.int && !Number.isInteger(v))) return "range";
  if (v < rule.min || v > rule.max) return "range";
  return null;
}

function build(source: Record<string, unknown>, receivedAt: number): Point {
  const out: Record<string, number> = {};
  for (const key of [...REQUIRED_KEYS, ...OPTIONAL_KEYS]) {
    const v = source[key];
    if (v !== undefined) out[key] = v as number;
  }
  out.received_at = receivedAt;
  return out as unknown as Point;
}

export type ParseResult =
  | { ok: true; point: Point; dropped: number }
  | { ok: false; field: Field; issue: Issue };

export function parseLocation(
  payload: Record<string, unknown>,
  receivedAt: number,
): ParseResult {
  try {
    for (const key of REQUIRED_KEYS) {
      const issue = requiredIssue(payload, key);
      if (issue !== null) return { ok: false, field: key, issue };
    }
    const parsed = locationSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, field: "other", issue: "other" };
    const data = parsed.data as Record<string, unknown>;
    let dropped = 0;
    for (const key of OPTIONAL_KEYS) {
      if (Object.hasOwn(payload, key) && data[key] === undefined) dropped++;
    }
    return { ok: true, point: build(data, receivedAt), dropped };
  } catch {
    return { ok: false, field: "other", issue: "other" };
  }
}

/** The strict stored-file schema: `{ version: 1, point }`. */
export function parseStoredFile(value: unknown): Point | null {
  try {
    const parsed = storedSchema.safeParse(value);
    if (!parsed.success) return null;
    const p = parsed.data.point as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const key of [...REQUIRED_KEYS, ...OPTIONAL_KEYS, "received_at"]) {
      const v = p[key];
      if (v !== undefined) out[key] = v as number;
    }
    return out as unknown as Point;
  } catch {
    return null;
  }
}
