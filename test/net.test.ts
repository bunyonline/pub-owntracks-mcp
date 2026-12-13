import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clientKey, normalizePeer, parseIp } from "../src/net.ts";

describe("parseIp: accepted forms", () => {
  const cases: Array<[string, string]> = [
    ["1.2.3.4", "1.2.3.4"],
    ["0.0.0.0", "0.0.0.0"],
    ["255.255.255.255", "255.255.255.255"],
    ["::ffff:1.2.3.4", "1.2.3.4"],
    ["::FFFF:1.2.3.4", "1.2.3.4"],
    ["0:0:0:0:0:ffff:1.2.3.4", "1.2.3.4"],
    ["0:0:0:0:0:FFFF:102:304", "1.2.3.4"],
    ["::ffff:7f00:1", "127.0.0.1"],
    ["::ffff:0102:0304", "1.2.3.4"],
    ["2001:DB8::1", "2001:db8::1"],
    ["2001:0db8:0000:0000:0000:0000:0000:0001", "2001:db8::1"],
    ["::1", "::1"],
    ["::", "::"],
    ["0:0:0:0:0:0:0:0", "::"],
    ["1::", "1::"],
    ["1:0:0:0:0:0:0:0", "1::"],
    // single zero group is not compressed
    ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    ["2001:db8::1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    // tie: the first run wins
    ["2001:0:0:1:0:0:3:1", "2001::1:0:0:3:1"],
    ["1:0:0:2:0:0:3:4", "1::2:0:0:3:4"],
    // longest run wins over an earlier shorter run
    ["1:0:0:2:0:0:0:3", "1:0:0:2::3"],
    // embedded dotted tail on a non-mapped address
    ["64:ff9b::1.2.3.4", "64:ff9b::102:304"],
    ["::1.2.3.4", "::102:304"],
    ["fe80::1", "fe80::1"],
  ];
  for (const [input, expected] of cases) {
    it(`${input} -> ${expected}`, () => {
      assert.equal(parseIp(input), expected);
    });
  }
});

describe("parseIp: rejects", () => {
  const rejects: Array<[string, string]> = [
    ["brackets", "[::1]"],
    ["opening bracket only", "[::1"],
    ["zone id", "fe80::1%eth0"],
    ["zone id on mapped", "::ffff:1.2.3.4%1"],
    ["IPv4 with port", "1.2.3.4:80"],
    ["IPv6 with port", "[::1]:80"],
    ["46 characters", "0000:0000:0000:0000:0000:ffff:255.255.255.255a"],
    ["garbage", "garbage"],
    ["empty", ""],
    ["five octets", "1.2.3.4.5"],
    ["three octets", "1.2.3"],
    ["octet over 255", "1.2.3.256"],
    ["leading zero octet", "01.2.3.4"],
    ["space", "1.2.3.4 "],
    ["leading space", " 1.2.3.4"],
    ["tab", "1.2.3.4\t"],
    ["newline", "1.2.3.4\n"],
    ["two double colons", "1::2::3"],
    ["too many groups", "1:2:3:4:5:6:7:8:9"],
    ["too few groups", "1:2:3:4:5:6:7"],
    ["group of five digits", "12345::1"],
    ["non hex", "g::1"],
    ["dotted tail not last", "::1.2.3.4:1"],
    ["bad dotted tail", "::ffff:1.2.3"],
    ["comma", "1.2.3.4,5.6.7.8"],
  ];
  for (const [name, input] of rejects) {
    it(name, () => {
      assert.equal(parseIp(input), null);
    });
  }
  it("rejects non-strings", () => {
    assert.equal(parseIp(undefined as unknown as string), null);
    assert.equal(parseIp(5 as unknown as string), null);
  });
  it("accepts exactly 45 characters", () => {
    const s = "0000:0000:0000:0000:0000:ffff:255.255.255.255";
    assert.equal(s.length, 45);
    assert.equal(parseIp(s), "255.255.255.255");
  });
});

describe("clientKey", () => {
  const cases: Array<[string, string]> = [
    ["2001:db8:0:0::1", "2001:db8::/64"],
    ["2001:0:0:1::5", "2001:0:0:1::/64"],
    ["::1", "::/64"],
    ["1.2.3.4", "1.2.3.4"],
    ["::ffff:1.2.3.4", "1.2.3.4"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
  ];
  for (const [input, expected] of cases) {
    it(`${input} -> ${expected}`, () => {
      assert.equal(clientKey(input), expected);
    });
  }
  it("gives the same key for two addresses in one /64", () => {
    assert.equal(
      clientKey("2001:db8:aa:bb:1:2:3:4"),
      clientKey("2001:db8:aa:bb:ffff:ffff:ffff:ffff"),
    );
  });
  it("gives different keys for different /64 prefixes", () => {
    assert.notEqual(
      clientKey("2001:db8:aa:bb::1"),
      clientKey("2001:db8:aa:bc::1"),
    );
  });
});

describe("normalizePeer", () => {
  it("normalizes mapped peers", () => {
    assert.equal(normalizePeer("::ffff:127.0.0.1"), "127.0.0.1");
  });
  it("returns null for undefined or unparseable peers", () => {
    assert.equal(normalizePeer(undefined), null);
    assert.equal(normalizePeer("nonsense"), null);
    assert.equal(normalizePeer("fe80::1%eth0"), null);
  });
});
