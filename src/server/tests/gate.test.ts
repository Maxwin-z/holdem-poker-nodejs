import { assert } from "chai";
import { describe } from "mocha";

import {
  GATE_CODE_TTL_MS,
  GATE_GRACE_MS,
  GateAttemptLimiter,
  GateCodeStore,
  GateDatabase,
  gateCookie,
  gateSecretEquals,
  gateState,
  generateGateCode,
  isGateAdmin,
  normalizeGateCode,
  parseCookies,
  signGateToken,
  verifyGateToken,
} from "../gate";

function memoryDatabase(): GateDatabase {
  const sqlite = require("node:sqlite") as {
    DatabaseSync: new (filename: string) => GateDatabase;
  };
  return new sqlite.DatabaseSync(":memory:");
}

const secret = "test-secret";
const now = 1_700_000_000_000;

describe("gate code", () => {
  it("is six characters with no look-alike glyphs", () => {
    for (let i = 0; i < 200; i++) {
      assert.match(generateGateCode(), /^[2-9A-HJKMNP-Z]{6}$/);
    }
  });

  it("skips bytes that would bias the alphabet", () => {
    // 255 and 248 fall outside the largest multiple of 31; 0 maps to "2".
    const bytes = [255, 248, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    assert.equal(
      generateGateCode(() => Uint8Array.from(bytes)),
      "222222"
    );
  });

  it("ignores case and whitespace when typed", () => {
    assert.equal(normalizeGateCode(" a7k 2qx\n"), "A7K2QX");
    assert.equal(normalizeGateCode(undefined), "");
    assert.equal(normalizeGateCode(123456), "");
  });

  it("never matches an empty secret", () => {
    assert.isFalse(gateSecretEquals("", ""));
    assert.isFalse(gateSecretEquals("abc", ""));
    assert.isTrue(gateSecretEquals("abc", "abc"));
    assert.isFalse(gateSecretEquals("abc", "abcd"));
  });
});

describe("gate token", () => {
  it("round-trips and rejects tampering", () => {
    const raw = signGateToken({ kind: "pass", exp: now + 1000 }, secret);
    assert.deepEqual(verifyGateToken(raw, secret), {
      kind: "pass",
      exp: now + 1000,
    });
    assert.isNull(verifyGateToken(raw, "other-secret"));
    assert.isNull(verifyGateToken(raw.replace("pass", "admin"), secret));
    assert.isNull(
      verifyGateToken(raw.replace(String(now + 1000), String(now + 9000)), secret)
    );
    assert.isNull(verifyGateToken(undefined, secret));
    assert.isNull(verifyGateToken("pass.1.", secret));
    assert.isNull(verifyGateToken(raw, ""));
  });

  it("moves from valid through grace to none", () => {
    const token = { kind: "pass" as const, exp: now };
    assert.equal(gateState(token, now - 1), "valid");
    assert.equal(gateState(token, now), "grace");
    assert.equal(gateState(token, now + GATE_GRACE_MS - 1), "grace");
    assert.equal(gateState(token, now + GATE_GRACE_MS), "none");
    assert.equal(gateState(null, now), "none");
  });

  it("keeps the two kinds apart", () => {
    const admin = { kind: "admin" as const, exp: now + 1000 };
    assert.equal(gateState(admin, now), "none");
    assert.isTrue(isGateAdmin(admin, now));
    assert.isFalse(isGateAdmin(admin, now + 1000));
    assert.isFalse(isGateAdmin({ kind: "pass", exp: now + 1000 }, now));
  });
});

describe("gate cookies", () => {
  it("parses a cookie header", () => {
    assert.deepEqual(parseCookies("ink=a.b.c; other=1"), {
      ink: "a.b.c",
      other: "1",
    });
    assert.deepEqual(parseCookies(null), {});
  });

  it("is HttpOnly and only Secure over https", () => {
    assert.equal(
      gateCookie("ink", "v", 90_500, true),
      "ink=v; Path=/; Max-Age=90; HttpOnly; SameSite=Lax; Secure"
    );
    assert.notInclude(gateCookie("ink", "v", 1000, false), "Secure");
    assert.include(gateCookie("ink", "", -5, false), "Max-Age=0");
  });
});

describe("gate code store", () => {
  it("has no code until one is cut", () => {
    const store = new GateCodeStore(memoryDatabase());
    assert.isNull(store.current());
    assert.isNull(store.match("ANYTHING", now));
  });

  it("admits the live code for 24 hours", () => {
    const store = new GateCodeStore(memoryDatabase());
    const code = store.rotate(now);
    assert.equal(code.expiresAt, now + GATE_CODE_TTL_MS);
    assert.deepEqual(store.match(code.code.toLowerCase(), now), code);
    assert.deepEqual(store.match(code.code, now + GATE_CODE_TTL_MS - 1), code);
    assert.isNull(store.match(code.code, now + GATE_CODE_TTL_MS));
    assert.isNull(store.match("WRONG1", now));
  });

  it("replaces the old code and restarts the clock", () => {
    const db = memoryDatabase();
    const store = new GateCodeStore(db);
    const first = store.rotate(now);
    const second = store.rotate(now + 5000);
    assert.equal(second.expiresAt, now + 5000 + GATE_CODE_TTL_MS);
    assert.isNull(store.match(first.code, now + 6000));
    // A fresh store over the same database sees the same code.
    assert.deepEqual(new GateCodeStore(db).current(), second);
  });
});

describe("gate attempt limiter", () => {
  it("blocks after too many failures and recovers", () => {
    const limiter = new GateAttemptLimiter(3, 1000);
    assert.isFalse(limiter.blocked("ip", now));
    limiter.fail("ip", now);
    limiter.fail("ip", now + 1);
    assert.isFalse(limiter.blocked("ip", now + 2));
    limiter.fail("ip", now + 2);
    assert.isTrue(limiter.blocked("ip", now + 3));
    assert.isFalse(limiter.blocked("other", now + 3));
    assert.isFalse(limiter.blocked("ip", now + 1002));
  });
});
