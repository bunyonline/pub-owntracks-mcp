import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLimiter } from "../src/limiter.ts";

function setup(
  opts: { max?: number; windowMs?: number; maxBuckets?: number } = {},
) {
  let t = 1_000_000;
  const limiter = createLimiter({ now: () => t, ...opts });
  return {
    limiter,
    advance(ms: number) {
      t += ms;
    },
    time: () => t,
  };
}

describe("limiter", () => {
  it("is not blocked below max failures", () => {
    const s = setup();
    for (let i = 0; i < 9; i++) s.limiter.fail("k");
    assert.deepEqual(s.limiter.check("k"), { blocked: false });
  });
  it("blocks at 10 failures and counts retryAfterS to the oldest", () => {
    const s = setup();
    for (let i = 0; i < 10; i++) {
      s.limiter.fail("k");
      s.advance(1000);
    }
    // oldest at t0, now t0 + 10 s, window 600 s -> 590 s left
    assert.deepEqual(s.limiter.check("k"), { blocked: true, retryAfterS: 590 });
  });
  it("rounds retryAfterS up and never below 1", () => {
    const s = setup();
    for (let i = 0; i < 10; i++) s.limiter.fail("k");
    s.advance(599_500);
    assert.deepEqual(s.limiter.check("k"), { blocked: true, retryAfterS: 1 });
    s.advance(499);
    assert.deepEqual(s.limiter.check("k"), { blocked: true, retryAfterS: 1 });
  });
  it("a blocked check does not extend the window", () => {
    const s = setup();
    for (let i = 0; i < 10; i++) s.limiter.fail("k");
    for (let i = 0; i < 50; i++) {
      s.advance(1000);
      s.limiter.check("k");
    }
    s.advance(550_000); // 600 s since the failures
    assert.deepEqual(s.limiter.check("k"), { blocked: false });
  });
  it("recovers when the oldest failure leaves the window", () => {
    const s = setup();
    s.limiter.fail("k");
    s.advance(100_000);
    for (let i = 0; i < 9; i++) s.limiter.fail("k");
    s.advance(499_999);
    assert.equal(s.limiter.check("k").blocked, true);
    s.advance(1); // the first failure is now 600 s old
    assert.deepEqual(s.limiter.check("k"), { blocked: false });
  });
  it("successes (check calls) do not reset the bucket", () => {
    const s = setup();
    for (let i = 0; i < 9; i++) {
      s.limiter.fail("k");
      s.limiter.check("k");
    }
    s.limiter.fail("k");
    assert.equal(s.limiter.check("k").blocked, true);
  });
  it("keys are independent", () => {
    const s = setup();
    for (let i = 0; i < 10; i++) s.limiter.fail("a");
    assert.deepEqual(s.limiter.check("b"), { blocked: false });
  });
  it("a bucket with all timestamps outside the window is deleted on access", () => {
    const s = setup();
    s.limiter.fail("k");
    assert.equal(s.limiter.size(), 1);
    s.advance(600_000);
    assert.deepEqual(s.limiter.check("k"), { blocked: false });
    assert.equal(s.limiter.size(), 0);
  });
  it("honours custom max and window", () => {
    const s = setup({ max: 2, windowMs: 10_000 });
    s.limiter.fail("k");
    s.limiter.fail("k");
    assert.deepEqual(s.limiter.check("k"), { blocked: true, retryAfterS: 10 });
  });
  it("fail on a blocked bucket does not extend the window", () => {
    const s = setup();
    for (let i = 0; i < 10; i++) s.limiter.fail("k");
    s.advance(300_000);
    s.limiter.fail("k");
    s.advance(300_000);
    assert.deepEqual(s.limiter.check("k"), { blocked: false });
  });
  it("10,001 keys leave 10,000, least recently used evicted", () => {
    const s = setup();
    for (let i = 0; i < 10_001; i++) s.limiter.fail(`k${i}`);
    assert.equal(s.limiter.size(), 10_000);
    for (let i = 0; i < 9; i++) s.limiter.fail("k0"); // k0 was evicted: starts fresh
    assert.deepEqual(s.limiter.check("k0"), { blocked: false });
  });
  it("check on an unknown key leaves size unchanged", () => {
    const s = setup();
    s.limiter.check("nobody");
    assert.equal(s.limiter.size(), 0);
  });
  it("check on an existing bucket refreshes its LRU position", () => {
    const s = setup({ maxBuckets: 3 });
    s.limiter.fail("a");
    s.limiter.fail("b");
    s.limiter.fail("c");
    s.limiter.check("a"); // a is now the most recent
    s.limiter.fail("d"); // evicts b
    assert.equal(s.limiter.size(), 3);
    for (let i = 0; i < 9; i++) s.limiter.fail("a");
    assert.equal(
      s.limiter.check("a").blocked,
      true,
      "a survived with its failure",
    );
    for (let i = 0; i < 9; i++) s.limiter.fail("b");
    assert.equal(s.limiter.check("b").blocked, false, "b was evicted");
  });
  it("fail refreshes the LRU position", () => {
    const s = setup({ maxBuckets: 2 });
    s.limiter.fail("a");
    s.limiter.fail("b");
    s.limiter.fail("a"); // b is now the oldest
    s.limiter.fail("c"); // evicts b
    for (let i = 0; i < 8; i++) s.limiter.fail("a");
    assert.equal(s.limiter.check("a").blocked, true);
    for (let i = 0; i < 9; i++) s.limiter.fail("b");
    assert.equal(s.limiter.check("b").blocked, false);
  });
});
