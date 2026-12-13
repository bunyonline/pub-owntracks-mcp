import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseLocation, parseStoredFile } from "../src/ingest/schema.ts";

const RECEIVED = 1_800_000_000;
const base = () => ({ lat: 50.5, lon: 8.25, tst: 1_700_000_000 });

function okPoint(payload: Record<string, unknown>) {
  const r = parseLocation(payload, RECEIVED);
  assert.equal(r.ok, true);
  if (!r.ok) throw new Error("unreachable");
  return r;
}

describe("parseLocation: required fields", () => {
  it("accepts the three required fields", () => {
    const r = okPoint(base());
    assert.deepEqual(r.point, { ...base(), received_at: RECEIVED });
    assert.equal(r.dropped, 0);
  });
  it("received_at is the argument", () => {
    assert.equal(okPoint(base()).point.received_at, RECEIVED);
    const r = parseLocation(base(), 42);
    assert.equal(r.ok && r.point.received_at, 42);
  });
  const fail: Array<[string, Record<string, unknown>, string, string]> = [
    ["lat missing", { lon: 1, tst: 5 }, "lat", "missing"],
    ["lon missing", { lat: 1, tst: 5 }, "lon", "missing"],
    ["tst missing", { lat: 1, lon: 1 }, "tst", "missing"],
    ["lat string", { lat: "1", lon: 1, tst: 5 }, "lat", "type"],
    ["lat null", { lat: null, lon: 1, tst: 5 }, "lat", "type"],
    ["lon boolean", { lat: 1, lon: true, tst: 5 }, "lon", "type"],
    ["tst object", { lat: 1, lon: 1, tst: {} }, "tst", "type"],
    ["tst array", { lat: 1, lon: 1, tst: [5] }, "tst", "type"],
    ["lat > 90", { lat: 90.0001, lon: 1, tst: 5 }, "lat", "range"],
    ["lat < -90", { lat: -90.0001, lon: 1, tst: 5 }, "lat", "range"],
    ["lon > 180", { lat: 1, lon: 180.0001, tst: 5 }, "lon", "range"],
    ["lon < -180", { lat: 1, lon: -181, tst: 5 }, "lon", "range"],
    ["tst 0", { lat: 1, lon: 1, tst: 0 }, "tst", "range"],
    ["tst negative", { lat: 1, lon: 1, tst: -1 }, "tst", "range"],
    ["tst fractional", { lat: 1, lon: 1, tst: 5.5 }, "tst", "range"],
    ["tst too large", { lat: 1, lon: 1, tst: 4294967296 }, "tst", "range"],
    [
      "tst 1e400 (Infinity)",
      JSON.parse('{"lat":1,"lon":1,"tst":1e400}'),
      "tst",
      "range",
    ],
    [
      "lat 1e400 (Infinity)",
      JSON.parse('{"lat":1e400,"lon":1,"tst":5}'),
      "lat",
      "range",
    ],
    ["first failing is lat", { lat: "x", lon: "y", tst: "z" }, "lat", "type"],
    ["lon before tst", { lat: 1, lon: 500, tst: 0 }, "lon", "range"],
    ["lat missing beats lon type", { lon: "x", tst: 5 }, "lat", "missing"],
    ["empty object", {}, "lat", "missing"],
  ];
  for (const [name, payload, field, issue] of fail) {
    it(`fails: ${name} -> ${field}/${issue}`, () => {
      assert.deepEqual(parseLocation(payload, RECEIVED), {
        ok: false,
        field,
        issue,
      });
    });
  }
  it("an inherited required key counts as missing", () => {
    const payload = Object.create({ lat: 1, lon: 1, tst: 5 }) as Record<
      string,
      unknown
    >;
    assert.deepEqual(parseLocation(payload, RECEIVED), {
      ok: false,
      field: "lat",
      issue: "missing",
    });
  });
  it("boundaries are inclusive", () => {
    for (const lat of [-90, 90]) okPoint({ ...base(), lat });
    for (const lon of [-180, 180]) okPoint({ ...base(), lon });
    for (const tst of [1, 4294967295]) okPoint({ ...base(), tst });
  });
});

describe("parseLocation: optional fields", () => {
  const ranges: Array<[string, number, number, boolean]> = [
    ["acc", 0, 100000, false],
    ["alt", -1000, 100000, false],
    ["vac", 0, 100000, false],
    ["vel", 0, 2000, false],
    ["cog", 0, 360, false],
    ["batt", 0, 100, true],
    ["bs", 0, 3, true],
  ];
  for (const [key, lo, hi, int] of ranges) {
    it(`${key}: inclusive bounds kept`, () => {
      for (const v of [lo, hi]) {
        const r = okPoint({ ...base(), [key]: v });
        assert.equal((r.point as unknown as Record<string, unknown>)[key], v);
        assert.equal(r.dropped, 0);
      }
    });
    it(`${key}: out of range dropped alone and counted`, () => {
      for (const v of [lo - 1, hi + 1, -1]) {
        if (v >= lo && v <= hi) continue;
        const r = okPoint({ ...base(), [key]: v });
        assert.equal(key in r.point, false);
        assert.equal(r.dropped, 1);
        assert.deepEqual(r.point.lat, 50.5);
      }
    });
    it(`${key}: wrong type dropped alone and counted`, () => {
      for (const v of ["1", null, true, [1], {}]) {
        const r = okPoint({ ...base(), [key]: v });
        assert.equal(key in r.point, false);
        assert.equal(r.dropped, 1);
      }
    });
    if (int) {
      it(`${key}: a non-integer is dropped`, () => {
        const r = okPoint({ ...base(), [key]: lo + 0.5 });
        assert.equal(key in r.point, false);
        assert.equal(r.dropped, 1);
      });
    }
  }
  it("counts several dropped fields; up to 7", () => {
    const r = okPoint({
      ...base(),
      acc: -1,
      alt: -5000,
      vac: -1,
      vel: -1,
      cog: -1,
      batt: -1,
      bs: -1,
    });
    assert.equal(r.dropped, 7);
    assert.deepEqual(Object.keys(r.point), [
      "lat",
      "lon",
      "tst",
      "received_at",
    ]);
  });
  it("absent optional fields are not counted", () => {
    assert.equal(okPoint(base()).dropped, 0);
  });
});

describe("parseLocation: stripping (T5)", () => {
  it("stores only the numeric fields and received_at, with exact keys", () => {
    const payload = {
      _type: "location",
      lat: 50.5,
      lon: 8.25,
      tst: 1_700_000_000,
      acc: 5,
      alt: 100,
      vac: 3,
      vel: 0,
      cog: 90,
      batt: 80,
      bs: 1,
      SSID: "MARKER-ssid",
      BSSID: "aa:bb:cc",
      tid: "MARKER-tid",
      topic: "owntracks/MARKER/x",
      inregions: ["MARKER-region"],
      tag: "MARKER-tag",
      poi: "MARKER-poi",
      conn: "w",
      created_at: 1,
      unknown: { a: 1 },
    };
    const r = okPoint(payload);
    assert.deepEqual(Object.keys(r.point), [
      "lat",
      "lon",
      "tst",
      "acc",
      "alt",
      "vac",
      "vel",
      "cog",
      "batt",
      "bs",
      "received_at",
    ]);
    assert.equal(JSON.stringify(r.point).includes("MARKER"), false);
    assert.equal(r.dropped, 0);
  });
  it("a dropped optional field leaves no undefined-valued key", () => {
    const r = okPoint({ ...base(), acc: -1, vel: 3 });
    assert.deepEqual(Object.keys(r.point), [
      "lat",
      "lon",
      "tst",
      "vel",
      "received_at",
    ]);
    assert.ok(Object.values(r.point).every((v) => v !== undefined));
  });
  it("the stored point is a plain object", () => {
    const r = okPoint(base());
    assert.equal(Object.getPrototypeOf(r.point), Object.prototype);
  });
});

describe("parseLocation: no values in errors", () => {
  it("never throws, whatever the input", () => {
    const hostile = {
      lat: "MARKER-x",
      lon: {
        toString() {
          throw new Error("MARKER-boom");
        },
      },
      tst: 1,
    };
    const r = parseLocation(hostile as never, RECEIVED);
    assert.deepEqual(r, { ok: false, field: "lat", issue: "type" });
    assert.equal(JSON.stringify(r).includes("MARKER"), false);
  });
  it("a throwing optional field getter -> other/other, no values", () => {
    const hostile = Object.defineProperty({ lat: 1, lon: 1, tst: 1 }, "acc", {
      enumerable: true,
      get() {
        throw new Error("MARKER-boom");
      },
    });
    const r = parseLocation(hostile, RECEIVED);
    assert.deepEqual(r, { ok: false, field: "other", issue: "other" });
    assert.equal(JSON.stringify(r).includes("MARKER"), false);
  });
});

describe("parseStoredFile", () => {
  const point = () => ({ lat: 1.5, lon: 2.5, tst: 100, received_at: 200 });
  const file = (p: unknown = point(), version: unknown = 1) => ({
    version,
    point: p,
  });

  it("accepts a minimal and a full point", () => {
    assert.deepEqual(parseStoredFile(file()), point());
    const full = {
      ...point(),
      acc: 1,
      alt: 2,
      vac: 3,
      vel: 4,
      cog: 5,
      batt: 6,
      bs: 3,
    };
    assert.deepEqual(parseStoredFile(file(full)), full);
  });
  it("returns a new plain object", () => {
    const p = point();
    const r = parseStoredFile(file(p));
    assert.notEqual(r, p);
    assert.equal(Object.getPrototypeOf(r), Object.prototype);
  });
  it("leaves no undefined-valued key", () => {
    const r = parseStoredFile(file({ ...point(), acc: undefined }));
    assert.deepEqual(Object.keys(r as object), [
      "lat",
      "lon",
      "tst",
      "received_at",
    ]);
  });
  const bad: Array<[string, unknown]> = [
    ["null", null],
    ["an array", []],
    ["a string", "x"],
    ["no version", { point: point() }],
    ["version 2", file(point(), 2)],
    ["version '1'", file(point(), "1")],
    ["no point", { version: 1 }],
    ["point null", file(null)],
    ["unknown top key", { ...file(), extra: 1 }],
    ["unknown point key", file({ ...point(), extra: 1 })],
    ["a string field in point", file({ ...point(), SSID: "x" })],
    ["topic in point", file({ ...point(), topic: "x" })],
    ["lat string", file({ ...point(), lat: "1" })],
    ["lat out of range", file({ ...point(), lat: 91 })],
    ["lon out of range", file({ ...point(), lon: -181 })],
    ["tst 0", file({ ...point(), tst: 0 })],
    ["tst fractional", file({ ...point(), tst: 1.5 })],
    ["tst too large", file({ ...point(), tst: 4294967296 })],
    ["received_at 0", file({ ...point(), received_at: 0 })],
    ["received_at 4294967296", file({ ...point(), received_at: 4294967296 })],
    ["received_at fractional", file({ ...point(), received_at: 1.5 })],
    ["received_at missing", file({ lat: 1, lon: 1, tst: 1 })],
    ["acc out of range", file({ ...point(), acc: -1 })],
    ["batt fractional", file({ ...point(), batt: 1.5 })],
    ["bs 4", file({ ...point(), bs: 4 })],
    ["cog 361", file({ ...point(), cog: 361 })],
    ["alt -1001", file({ ...point(), alt: -1001 })],
    ["vel 2001", file({ ...point(), vel: 2001 })],
    ["vac null", file({ ...point(), vac: null })],
  ];
  for (const [name, v] of bad) {
    it(`rejects: ${name}`, () => assert.equal(parseStoredFile(v), null));
  }
  it("accepts received_at at both bounds", () => {
    assert.notEqual(
      parseStoredFile(file({ ...point(), received_at: 1 })),
      null,
    );
    assert.notEqual(
      parseStoredFile(file({ ...point(), received_at: 4294967295 })),
      null,
    );
  });
});
