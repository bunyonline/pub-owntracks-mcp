import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Point } from "../src/ingest/schema.ts";
import {
  buildToolResult,
  TOOL_DESCRIPTION,
  TOOL_NAME,
} from "../src/mcp/tool.ts";

const MARKER = "MARKER-55d0";

const FULL: Point = {
  lat: 52.5,
  lon: 13.4,
  tst: 1700000000,
  received_at: 1700000005,
  acc: 12.5,
  alt: 34.5,
  vac: 3.5,
  vel: 42,
  cog: 270,
  batt: 87,
  bs: 2,
};

const NOW = 1700000100_000;

describe("tool constants", () => {
  it("name and fixed description", () => {
    assert.equal(TOOL_NAME, "get_current_location");
    assert.equal(
      TOOL_DESCRIPTION,
      "Returns the latest location reported by the owner's phone (OwnTracks). The values come from the phone; each result includes device_time and age_seconds so you can judge how current it is. Takes no arguments.",
    );
  });
});

describe("tool output with a point", () => {
  it("maps every field and names it as the plan says", () => {
    const r = buildToolResult(FULL, NOW);
    assert.deepEqual(r.structuredContent, {
      status: "ok",
      latitude: 52.5,
      longitude: 13.4,
      accuracy_m: 12.5,
      altitude_m: 34.5,
      vertical_accuracy_m: 3.5,
      speed_kmh: 42,
      course_deg: 270,
      battery_pct: 87,
      battery_status: "charging",
      device_time: "2023-11-14T22:13:20.000Z",
      received_at: "2023-11-14T22:13:25.000Z",
      age_seconds: 100,
    });
  });
  it("the text block is the JSON of the structured content", () => {
    const r = buildToolResult(FULL, NOW);
    assert.equal(r.content.length, 1);
    assert.equal(r.content[0]?.type, "text");
    assert.equal(r.content[0]?.text, JSON.stringify(r.structuredContent));
  });
  it("tst 1700000000 and received_at 1700000005 give the pinned strings", () => {
    const r = buildToolResult(
      { lat: 1, lon: 2, tst: 1700000000, received_at: 1700000005 },
      NOW,
    );
    assert.equal(r.structuredContent.device_time, "2023-11-14T22:13:20.000Z");
    assert.equal(r.structuredContent.received_at, "2023-11-14T22:13:25.000Z");
  });
  it("battery_status for 0 to 3", () => {
    const names = ["unknown", "unplugged", "charging", "full"];
    for (const bs of [0, 1, 2, 3]) {
      const r = buildToolResult({ ...FULL, bs }, NOW);
      assert.equal(r.structuredContent.battery_status, names[bs]);
    }
  });
  it("zero values are kept, not treated as absent", () => {
    const r = buildToolResult(
      { ...FULL, acc: 0, alt: 0, vac: 0, vel: 0, cog: 0, batt: 0, bs: 0 },
      NOW,
    );
    const s = r.structuredContent;
    assert.equal(s.accuracy_m, 0);
    assert.equal(s.altitude_m, 0);
    assert.equal(s.vertical_accuracy_m, 0);
    assert.equal(s.speed_kmh, 0);
    assert.equal(s.course_deg, 0);
    assert.equal(s.battery_pct, 0);
    assert.equal(s.battery_status, "unknown");
  });
  it("age_seconds floors the clock and is 0 for a future tst", () => {
    assert.equal(
      buildToolResult(FULL, 1700000000_999).structuredContent.age_seconds,
      0,
    );
    assert.equal(
      buildToolResult(FULL, 1700000042_999).structuredContent.age_seconds,
      42,
    );
    assert.equal(
      buildToolResult(FULL, 1699999000_000).structuredContent.age_seconds,
      0,
    );
  });
  it("with only required fields no optional key is present", () => {
    const r = buildToolResult(
      { lat: 1.25, lon: -2.5, tst: 1700000000, received_at: 1700000001 },
      NOW,
    );
    assert.deepEqual(Object.keys(r.structuredContent), [
      "status",
      "latitude",
      "longitude",
      "device_time",
      "received_at",
      "age_seconds",
    ]);
  });
  it("isError is absent", () => {
    const r = buildToolResult(FULL, NOW) as unknown as Record<string, unknown>;
    assert.equal("isError" in r, false);
    assert.deepEqual(Object.keys(r).sort(), ["content", "structuredContent"]);
  });
  it("a hand-built point with injected strings never reaches the output", () => {
    const point = {
      ...FULL,
      name: MARKER,
      tid: MARKER,
      desc: MARKER,
      extra: { deep: MARKER },
    } as unknown as Point;
    const r = buildToolResult(point, NOW);
    assert.equal(JSON.stringify(r).includes(MARKER), false);
    assert.equal(r.structuredContent.status, "ok");
  });
  it("optional fields that are not numbers are omitted", () => {
    const point = {
      ...FULL,
      acc: MARKER,
      alt: null,
      vac: {},
      vel: Number.NaN,
      cog: Number.POSITIVE_INFINITY,
      batt: [1],
      bs: MARKER,
    } as unknown as Point;
    const r = buildToolResult(point, NOW);
    assert.equal(JSON.stringify(r).includes(MARKER), false);
    for (const k of [
      "accuracy_m",
      "altitude_m",
      "vertical_accuracy_m",
      "speed_kmh",
      "course_deg",
      "battery_pct",
      "battery_status",
    ]) {
      assert.equal(k in r.structuredContent, false, k);
    }
  });
  it("a bs outside 0 to 3 gives no battery_status", () => {
    for (const bs of [4, -1, 1.5]) {
      const r = buildToolResult({ ...FULL, bs }, NOW);
      assert.equal("battery_status" in r.structuredContent, false, String(bs));
    }
  });
  it("a required field that is not a number fails with a fixed error", () => {
    for (const key of ["lat", "lon", "tst", "received_at"]) {
      const point = { ...FULL, [key]: MARKER } as unknown as Point;
      assert.throws(
        () => buildToolResult(point, NOW),
        (e: unknown) => {
          assert.ok(e instanceof Error);
          assert.equal(e.message.includes(MARKER), false);
          assert.equal((e as Error & { code?: string }).code, "tool.bad_point");
          return true;
        },
      );
    }
  });
  it("does not mutate the point", () => {
    const copy = { ...FULL };
    buildToolResult(FULL, NOW);
    assert.deepEqual(FULL, copy);
  });
});

describe("tool output without a point", () => {
  it("no_location with the fixed text", () => {
    const r = buildToolResult(null, NOW);
    assert.deepEqual(r.structuredContent, { status: "no_location" });
    assert.deepEqual(r.content, [
      { type: "text", text: "No location has been reported yet." },
    ]);
    assert.equal("isError" in (r as unknown as object), false);
  });
});
