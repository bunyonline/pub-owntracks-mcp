import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { identityMatches } from "../src/ingest/identity.ts";

const U = "alice";
const D = "phone1";
const TOPIC = `owntracks/${U}/${D}`;
const h = (...pairs: string[]) => pairs;

describe("identityMatches", () => {
  const ok: Array<[string, Record<string, unknown>, string[]]> = [
    ["topic only", { topic: TOPIC }, []],
    ["X-Limit-D only", {}, h("X-Limit-D", D)],
    ["all three", { topic: TOPIC }, h("X-Limit-U", U, "X-Limit-D", D)],
    ["header names case-insensitive", {}, h("x-limit-d", D, "X-LIMIT-U", U)],
    ["D header and topic", { topic: TOPIC }, h("X-Limit-D", D)],
    [
      "unrelated headers ignored",
      { topic: TOPIC },
      h("Host", "x", "Accept", "*/*"),
    ],
  ];
  for (const [name, payload, raw] of ok) {
    it(`matches: ${name}`, () =>
      assert.equal(identityMatches(payload, raw, U, D), true));
  }
  const bad: Array<[string, Record<string, unknown>, string[]]> = [
    ["no indicator at all", {}, []],
    ["X-Limit-U alone", {}, h("X-Limit-U", U)],
    [
      "X-Limit-U matches but topic wrong",
      { topic: "owntracks/alice/other" },
      h("X-Limit-U", U),
    ],
    ["wrong X-Limit-U", { topic: TOPIC }, h("X-Limit-U", "bob")],
    ["wrong X-Limit-D", { topic: TOPIC }, h("X-Limit-D", "other")],
    ["empty X-Limit-U", { topic: TOPIC }, h("X-Limit-U", "")],
    ["empty X-Limit-D", {}, h("X-Limit-D", "")],
    ["empty X-Limit-D with a good topic", { topic: TOPIC }, h("X-Limit-D", "")],
    ["case differs in header value", {}, h("X-Limit-D", "PHONE1")],
    ["topic wrong user", { topic: `owntracks/bob/${D}` }, []],
    ["topic wrong device", { topic: `owntracks/${U}/other` }, []],
    ["topic with a suffix", { topic: `${TOPIC}/x` }, []],
    ["topic with a prefix", { topic: `x${TOPIC}` }, []],
    ["topic null", { topic: null }, h("X-Limit-D", D)],
    ["topic empty", { topic: "" }, h("X-Limit-D", D)],
    ["topic a number", { topic: 1 }, h("X-Limit-D", D)],
    ["topic an array", { topic: [TOPIC] }, []],
    ["topic an object", { topic: { a: 1 } }, []],
    [
      "duplicated X-Limit-U",
      {},
      h("X-Limit-U", U, "X-Limit-U", U, "X-Limit-D", D),
    ],
    ["duplicated X-Limit-D", {}, h("X-Limit-D", D, "x-limit-d", D)],
  ];
  for (const [name, payload, raw] of bad) {
    it(`mismatches: ${name}`, () =>
      assert.equal(identityMatches(payload, raw, U, D), false));
  }
  it("a topic reachable only through the prototype does not count as present", () => {
    const payload = Object.create({ topic: TOPIC }) as Record<string, unknown>;
    assert.equal(identityMatches(payload, [], U, D), false);
    assert.equal(identityMatches(payload, h("X-Limit-D", D), U, D), true);
  });
  it("an inherited bad topic is ignored when a device header matches", () => {
    const payload = Object.create({ topic: "wrong" }) as Record<
      string,
      unknown
    >;
    assert.equal(identityMatches(payload, h("X-Limit-D", D), U, D), true);
  });
});
