import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import type { GateState } from "../../shared/gate";

/**
 * Structurally identical to the analytics/replay database handle, so the
 * Cloudflare Durable Object adapter over `state.storage.sql` works here too.
 */
export type GateDatabase = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: any[]): any;
    get(...params: any[]): any;
    all(...params: any[]): any[];
  };
};

/** A code admits new visitors for this long after it is cut. */
export const GATE_CODE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * After the code runs out the app shell keeps loading for this long, so a
 * seated player whose phone reloads the tab is not thrown out mid-game.
 * Creating or joining a room is refused throughout.
 */
export const GATE_GRACE_MS = 12 * 60 * 60 * 1000;
export const GATE_ADMIN_TTL_MS = 60 * 60 * 1000;
export const GATE_CODE_LENGTH = 6;

/** No 0/O, 1/I/L: the code gets read out loud and typed on phones. */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export type GateTokenKind = "pass" | "admin";
export type GateToken = { kind: GateTokenKind; exp: number };
export type GateCode = { code: string; createdAt: number; expiresAt: number };

export function generateGateCode(
  random: (size: number) => Uint8Array = randomBytes
): string {
  // Rejection sampling: 248 is the largest multiple of 31 below 256, so
  // every symbol stays equally likely.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = "";
  while (code.length < GATE_CODE_LENGTH) {
    const bytes = random(GATE_CODE_LENGTH * 2);
    for (let i = 0; i < bytes.length && code.length < GATE_CODE_LENGTH; i++) {
      if (bytes[i] < limit) {
        code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
      }
    }
  }
  return code;
}

/** Codes are shared by voice and chat: ignore case and stray whitespace. */
export function normalizeGateCode(input: unknown): string {
  return typeof input === "string"
    ? input.replace(/\s+/g, "").toUpperCase()
    : "";
}

/** Constant-time comparison that also hides the length of `expected`. */
export function gateSecretEquals(input: string, expected: string): boolean {
  if (!input || !expected) {
    return false;
  }
  const key = randomBytes(32);
  const a = createHmac("sha256", key).update(input).digest();
  const b = createHmac("sha256", key).update(expected).digest();
  return timingSafeEqual(a, b);
}

function signature(body: string, secret: string): string {
  // The prefix keeps these apart from the session JWTs signed with the
  // same secret.
  return createHmac("sha256", secret).update(`gate\0${body}`).digest("hex");
}

export function signGateToken(token: GateToken, secret: string): string {
  const body = `${token.kind}.${Math.floor(token.exp)}`;
  return `${body}.${signature(body, secret)}`;
}

/** Checks the signature only; the caller decides what `exp` means. */
export function verifyGateToken(
  raw: string | undefined,
  secret: string
): GateToken | null {
  if (!raw || !secret) {
    return null;
  }
  const parts = raw.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const [kind, exp, sig] = parts;
  if (kind !== "pass" && kind !== "admin") {
    return null;
  }
  if (!/^\d{1,16}$/.test(exp)) {
    return null;
  }
  if (!gateSecretEquals(sig, signature(`${kind}.${exp}`, secret))) {
    return null;
  }
  return { kind, exp: Number(exp) };
}

export function gateState(
  token: GateToken | null,
  now: number
): Exclude<GateState, "open"> {
  if (!token || token.kind !== "pass") {
    return "none";
  }
  if (now < token.exp) {
    return "valid";
  }
  return now < token.exp + GATE_GRACE_MS ? "grace" : "none";
}

export function isGateAdmin(token: GateToken | null, now: number): boolean {
  return !!token && token.kind === "admin" && now < token.exp;
}

export function parseCookies(header: string | null | undefined) {
  const cookies: Record<string, string> = {};
  (header || "").split(";").forEach((part) => {
    const index = part.indexOf("=");
    if (index > 0) {
      cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
    }
  });
  return cookies;
}

export function gateCookie(
  name: string,
  value: string,
  maxAgeMs: number,
  secure: boolean
): string {
  const maxAge = Math.max(0, Math.floor(maxAgeMs / 1000));
  return (
    `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax` +
    (secure ? "; Secure" : "")
  );
}

/** The single code currently admitting visitors. */
export class GateCodeStore {
  constructor(private readonly db: GateDatabase) {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS gate_code (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        code TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`
    );
  }

  /** The stored code, expired or not; `null` before the first one is cut. */
  current(): GateCode | null {
    const row = this.db
      .prepare(
        "SELECT code, created_at, expires_at FROM gate_code WHERE id = 1"
      )
      .get();
    if (!row) {
      return null;
    }
    return {
      code: String(row.code),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
  }

  /** Replaces the code. Passes already handed out keep their own expiry. */
  rotate(now: number): GateCode {
    const next = {
      code: generateGateCode(),
      createdAt: now,
      expiresAt: now + GATE_CODE_TTL_MS,
    };
    this.db
      .prepare(
        `INSERT INTO gate_code (id, code, created_at, expires_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           code = excluded.code,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`
      )
      .run(next.code, next.createdAt, next.expiresAt);
    return next;
  }

  /** Whether `input` is the live code; returns it so the pass can copy its expiry. */
  match(input: unknown, now: number): GateCode | null {
    const current = this.current();
    if (!current || now >= current.expiresAt) {
      return null;
    }
    return gateSecretEquals(normalizeGateCode(input), current.code)
      ? current
      : null;
  }
}

/**
 * Per-visitor cap on wrong guesses. In-memory on purpose: losing the counts
 * on a restart costs an attacker nothing worth having against 31^6 codes.
 */
export class GateAttemptLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly maxFailures = 8,
    private readonly windowMs = 10 * 60 * 1000
  ) {}

  blocked(key: string, now: number): boolean {
    return this.recent(key, now).length >= this.maxFailures;
  }

  fail(key: string, now: number) {
    const recent = this.recent(key, now);
    recent.push(now);
    this.failures.set(key, recent);
    if (this.failures.size > 5000) {
      this.prune(now);
    }
  }

  private recent(key: string, now: number): number[] {
    return (this.failures.get(key) || []).filter(
      (at) => now - at < this.windowMs
    );
  }

  private prune(now: number) {
    Array.from(this.failures.keys()).forEach((key) => {
      if (this.recent(key, now).length === 0) {
        this.failures.delete(key);
      }
    });
  }
}
