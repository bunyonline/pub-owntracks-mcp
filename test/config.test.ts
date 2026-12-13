import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import util from "node:util";
import { loadConfig } from "../src/config.ts";
import { sha256 } from "../src/ingest/auth.ts";
import { writeLifecycle } from "../src/log.ts";

const MARKER = "MARKER-7f3a";
const USERNAME = "user-MARKER-u9c2";
const PASSWORD = "pass-MARKER-p4d1-0123456789abcdefghij";
const DEVICE = "iphone-7";
const OWNER_EMAIL = "Owner@Example.Test";
const TEAM = "test-team";
const AUD = "0123456789abcdef".repeat(4);
let stateDir = "";
let userFile = "";
let passFile = "";

before(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "otm-config-"));
  userFile = path.join(stateDir, "ingest_username");
  passFile = path.join(stateDir, "ingest_password");
  fs.writeFileSync(userFile, `${USERNAME}\n`);
  fs.writeFileSync(passFile, `${PASSWORD}\n`);
});
after(() => {
  fs.chmodSync(stateDir, 0o700);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function validEnv(): Record<string, string> {
  return {
    OTM_MCP_HOSTNAME: "mcp.example.test",
    OTM_INGEST_HOSTNAME: "ingest.example.test",
    OTM_LISTEN_ADDRESS: "0.0.0.0",
    OTM_MCP_PORT: "8081",
    OTM_INGEST_PORT: "8082",
    OTM_HEALTH_PORT: "8083",
    OTM_TRUSTED_PROXIES: "172.18.0.1",
    OTM_STATE_DIR: stateDir,
    OTM_INGEST_USERNAME_FILE: userFile,
    OTM_INGEST_PASSWORD_FILE: passFile,
    OTM_DEVICE_NAME: DEVICE,
    OTM_OWNER_EMAIL: OWNER_EMAIL,
    OTM_ACCESS_TEAM: TEAM,
    OTM_ACCESS_AUD: AUD,
  };
}

const KEYS = Object.keys(validEnv());

function failKey(env: Record<string, string | undefined>): string {
  const result = loadConfig(env);
  assert.equal(result.ok, false, "expected a failure");
  if (result.ok) throw new Error("unreachable");
  // The failure result and the printed line never carry any value.
  assert.deepEqual(Object.keys(result), ["ok", "key"]);
  const lines: string[] = [];
  writeLifecycle("config.invalid", "fatal", { key: result.key }, (l) =>
    lines.push(l),
  );
  assert.equal(lines.length, 1);
  assert.ok(!JSON.stringify(result).includes(MARKER));
  assert.ok(!lines[0]?.includes(MARKER));
  return result.key;
}

describe("loadConfig: valid", () => {
  it("returns normalized values", () => {
    const env = validEnv();
    env.OTM_MCP_HOSTNAME = "MCP.Example.Test";
    env.OTM_TRUSTED_PROXIES = "::ffff:172.18.0.1,2001:DB8:0:0::1";
    env.OTM_LISTEN_ADDRESS = "::ffff:10.0.0.1";
    const result = loadConfig(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const c = result.config;
    assert.equal(c.mcpHostname, "mcp.example.test");
    assert.equal(c.ingestHostname, "ingest.example.test");
    assert.equal(c.listenAddress, "10.0.0.1");
    assert.equal(c.mcpPort, 8081);
    assert.equal(c.ingestPort, 8082);
    assert.equal(c.healthPort, 8083);
    assert.deepEqual([...c.trustedProxies].sort(), [
      "172.18.0.1",
      "2001:db8::1",
    ]);
    assert.equal(c.stateDir, stateDir);
    assert.deepEqual(c.ingestUserDigest, sha256(USERNAME));
    assert.deepEqual(c.ingestPassDigest, sha256(PASSWORD));
    assert.equal(c.deviceName, DEVICE);
    assert.equal(c.ownerEmail, "owner@example.test");
    assert.equal(c.accessTeam, TEAM);
    assert.equal(c.accessAud, AUD);
  });
  it("ignores unknown OTM_ keys", () => {
    const env = { ...validEnv(), OTM_FUTURE_THING: MARKER };
    assert.equal(loadConfig(env).ok, true);
  });
  it("accepts 16 trusted proxies", () => {
    const env = validEnv();
    env.OTM_TRUSTED_PROXIES = Array.from(
      { length: 16 },
      (_, i) => `10.0.0.${i + 1}`,
    ).join(",");
    assert.equal(loadConfig(env).ok, true);
  });
  it("accepts a 63-character label", () => {
    const env = validEnv();
    env.OTM_MCP_HOSTNAME = `${"a".repeat(63)}.example.test`;
    assert.equal(loadConfig(env).ok, true);
  });
});

describe("loadConfig: missing keys", () => {
  for (const key of KEYS) {
    it(`${key} missing`, () => {
      const env: Record<string, string | undefined> = validEnv();
      delete env[key];
      assert.equal(failKey(env), key);
    });
    it(`${key} empty`, () => {
      const env: Record<string, string | undefined> = validEnv();
      env[key] = "";
      assert.equal(failKey(env), key);
    });
  }
  it("reports the first failing key in table order", () => {
    assert.equal(failKey({}), "OTM_MCP_HOSTNAME");
    const env: Record<string, string | undefined> = validEnv();
    delete env.OTM_INGEST_PORT;
    delete env.OTM_STATE_DIR;
    assert.equal(failKey(env), "OTM_INGEST_PORT");
  });
});

describe("loadConfig: hostnames", () => {
  const bad: Array<[string, string]> = [
    ["IPv4 literal", "1.2.3.4"],
    ["port suffix", "mcp.example.test:443"],
    ["scheme", "https://mcp.example.test"],
    ["path", "mcp.example.test/x"],
    ["whitespace inside", "mcp .example.test"],
    ["leading space", " mcp.example.test"],
    ["trailing space", "mcp.example.test "],
    ["trailing dot", "mcp.example.test."],
    ["single label", "localhost"],
    ["64-character label", `${"a".repeat(64)}.example.test`],
    ["leading hyphen", "-a.example.test"],
    ["trailing hyphen", "a-.example.test"],
    ["empty label", "a..example.test"],
    ["underscore", "a_b.example.test"],
    ["non-ASCII", "müller.example.test"],
    ["over 253 characters", `${`${"a".repeat(60)}.`.repeat(5)}test`],
    ["all-digit last label", "mcp.example.123"],
  ];
  for (const [name, value] of bad) {
    for (const key of ["OTM_MCP_HOSTNAME", "OTM_INGEST_HOSTNAME"]) {
      it(`${key}: ${name}`, () => {
        const env = validEnv();
        env[key] = value;
        assert.equal(failKey(env), key);
      });
    }
  }
  it("a bad value is never echoed (marker value)", () => {
    const env = validEnv();
    env.OTM_MCP_HOSTNAME = `bad host ${MARKER}`;
    assert.equal(failKey(env), "OTM_MCP_HOSTNAME");
  });
  it("equal hostnames are reported on OTM_INGEST_HOSTNAME", () => {
    const env = validEnv();
    env.OTM_INGEST_HOSTNAME = env.OTM_MCP_HOSTNAME as string;
    assert.equal(failKey(env), "OTM_INGEST_HOSTNAME");
  });
  it("equal hostnames differing only in case collide", () => {
    const env = validEnv();
    env.OTM_INGEST_HOSTNAME = "MCP.example.test";
    assert.equal(failKey(env), "OTM_INGEST_HOSTNAME");
  });
  it("uppercase input is accepted and lowercased", () => {
    const env = validEnv();
    env.OTM_INGEST_HOSTNAME = "INGEST.Example.TEST";
    const r = loadConfig(env);
    assert.equal(r.ok && r.config.ingestHostname, "ingest.example.test");
  });
});

describe("loadConfig: listen address", () => {
  for (const value of [
    "[::1]",
    "fe80::1%eth0",
    "localhost",
    "1.2.3.4:80",
    `1.2.3.4${MARKER}`,
  ]) {
    it(`rejects ${value}`, () => {
      const env = validEnv();
      env.OTM_LISTEN_ADDRESS = value;
      assert.equal(failKey(env), "OTM_LISTEN_ADDRESS");
    });
  }
});

describe("loadConfig: ports", () => {
  const portKeys = ["OTM_MCP_PORT", "OTM_INGEST_PORT", "OTM_HEALTH_PORT"];
  const bad = ["abc", "0", "65536", "-1", "80.5", "8 0", "0x50", "", "+80"];
  for (const key of portKeys) {
    for (const value of bad) {
      it(`${key} rejects ${JSON.stringify(value)}`, () => {
        const env = validEnv();
        env[key] = value;
        assert.equal(failKey(env), key);
      });
    }
    it(`${key} rejects a marker value`, () => {
      const env = validEnv();
      env[key] = MARKER;
      assert.equal(failKey(env), key);
    });
    it(`${key} accepts 1 and 65535`, () => {
      for (const v of ["1", "65535"]) {
        const env = validEnv();
        env[key] = v;
        assert.equal(loadConfig(env).ok, true);
      }
    });
  }
  it("OTM_INGEST_PORT equal to the MCP port is reported on OTM_INGEST_PORT", () => {
    const env = validEnv();
    env.OTM_INGEST_PORT = env.OTM_MCP_PORT as string;
    assert.equal(failKey(env), "OTM_INGEST_PORT");
  });
  it("OTM_HEALTH_PORT equal to the MCP port is reported on OTM_HEALTH_PORT", () => {
    const env = validEnv();
    env.OTM_HEALTH_PORT = env.OTM_MCP_PORT as string;
    assert.equal(failKey(env), "OTM_HEALTH_PORT");
  });
  it("OTM_HEALTH_PORT equal to the ingest port is reported on OTM_HEALTH_PORT", () => {
    const env = validEnv();
    env.OTM_HEALTH_PORT = env.OTM_INGEST_PORT as string;
    assert.equal(failKey(env), "OTM_HEALTH_PORT");
  });
  it("a collision is reported on the later key even when the earlier is the culprit", () => {
    const env = validEnv();
    env.OTM_MCP_PORT = "9000";
    env.OTM_INGEST_PORT = "9000";
    env.OTM_HEALTH_PORT = "9000";
    assert.equal(failKey(env), "OTM_INGEST_PORT");
  });
});

describe("loadConfig: trusted proxies", () => {
  const cases: Array<[string, string]> = [
    ["empty", ""],
    ["empty entry in the middle", "1.2.3.4,,5.6.7.8"],
    ["trailing comma", "1.2.3.4,"],
    ["leading comma", ",1.2.3.4"],
    ["invalid entry", `1.2.3.4,${MARKER}`],
    ["space after comma", "1.2.3.4, 5.6.7.8"],
    ["zone id", "fe80::1%eth0"],
    ["bracketed", "[::1]"],
    [
      "17 entries",
      Array.from({ length: 17 }, (_, i) => `10.0.0.${i + 1}`).join(","),
    ],
  ];
  for (const [name, value] of cases) {
    it(name, () => {
      const env = validEnv();
      env.OTM_TRUSTED_PROXIES = value;
      assert.equal(failKey(env), "OTM_TRUSTED_PROXIES");
    });
  }
  it("normalizes mapped IPv6 entries", () => {
    const env = validEnv();
    env.OTM_TRUSTED_PROXIES = "::ffff:7f00:1";
    const r = loadConfig(env);
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual([...r.config.trustedProxies], ["127.0.0.1"]);
  });
});

describe("loadConfig: state dir", () => {
  it("rejects a relative path", () => {
    const env = validEnv();
    env.OTM_STATE_DIR = "relative/dir";
    assert.equal(failKey(env), "OTM_STATE_DIR");
  });
  it("rejects a missing directory", () => {
    const env = validEnv();
    env.OTM_STATE_DIR = path.join(stateDir, `missing-${MARKER}`);
    assert.equal(failKey(env), "OTM_STATE_DIR");
  });
  it("rejects a file", () => {
    const file = path.join(stateDir, "a-file");
    fs.writeFileSync(file, "x");
    const env = validEnv();
    env.OTM_STATE_DIR = file;
    assert.equal(failKey(env), "OTM_STATE_DIR");
  });
  it("rejects a directory that is not writable", (t) => {
    if (process.getuid?.() === 0) {
      t.skip("running as root: W_OK always passes");
      return;
    }
    const ro = fs.mkdtempSync(path.join(stateDir, "ro-"));
    fs.chmodSync(ro, 0o500);
    const env = validEnv();
    env.OTM_STATE_DIR = ro;
    try {
      assert.equal(failKey(env), "OTM_STATE_DIR");
    } finally {
      fs.chmodSync(ro, 0o700);
    }
  });
});

/** Writes `content` to a fresh file in the state dir and returns its path. */
function secretFile(content: string | Buffer): string {
  const dir = fs.mkdtempSync(path.join(stateDir, "sec-"));
  const file = path.join(dir, "secret");
  fs.writeFileSync(file, content);
  return file;
}

describe("loadConfig: ingest secret files", () => {
  const keys = ["OTM_INGEST_USERNAME_FILE", "OTM_INGEST_PASSWORD_FILE"];
  const good = (key: string) =>
    key === "OTM_INGEST_USERNAME_FILE" ? USERNAME : PASSWORD;

  for (const key of keys) {
    it(`${key}: a relative path fails`, () => {
      const env = validEnv();
      env[key] = "relative/secret";
      assert.equal(failKey(env), key);
    });
    it(`${key}: a missing file fails`, () => {
      const env = validEnv();
      env[key] = path.join(stateDir, `missing-${MARKER}`);
      assert.equal(failKey(env), key);
    });
    it(`${key}: a directory fails`, () => {
      const env = validEnv();
      env[key] = stateDir;
      assert.equal(failKey(env), key);
    });
    it(`${key}: a file over 1024 bytes fails`, () => {
      const env = validEnv();
      env[key] = secretFile(`${MARKER}${"a".repeat(1100)}`);
      assert.equal(failKey(env), key);
      env[key] = secretFile("a".repeat(1025));
      assert.equal(failKey(env), key);
      env[key] = secretFile("a".repeat(1024));
      assert.equal(failKey(env), key);
    });
    it(`${key}: an unreadable file fails`, (t) => {
      if (process.getuid?.() === 0) {
        t.skip("running as root: read access always passes");
        return;
      }
      const file = secretFile(good(key));
      fs.chmodSync(file, 0o000);
      const env = validEnv();
      env[key] = file;
      try {
        assert.equal(failKey(env), key);
      } finally {
        fs.chmodSync(file, 0o600);
      }
    });
    it(`${key}: one trailing LF or CRLF is trimmed, two are not`, () => {
      const env = validEnv();
      for (const tail of ["", "\n", "\r\n"]) {
        env[key] = secretFile(`${good(key)}${tail}`);
        const r = loadConfig(env);
        assert.equal(r.ok, true, JSON.stringify(tail));
      }
      for (const tail of ["\n\n", "\r\n\n", "\n\r\n", "\r"]) {
        env[key] = secretFile(`${good(key)}${tail}`);
        assert.equal(failKey(env), key, JSON.stringify(tail));
      }
    });
    it(`${key}: an empty file fails`, () => {
      const env = validEnv();
      env[key] = secretFile("\n");
      assert.equal(failKey(env), key);
    });
    it(`${key}: invalid UTF-8 fails`, () => {
      const env = validEnv();
      env[key] = secretFile(
        Buffer.concat([Buffer.from(good(key)), Buffer.from([0xff, 0xfe])]),
      );
      assert.equal(failKey(env), key);
    });
  }

  it("the username takes 1 to 64 characters of [A-Za-z0-9._-]", () => {
    const env = validEnv();
    for (const ok of ["a", "A.b_c-9", "a".repeat(64)]) {
      env.OTM_INGEST_USERNAME_FILE = secretFile(ok);
      assert.equal(loadConfig(env).ok, true, ok);
    }
    for (const bad of [
      "a".repeat(65),
      "has space",
      "a:b",
      "a/b",
      "ü",
      `bad-${MARKER}!`,
    ]) {
      env.OTM_INGEST_USERNAME_FILE = secretFile(bad);
      assert.equal(failKey(env), "OTM_INGEST_USERNAME_FILE", bad);
    }
  });

  it("the password takes 32 to 256 characters in 0x21-0x7E", () => {
    const env = validEnv();
    for (const ok of [
      "a".repeat(32),
      "a".repeat(256),
      `!~${"x".repeat(30)}`,
      `a:b${"c".repeat(40)}`,
    ]) {
      env.OTM_INGEST_PASSWORD_FILE = secretFile(ok);
      assert.equal(loadConfig(env).ok, true, `length ${ok.length}`);
    }
    for (const bad of [
      "a".repeat(31),
      "a".repeat(257),
      `${"a".repeat(31)} `,
      `${"a".repeat(31)}\t`,
      `${"a".repeat(31)}\x7f`,
      `${"a".repeat(31)}ü`,
      `${MARKER}${"a".repeat(10)}`,
    ]) {
      env.OTM_INGEST_PASSWORD_FILE = secretFile(bad);
      assert.equal(failKey(env), "OTM_INGEST_PASSWORD_FILE");
    }
  });

  it("a password equal to the username is reported on the password key", () => {
    const same = `${MARKER}-${"a".repeat(40)}`;
    const env = validEnv();
    env.OTM_INGEST_USERNAME_FILE = secretFile(same);
    env.OTM_INGEST_PASSWORD_FILE = secretFile(same);
    assert.equal(failKey(env), "OTM_INGEST_PASSWORD_FILE");
  });

  it("the username is checked before the password, both after the state dir", () => {
    const env = validEnv();
    env.OTM_INGEST_USERNAME_FILE = "relative";
    env.OTM_INGEST_PASSWORD_FILE = "relative";
    env.OTM_DEVICE_NAME = "bad name";
    assert.equal(failKey(env), "OTM_INGEST_USERNAME_FILE");
    env.OTM_INGEST_USERNAME_FILE = userFile;
    assert.equal(failKey(env), "OTM_INGEST_PASSWORD_FILE");
    env.OTM_INGEST_PASSWORD_FILE = passFile;
    assert.equal(failKey(env), "OTM_DEVICE_NAME");
    env.OTM_STATE_DIR = "relative";
    assert.equal(failKey(env), "OTM_STATE_DIR");
  });

  it("a valid Config, inspected and stringified, holds neither plaintext", () => {
    const r = loadConfig(validEnv());
    assert.ok(r.ok);
    if (!r.ok) return;
    for (const text of [
      util.inspect(r.config, { depth: 10, showHidden: true }),
      JSON.stringify(r.config),
      String(Object.values(r.config)),
    ]) {
      assert.ok(!text.includes(USERNAME), "username in output");
      assert.ok(!text.includes(PASSWORD), "password in output");
      assert.ok(!text.includes("MARKER"));
    }
    assert.deepEqual(Object.keys(r.config).sort(), [
      "accessAud",
      "accessTeam",
      "deviceName",
      "healthPort",
      "ingestHostname",
      "ingestPassDigest",
      "ingestPort",
      "ingestUserDigest",
      "listenAddress",
      "mcpHostname",
      "mcpPort",
      "ownerEmail",
      "stateDir",
      "trustedProxies",
    ]);
  });
});

describe("loadConfig: device name", () => {
  it("takes 1 to 64 characters of [A-Za-z0-9._-]", () => {
    const env = validEnv();
    for (const ok of ["i", "iPhone-15.pro_x", "a".repeat(64)]) {
      env.OTM_DEVICE_NAME = ok;
      const r = loadConfig(env);
      assert.ok(r.ok && r.config.deviceName === ok, ok);
    }
    for (const bad of [
      "a".repeat(65),
      "has space",
      "a/b",
      "a:b",
      "ü",
      `bad-${MARKER}!`,
      "a\n",
    ]) {
      env.OTM_DEVICE_NAME = bad;
      assert.equal(failKey(env), "OTM_DEVICE_NAME", bad);
    }
  });
});

describe("loadConfig: Access keys (AC1)", () => {
  function withKey(key: string, value: string): Record<string, string> {
    const env = validEnv();
    env[key] = value;
    return env;
  }

  it("the email is stored lowercased", () => {
    const r = loadConfig(withKey("OTM_OWNER_EMAIL", "A.B+c@Sub.Example.TEST"));
    assert.ok(r.ok && r.config.ownerEmail === "a.b+c@sub.example.test");
  });
  it("accepts the shortest and the longest email", () => {
    for (const ok of ["a@b", `${"a".repeat(240)}@example.test`]) {
      const r = loadConfig(withKey("OTM_OWNER_EMAIL", ok));
      assert.ok(r.ok, ok.slice(0, 20));
    }
    const edge = `${"a".repeat(254 - 2)}@b`;
    assert.equal(edge.length, 254);
    assert.ok(loadConfig(withKey("OTM_OWNER_EMAIL", edge)).ok);
  });
  it("rejects a bad email, naming the key only", () => {
    for (const bad of [
      "",
      "no-at-sign",
      "two@@example.test",
      "a@b@c",
      "@example.test",
      "owner@",
      "@",
      "a@",
      "ow ner@example.test",
      "owner@example.test ",
      " owner@example.test",
      "owner\t@example.test",
      "owner\n@example.test",
      "owner\u0000@example.test",
      "owner\u0085@example.test",
      "owner\u00a0@example.test",
      `${"a".repeat(255 - 2)}@b`,
      `x${MARKER}`,
    ]) {
      assert.equal(
        failKey(withKey("OTM_OWNER_EMAIL", bad)),
        "OTM_OWNER_EMAIL",
        JSON.stringify(bad),
      );
    }
  });
  it("rejects an email with any character outside printable ASCII", () => {
    for (const bad of [
      "lu\u212Ae@example.test",
      "luke@example.com".replace("k", "\u212A"),
      "lui@example.test".replace("i", "\u0130"),
      "owner@exampl\u00e9.test",
      "\u00f6wner@example.test",
      "owner@example.test\u200b",
      "owner\u3000@example.test",
      "owner\x7f@example.test",
    ]) {
      assert.equal(
        failKey(withKey("OTM_OWNER_EMAIL", bad)),
        "OTM_OWNER_EMAIL",
        JSON.stringify(bad),
      );
    }
  });
  it("rejects a bad team name", () => {
    for (const bad of [
      "",
      "Test-Team",
      "test.team",
      "test_team",
      "a".repeat(64),
      "team name",
      "team\n",
      "tëam",
      `x${MARKER}`,
    ]) {
      assert.equal(
        failKey(withKey("OTM_ACCESS_TEAM", bad)),
        "OTM_ACCESS_TEAM",
        JSON.stringify(bad),
      );
    }
    for (const ok of ["a", "a".repeat(63), "-", "0-9"]) {
      assert.ok(loadConfig(withKey("OTM_ACCESS_TEAM", ok)).ok, ok);
    }
  });
  it("rejects a bad AUD tag", () => {
    for (const bad of [
      "",
      "0".repeat(63),
      "0".repeat(65),
      "A".repeat(64),
      "g".repeat(64),
      `${"0".repeat(63)}\n`,
      `${"0".repeat(63)} `,
      `x${MARKER}`,
    ]) {
      assert.equal(
        failKey(withKey("OTM_ACCESS_AUD", bad)),
        "OTM_ACCESS_AUD",
        JSON.stringify(bad),
      );
    }
    assert.ok(loadConfig(withKey("OTM_ACCESS_AUD", "f".repeat(64))).ok);
  });
  it("is checked after the #3 keys and in the order email, team, AUD", () => {
    const env = validEnv();
    env.OTM_OWNER_EMAIL = "bad";
    env.OTM_ACCESS_TEAM = "BAD";
    env.OTM_ACCESS_AUD = "bad";
    env.OTM_DEVICE_NAME = "bad name";
    assert.equal(failKey(env), "OTM_DEVICE_NAME");
    env.OTM_DEVICE_NAME = DEVICE;
    assert.equal(failKey(env), "OTM_OWNER_EMAIL");
    env.OTM_OWNER_EMAIL = OWNER_EMAIL;
    assert.equal(failKey(env), "OTM_ACCESS_TEAM");
    env.OTM_ACCESS_TEAM = TEAM;
    assert.equal(failKey(env), "OTM_ACCESS_AUD");
  });
  it("a failure result carries the key name and neither the email nor the AUD", () => {
    const bad = loadConfig(withKey("OTM_ACCESS_AUD", `${AUD}0`));
    assert.deepEqual(bad, { ok: false, key: "OTM_ACCESS_AUD" });
    const worse = loadConfig(withKey("OTM_OWNER_EMAIL", `${OWNER_EMAIL}@x`));
    assert.deepEqual(worse, { ok: false, key: "OTM_OWNER_EMAIL" });
    for (const text of [JSON.stringify(bad), JSON.stringify(worse)]) {
      assert.ok(!text.includes(AUD));
      assert.ok(!text.toLowerCase().includes("owner@"));
    }
  });
});
