import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isJsonContentType,
  parseBody,
  withinLimits,
} from "../src/http/json.ts";

describe("isJsonContentType", () => {
  const accept = [
    "application/json",
    "Application/JSON",
    "APPLICATION/JSON",
    "application/json;charset=utf-8",
    "application/json; charset=utf-8",
    "application/json ; charset=utf-8",
    "application/json\t;\tcharset=utf-8",
    "application/json; Charset=UTF-8",
    "application/json;CHARSET=Utf-8",
  ];
  const reject = [
    "",
    "text/plain",
    "application/jsonp",
    "application/json5",
    "application/x-json",
    "text/json",
    "application/json;",
    'application/json; charset="utf-8"',
    "application/json; charset=utf-16",
    "application/json; charset=latin1",
    "application/json; charset=utf-8; charset=utf-8",
    "application/json; charset=utf-8;",
    "application/json; boundary=x",
    "application/json; q=1; charset=utf-8",
    "application/json; charset=utf-8; q=1",
    "application/json charset=utf-8",
    "application/json, application/json",
    "application/json\n",
    "application/json; charset=utf-8\n",
    "application/*",
    " application/json",
  ];
  for (const v of accept)
    it(`accepts ${JSON.stringify(v)}`, () =>
      assert.equal(isJsonContentType(v), true));
  for (const v of reject)
    it(`rejects ${JSON.stringify(v)}`, () =>
      assert.equal(isJsonContentType(v), false));
  it("undefined is false", () =>
    assert.equal(isJsonContentType(undefined), false));
});

describe("parseBody", () => {
  const buf = (s: string) => Buffer.from(s, "utf8");
  it("returns a plain object", () => {
    assert.deepEqual(parseBody(buf('{"a":1,"b":[1,2]}')), { a: 1, b: [1, 2] });
    assert.deepEqual(parseBody(buf("{}")), {});
  });
  const bad: Array<[string, Buffer]> = [
    [
      "invalid UTF-8",
      Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
    ],
    ["a lone continuation byte", Buffer.from([0x7b, 0x80, 0x7d])],
    ["invalid JSON", buf("{")],
    ["trailing garbage", buf('{"a":1}x')],
    ["empty", buf("")],
    ["a top-level array", buf("[]")],
    ["a top-level array of objects", buf('[{"a":1}]')],
    ["null", buf("null")],
    ["a number", buf("1")],
    ["a string", buf('"x"')],
    ["true", buf("true")],
  ];
  for (const [name, b] of bad) {
    it(`returns null for ${name}`, () => assert.equal(parseBody(b), null));
  }
  it("accepts a body with a leading UTF-8 BOM (RFC 8259 §8.1)", () => {
    assert.deepEqual(
      parseBody(
        Buffer.from([
          0xef, 0xbb, 0xbf, 0x7b, 0x22, 0x61, 0x22, 0x3a, 0x31, 0x7d,
        ]),
      ),
      { a: 1 },
    );
  });
});

describe("withinLimits", () => {
  const nest = (depth: number) => {
    let s = "{}";
    for (let i = 1; i < depth; i++) s = `{"a":${s}}`;
    return JSON.parse(s) as unknown;
  };
  it("depth 8 accepted, 9 rejected (top-level object is 1)", () => {
    assert.equal(withinLimits(nest(8), 8, 512), true);
    assert.equal(withinLimits(nest(9), 8, 512), false);
  });
  it("arrays add a level", () => {
    assert.equal(withinLimits({ a: [[[[[[[1]]]]]]] }, 8, 512), true); // depth 8
    assert.equal(withinLimits({ a: [[[[[[[[1]]]]]]]] }, 8, 512), false); // depth 9
    assert.equal(withinLimits({ a: [{ b: 1 }] }, 2, 512), false);
    assert.equal(withinLimits({ a: [{ b: 1 }] }, 3, 512), true);
  });
  const keys = (n: number) => {
    const o: Record<string, number> = {};
    for (let i = 0; i < n; i++) o[`k${i}`] = i;
    return o;
  };
  it("512 keys accepted, 513 rejected", () => {
    assert.equal(withinLimits(keys(512), 8, 512), true);
    assert.equal(withinLimits(keys(513), 8, 512), false);
  });
  it("keys count across nested objects, array elements are not keys", () => {
    assert.equal(withinLimits({ a: keys(255), b: keys(255) }, 8, 512), true); // 2 + 510
    assert.equal(withinLimits({ a: keys(256), b: keys(255) }, 8, 512), false); // 2 + 511 = 513
    const arr = Array.from({ length: 5000 }, () => 1);
    assert.equal(withinLimits({ a: arr }, 8, 512), true);
  });
  it("primitives and empty containers are fine", () => {
    assert.equal(withinLimits(1, 8, 512), true);
    assert.equal(withinLimits(null, 8, 512), true);
    assert.equal(withinLimits({}, 1, 0), true);
    assert.equal(withinLimits({ a: 1 }, 1, 0), false);
  });
  it("an 8,000-deep array in the top-level object is rejected fast, no stack overflow", () => {
    const body = `{"a":${"[".repeat(8000)}${"]".repeat(8000)}}`;
    assert.ok(body.length <= 16 * 1024);
    const parsed = parseBody(Buffer.from(body));
    assert.notEqual(parsed, null);
    const t0 = performance.now();
    assert.equal(withinLimits(parsed, 8, 512), false);
    assert.ok(performance.now() - t0 < 1000);
  });
});
