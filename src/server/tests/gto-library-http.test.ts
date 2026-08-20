import { assert } from "chai";
import { spawn, ChildProcessWithoutNullStreams } from "child_process";
import * as path from "path";
import * as fs from "fs";
import { HttpLibraryClient } from "../gto-library/http-client";
import { LibraryStrategyProvider } from "../gto-library/provider";
import { getLibraryTelemetry, resetLibraryTelemetry } from "../gto-library/telemetry";
import type { BotStrategyRequest } from "../bot/types";

const LIB = process.env.GTO_LIBRARY_DIR || "/Volumes/mxSSD/gto-library/v1-gz";
const PIPELINE =
  process.env.GTO_PIPELINE_SCRIPTS ||
  path.join(
    process.env.HOME || "",
    "workspace/gto-trainer/.claude/worktrees/preflop-coverage-measurement-6b657b/pipeline/scripts"
  );
const SECRET = "test-secret-that-is-long-enough-0123456789";
const PORT = 5399;

const RANKS = "__23456789TJQKA";
const cards = (combo: string) =>
  [combo.slice(0, 2), combo.slice(2)].map((c) => ({
    num: RANKS.indexOf(c[0]),
    suit: c[1],
  }));

/**
 * The deployed game reaches the library over HTTPS, not over a pipe — a Worker
 * has no subprocess to spawn. This exercises that path against the real Python
 * service: signing, the wire format, and the suit permutation that the whole
 * sidecar exists to get right.
 */
describe("gto-library over http (requires the mounted library)", function (this: Mocha.Suite) {
  this.timeout(60000);
  let proc: ChildProcessWithoutNullStreams | null = null;
  let available = false;

  before(async () => {
    if (!fs.existsSync(LIB) || !fs.existsSync(PIPELINE)) return;
    proc = spawn(
      process.env.GTO_PYTHON || "python3",
      [
        path.join(process.cwd(), "src/server/gto-library/serve.py"),
        "--lib", LIB,
        "--pipeline-scripts", PIPELINE,
        "--port", String(PORT),
      ],
      { env: { ...process.env, GTO_LIBRARY_SECRET: SECRET } }
    );
    proc.stderr.on("data", (c) => {
      const text = String(c).trim();
      if (text) console.warn("[serve.py]", text);
    });
    // Startup reads one tree per scenario, so wait for it to answer rather
    // than for a fixed delay.
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/health`);
        if (res.ok) { available = true; break; }
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  });

  after(() => {
    if (proc) proc.kill();
  });

  beforeEach(() => resetLibraryTelemetry());

  const client = () => new HttpLibraryClient(`http://127.0.0.1:${PORT}`, SECRET);

  it("answers a signed query, permuting the hand with the flop", async function (this: Mocha.Context) {
    if (!available) return this.skip();
    // KhQh4h with Ah2h is the nut flush draw. Querying the canonical face
    // without applying the same permutation returns 100% check — a wrong
    // answer that raises no error. This is the regression that pins it.
    const response = await client().query({
      flop: "KhQh4h", scenario: "S1", hand: "Ah2h", history: [],
    });
    assert.isTrue(response.ok, JSON.stringify(response));
    assert.equal(response.canon_flop, "KcQc4c");
    assert.equal(response.query_hand, "Ac2c");
    assert.deepEqual(response.actions, ["Check", "Bet(33)", "Bet(75)"]);
    assert.closeTo(response.freqs![0], 0.85, 0.02);
    assert.isAbove(response.freqs![2], 0.10, "the flush draw bets big some of the time");
  });

  it("rejects a wrong signature and a stale timestamp", async function (this: Mocha.Context) {
    if (!available) return this.skip();
    const wrong = new HttpLibraryClient(`http://127.0.0.1:${PORT}`, "x".repeat(40));
    const response = await wrong.query({ flop: "KhQh4h", scenario: "S1", hand: "Ah2h", history: [] });
    assert.isFalse(response.ok);
    assert.match(response.error || "", /http 401/);

    const body = JSON.stringify({ id: 1, op: "ping" });
    const stale = Math.floor(Date.now() / 1000) - 400;
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(SECRET),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const mac = await crypto.subtle.sign(
      "HMAC", key, new TextEncoder().encode(`${stale}\n${body}`)
    );
    const sig = Array.from(new Uint8Array(mac))
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    const res = await fetch(`http://127.0.0.1:${PORT}/q`, {
      method: "POST", body,
      headers: { "Content-Type": "application/json", "X-Gto-Ts": String(stale), "X-Gto-Sig": sig },
    });
    assert.equal(res.status, 401, "a valid signature on an old timestamp must still be refused");
  });

  it("serves a bot decision through the provider, same as the local sidecar would", async function (this: Mocha.Context) {
    if (!available) return this.skip();
    const tokens = ["sb", "bb"];
    const players: BotStrategyRequest["players"] = {};
    tokens.forEach((token) => {
      players[token] = {
        bet: 0, totalBets: 50, stack: 2000, isFolded: false, isAllIn: false,
        hands: cards(token === "bb" ? "Ah2h" : "KsJs"),
      };
    });
    const provider = new LibraryStrategyProvider(client());
    const result = await provider.decide({
      round: 1,
      sortedUsers: tokens,
      players,
      boardCards: [...cards("KhQh"), ...cards("4h4h").slice(0, 1)],
      bbChips: 20,
      actingToken: "bb",
      raiseCount: 1,
      minimumRaiseTo: 20,
      actionHistory: [
        { round: 0, type: "raise", token: "sb", amount: 50 },
        { round: 0, type: "call", token: "bb", amount: 50 },
      ],
      heroPositionLabel: "BB",
      style: "standard",
    });

    assert.ok(result, "the provider should return a strategy");
    assert.match(result!.source, /^gto-library-v1:S1/);
    assert.equal(getLibraryTelemetry().totalHits, 1);
    assert.equal((result!.advice as any).trust, "solved");
  });
});

/**
 * The failure this file exists to catch: when the library cannot be reached at
 * all, the provider falls back silently and every counter stays at zero — which
 * looks exactly like "the gate rejected every spot". One of those is a broken
 * deployment and the other is normal operation, so they must not be confused.
 */
describe("gto-library over http · unreachable", function (this: Mocha.Suite) {
  this.timeout(20000);

  it("names the failure instead of falling back silently", async () => {
    resetLibraryTelemetry();
    // Nothing is listening on this port.
    const provider = new LibraryStrategyProvider(
      new HttpLibraryClient("http://127.0.0.1:5987", "x".repeat(40), 800)
    );
    const players: BotStrategyRequest["players"] = {
      sb: { bet: 0, totalBets: 50, stack: 2000, isFolded: false, isAllIn: false, hands: cards("KsJs") },
      bb: { bet: 0, totalBets: 50, stack: 2000, isFolded: false, isAllIn: false, hands: cards("Ah2h") },
    };
    const result = await provider.decide({
      round: 1, sortedUsers: ["sb", "bb"], players,
      boardCards: [...cards("KhQh"), ...cards("4h4h").slice(0, 1)],
      bbChips: 20, actingToken: "bb", raiseCount: 1, minimumRaiseTo: 20,
      actionHistory: [
        { round: 0, type: "raise", token: "sb", amount: 50 },
        { round: 0, type: "call", token: "bb", amount: 50 },
      ],
      heroPositionLabel: "BB", style: "standard",
    });

    // The table keeps playing — that part was always fine.
    assert.ok(result, "an unreachable library must still yield a heuristic decision");
    assert.notMatch(result!.source, /gto-library/);
    // …but the reason is now on the record.
    const telemetry = getLibraryTelemetry();
    assert.equal(telemetry.totalHits, 0);
    assert.isAbove(
      telemetry.queryFailures["library-unreachable"] || 0,
      0,
      `the unreachable library should be counted: ${JSON.stringify(telemetry.queryFailures)}`
    );
  });
});
