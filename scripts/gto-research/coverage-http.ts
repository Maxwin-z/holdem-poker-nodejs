/**
 * Copy of src/server/tests/gto-library-coverage.ts that talks to the hosted library over
 * HTTP, so the takeover rate can be measured with the SPR/stack bands set by env vars
 * (GTO_SPR_TOLERANCE / GTO_STACK_TOLERANCE, read by scenario.ts at load).
 *
 *   TS_NODE_TRANSPILE_ONLY=1 GTO_SPR_TOLERANCE=0.45 GTO_STACK_TOLERANCE=0.5 \
 *     npx ts-node coverage-http.ts 200 cash|drill|both
 */
import { addBot, createRoom, createUser, roomMap, startGame, userMap } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/service";
import type { Game } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/service/Room";
import { HttpLibraryClient } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/gto-library/http-client";
import { LibraryStrategyProvider } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/gto-library/provider";
import { WasmRiverResolver } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/gto-library/river-resolver";
import { setBotStrategyProvider } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/bot/strategy-registry";
import { getLibraryTelemetry, resetLibraryTelemetry } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/gto-library/telemetry";

const HANDS = Number(process.argv[2] || 120);
const MODE = process.argv[3] || "both";
const SMALL_BLIND = 10;
const BUY_IN = SMALL_BLIND * 200; // 100bb
const tick = () => new Promise((r) => setImmediate(r));

function silenceTable() {
  const original = console.log;
  console.log = () => {};
  return () => { console.log = original; };
}
function compressTimers() {
  const original = global.setTimeout;
  (global as any).setTimeout = (fn: any, d?: number, ...a: any[]) => original(fn, Math.max(0, Math.floor((d || 0) * Number(process.env.TIMER_SCALE || 0.05))), ...a);
  return () => { (global as any).setTimeout = original; };
}

interface Coverage { hands: number; decisions: number; postflopDecisions: number; hits: number; misses: Record<string, number>; failures: Record<string, number>; finalStacksBb: number[]; }

async function run(fixedDepth: boolean): Promise<Coverage> {
  Object.keys(userMap).forEach((k) => delete userMap[k]);
  Object.keys(roomMap).forEach((k) => delete roomMap[k]);
  resetLibraryTelemetry();
  const unsilence = silenceTable();
  const owner = createUser("coverage", "Coverage", "");
  const room = createRoom(owner.token, SMALL_BLIND, BUY_IN);
  owner.isBot = true; owner.isReady = true; owner.botEngine = "gto";
  // BOTS=1 就是单挑桌（房主 + 1 个机器人）；默认 6 人桌
  for (let i = 0; i < Number(process.env.BOTS || 5); i += 1) addBot(owner.token, "standard", "gto");
  room.fixedDepth = fixedDepth;
  startGame(owner.token);
  const restore = compressTimers();
  let hands = 0, guard = 0;
  while (hands < HANDS && guard < HANDS * 5000) {
    guard += 1;
    const game: Game = room.game;
    if (!game) break;
    const acting = game.sortedUsers.find((t) => userMap[t].isActing);
    if (acting && userMap[acting].isBot && !game.isSettling) {
      clearTimeout(game.botActionTimer);
      try { await game.performBotAction(acting); } catch { break; }
      continue;
    }
    const before = hands;
    await tick();
    if (game.isSettling && game.nextGameTime > 0) {
      const pot = game.sortedUsers.reduce((s, t) => s + (userMap[t]?.totalBets || 0), 0);
      if (pot > 0) {
        hands += 1;
        while (room.game === game && game.isSettling && hands === before + 1) { await tick(); if (!game.isSettling) break; }
      }
    }
  }
  restore(); unsilence();
  const t = getLibraryTelemetry();
  const decisions = t.totalHits + t.totalMisses + t.totalQueryFailures;
  return { hands, decisions, postflopDecisions: decisions - (t.missesByReason.preflop || 0), hits: t.totalHits, misses: { ...t.missesByReason }, failures: { ...t.queryFailures }, finalStacksBb: room.users.map((tk) => userMap[tk].stack / (SMALL_BLIND * 2)) };
}

function report(label: string, c: Coverage) {
  const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(1)}%` : "-");
  console.log(`\n=== ${label} | SPR band ±${process.env.GTO_SPR_TOLERANCE || "0.1"} stack band ±${process.env.GTO_STACK_TOLERANCE || "0.15"} ===`);
  console.log(`  hands ${c.hands}  decisions ${c.decisions}  postflop ${c.postflopDecisions}  served ${c.hits}  (all ${pct(c.hits, c.decisions)} / postflop ${pct(c.hits, c.postflopDecisions)})`);
  console.log(`  river resolved ${getLibraryTelemetry().riverResolvedHits}, epsilon hands ${getLibraryTelemetry().riverEpsilonHands}, river solve p50 ${getLibraryTelemetry().riverSolveMs.length ? [...getLibraryTelemetry().riverSolveMs].sort((a,b)=>a-b)[Math.floor(getLibraryTelemetry().riverSolveMs.length/2)] : "-"}ms max ${Math.max(0, ...getLibraryTelemetry().riverSolveMs)}ms`);
  console.log("  misses: " + Object.entries(c.misses).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r}=${n}`).join("  "));
  const f = Object.entries(c.failures).sort((a, b) => b[1] - a[1]);
  if (f.length) console.log("  failures: " + f.map(([r, n]) => `${r}=${n}`).join("  "));
  console.log(`  final stacks(bb) ${c.finalStacksBb.map((s) => s.toFixed(0)).join(" / ")}`);
}

async function main() {
  (process.env as Record<string, string>).NODE_ENV = "test";
  const client = new HttpLibraryClient(process.env.GTO_LIBRARY_URL!, process.env.GTO_LIBRARY_SECRET!);
  if ((await client.meta("S1")) === null) { console.error("library unreachable"); process.exit(1); }
  setBotStrategyProvider(new LibraryStrategyProvider(client, undefined, undefined, process.env.GTO_RIVER_RESOLVE === "0" ? null : new WasmRiverResolver()));
  if (MODE === "cash" || MODE === "both") report(`cash (stacks carry over) ${HANDS} hands`, await run(false));
  if (MODE === "drill" || MODE === "both") report(`drill (reset each hand) ${HANDS} hands`, await run(true));
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
