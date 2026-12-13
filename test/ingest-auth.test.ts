import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import { parseBasic, sha256, verifyBasic } from "../src/ingest/auth.ts";

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");
const hdr = (value: string, name = "Authorization") => [name, value];

describe("parseBasic", () => {
  it("accepts a valid credential", () => {
    assert.deepEqual(parseBasic(hdr(`Basic ${b64("user:pass")}`)), {
      user: "user",
      pass: "pass",
    });
  });
  it("matches the header name and scheme case-insensitively", () => {
    assert.deepEqual(parseBasic(hdr(`bAsIc ${b64("u:p")}`, "AUTHORIZATION")), {
      user: "u",
      pass: "p",
    });
  });
  it("finds the header among others", () => {
    const raw = ["Host", "x", ...hdr(`Basic ${b64("u:p")}`), "Accept", "*/*"];
    assert.deepEqual(parseBasic(raw), { user: "u", pass: "p" });
  });
  it("splits at the first colon", () => {
    assert.deepEqual(parseBasic(hdr(`Basic ${b64("user:pa:ss:x")}`)), {
      user: "user",
      pass: "pa:ss:x",
    });
  });
  it("allows an empty password and an empty user", () => {
    assert.deepEqual(parseBasic(hdr(`Basic ${b64("u:")}`)), {
      user: "u",
      pass: "",
    });
    assert.deepEqual(parseBasic(hdr(`Basic ${b64(":p")}`)), {
      user: "",
      pass: "p",
    });
  });
  it("accepts padding forms (one and two '=')", () => {
    assert.notEqual(parseBasic(hdr(`Basic ${b64("ab:c")}`)), null);
    assert.notEqual(parseBasic(hdr(`Basic ${b64("abc:d")}`)), null);
    assert.notEqual(parseBasic(hdr(`Basic ${b64("abcd:e")}`)), null);
  });

  const invalid: Array<[string, string[]]> = [
    ["no header", ["Host", "x"]],
    ["empty raw headers", []],
    ["another scheme", hdr(`Bearer ${b64("u:p")}`)],
    ["no scheme separator", hdr(`Basic${b64("u:p")}`)],
    ["two spaces", hdr(`Basic  ${b64("u:p")}`)],
    ["a tab", hdr(`Basic\t${b64("u:p")}`)],
    ["trailing space", hdr(`Basic ${b64("u:p")} `)],
    ["bad alphabet (url-safe)", hdr("Basic dTpwPz8-")],
    ["bad alphabet (space inside)", hdr("Basic dXNl cjpw")],
    ["bad length", hdr("Basic dXNlcjpwYXNzA")],
    ["missing padding", hdr("Basic dXNlcjpwYXM")],
    ["extra padding", hdr("Basic dXNlcjpwYXNz====")],
    ["padding in the middle", hdr("Basic dXNl=jpwYXNz")],
    ["non-canonical encoding", hdr("Basic dXNlcjpwYXN=")],
    [
      "non-UTF-8 bytes",
      hdr(`Basic ${b64(Buffer.from([0x75, 0x3a, 0xff, 0xfe]))}`),
    ],
    ["non-ASCII UTF-8", hdr(`Basic ${b64("usér:pass")}`)],
    ["a BOM-prefixed credential", hdr("Basic 77u/dXNlcjpwYXNz")],
    ["no colon", hdr(`Basic ${b64("userpass")}`)],
    ["empty credential", hdr("Basic ")],
    ["scheme only", hdr("Basic")],
    ["over 1 KiB", hdr(`Basic ${b64(`u:${"p".repeat(1100)}`)}`)],
  ];
  for (const [name, raw] of invalid) {
    it(`rejects: ${name}`, () => {
      assert.equal(parseBasic(raw), null);
    });
  }
  it("accepts a header just under 1 KiB and rejects one just over", () => {
    // "Basic " is 6 bytes; the credential length must be a multiple of 4
    const make = (len: number) => {
      const raw = Buffer.alloc((len / 4) * 3, 0x61);
      raw[1] = 0x3a;
      return `Basic ${b64(raw)}`;
    };
    const ok = make(1016);
    assert.equal(ok.length, 1022);
    assert.notEqual(parseBasic(hdr(ok)), null);
    const bad = make(1020);
    assert.equal(bad.length, 1026);
    assert.equal(parseBasic(hdr(bad)), null);
  });
  it("rejects a duplicated Authorization header", () => {
    const v = `Basic ${b64("u:p")}`;
    assert.equal(parseBasic([...hdr(v), ...hdr(v)]), null);
  });
});

describe("verifyBasic", () => {
  const expected = {
    userDigest: sha256("alice"),
    passDigest: sha256("s3cret-value"),
  };
  function counting() {
    let calls = 0;
    return {
      compare(a: Buffer, b: Buffer) {
        calls++;
        return crypto.timingSafeEqual(a, b);
      },
      calls: () => calls,
    };
  }
  it("sha256 is the SHA-256 of the UTF-8 bytes", () => {
    assert.deepEqual(
      sha256("aé"),
      crypto.createHash("sha256").update(Buffer.from("aé", "utf8")).digest(),
    );
    assert.equal(sha256("x").length, 32);
  });
  const cases: Array<[string, { user: string; pass: string }, boolean]> = [
    ["both right", { user: "alice", pass: "s3cret-value" }, true],
    ["wrong user", { user: "bob", pass: "s3cret-value" }, false],
    ["wrong password", { user: "alice", pass: "nope" }, false],
    ["both wrong", { user: "bob", pass: "nope" }, false],
    ["equal-length wrong", { user: "alicf", pass: "s3cret-valuf" }, false],
    [
      "much longer input",
      { user: "a".repeat(5000), pass: "p".repeat(5000) },
      false,
    ],
    ["empty input", { user: "", pass: "" }, false],
  ];
  for (const [name, cred, want] of cases) {
    it(`${name}: ${want} with two compare calls`, () => {
      const c = counting();
      assert.equal(verifyBasic(cred, expected, c.compare), want);
      assert.equal(c.calls(), 2);
    });
  }
  it("works with the default compare", () => {
    assert.equal(
      verifyBasic({ user: "alice", pass: "s3cret-value" }, expected),
      true,
    );
    assert.equal(verifyBasic({ user: "alice", pass: "x" }, expected), false);
  });
});
