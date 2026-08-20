/**
 * Six-max team match: three library bots against three incumbent bots.
 *
 * Two modes, because they answer different questions.
 *
 *   free    A normal continuous table — blinds rotate, stacks carry over,
 *           short bots rebuy. This is the game as it is actually played, and
 *           it is what the request asks for. Its weakness is precision: a
 *           six-max player's results swing about 90bb per 100 hands, so a few
 *           hundred hands cannot separate two strategies from luck.
 *
 *   mirror  The same six seats and the same engines, but each deal is played
 *           twice with the two engine groups exchanging seats, from the same
 *           seeded deck. Whatever the cards did, they did to both engines, so
 *           the paired difference isolates the strategies. Stacks are pinned
 *           each deal to keep the two halves comparable.
 *
 * Run: npx ts-node src/server/tests/gto-library-6max-match.ts free 100 3
 *      npx ts-node src/server/tests/gto-library-6max-match.ts mirror 1500
 */
import { addBot, createRoom, createUser, roomMap, startGame, userMap } from "../service";
import type { Game } from "../service/Room";
import { CurrentGtoStrategyProvider } from "../bot/gto-strategy-provider";
import { setBotStrategyProvider } from "../bot/strategy-registry";
import type { BotStrategyProvider, BotStrategyRequest, BotStrategyResult } from "../bot/types";
import { getGtoLibraryClient, resetGtoLibraryClient } from "../gto-library/client";
import { LibraryStrategyProvider } from "../gto-library/provider";
import { getLibraryTelemetry, resetLibraryTelemetry } from "../gto-library/telemetry";

const MODE = (process.argv[2] || "free") as "free" | "mirror";
const COUNT = Number(process.argv[3] || (MODE === "free" ? 100 : 1500));
const ROUNDS = Number(process.argv[4] || 3);
/**
 * Free mode lets stacks drift, the way a cash table does.
 *
 * Redealing at a fixed depth changes coverage completely — with stacks drifting
 * the depth gate refuses nearly everything (0 of 228 postflop decisions over 60
 * hands, against 19 of 230 pinned). That question is answered by mirror mode,
 * which pins every deal to 100bb *and* controls for card luck. A pinned variant
 * of this continuous loop was tried and removed: it span without completing a
 * hand, and a few hundred continuous hands cannot separate two strategies anyway.
 */
const SMALL_BLIND = 10;
const BB = SMALL_BLIND * 2;
const BUY_IN = SMALL_BLIND * 200; // 100bb


/**
 * The table narrates every action, board and bot decision to stdout. Over
 * thousands of hands that dominates the run — the 9000-pair match wrote 247MB
 * of it, against roughly 6% of the wall clock spent on the library's own cold
 * tree loads. Silence it during play, keep a handle for the summary.
 */
const say = console.log.bind(console);
function silenceTable() {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const noop = () => {};
  console.log = noop;
  console.warn = noop;
  console.error = noop;
  return () => {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  };
}

// ------------------------------------------------------------------ plumbing

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const realRandom = Math.random;
const seedRandom = (seed: number) => {
  (Math as any).random = mulberry32(seed);
};
const restoreRandom = () => {
  (Math as any).random = realRandom;
};

/**
 * Timers are frozen in mirror mode: a library query costs real wall-clock time
 * (a cold tree is ~40ms), so any live timer can fire in the half that queried
 * and not in the other, and the pair stops being a pair. Free mode needs the
 * table to advance itself, so there they are merely compressed.
 */
function controlTimers(freeze: boolean) {
  const originalSet = global.setTimeout;
  const originalClear = global.clearTimeout;
  if (freeze) {
    let handle = 0;
    (global as any).setTimeout = () => ({ id: ++handle, unref() {}, ref() {} });
    (global as any).clearTimeout = () => {};
  } else {
    (global as any).setTimeout = (fn: any, d?: number, ...a: any[]) =>
      originalSet(fn, Math.max(0, Math.floor((d || 0) * 0.002)), ...a);
  }
  return () => {
    (global as any).setTimeout = originalSet;
    (global as any).clearTimeout = originalClear;
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

class SeatRoutingProvider implements BotStrategyProvider {
  readonly id = "seat-routing";
  constructor(
    private readonly byToken: Record<string, BotStrategyProvider>,
    private readonly fallback: BotStrategyProvider
  ) {}
  decide(request: BotStrategyRequest) {
    return (this.byToken[request.actingToken] || this.fallback).decide(request);
  }
}

function resetWorld() {
  Object.keys(userMap).forEach((key) => delete userMap[key]);
  Object.keys(roomMap).forEach((key) => delete roomMap[key]);
}

/** Six bots at one table; engines alternate so neither group owns a position. */
function seatTable() {
  const owner = createUser(`t-${Math.floor(realRandom() * 1e9)}`, "Owner", "");
  const room = createRoom(owner.token, SMALL_BLIND, BUY_IN);
  owner.isBot = true;
  owner.isReady = true;
  for (let i = 0; i < 5; i += 1) addBot(owner.token, "standard");
  return room;
}

/** Net profit in big blinds, counting rebuys as money paid in. */
function profitBb(room: ReturnType<typeof createRoom>, token: string): number {
  const user = userMap[token];
  const record = room.chipsRecords.find((r) => r.id === user.chipsRecordID);
  if (!record) return 0;
  return (record.chips - record.buyIn) / BB;
}

// ------------------------------------------------------------------- free

async function runFreeSession(seed: number, hands: number) {
  resetWorld();
  seedRandom(seed);
  const room = seatTable();
  const tokens = [...room.users];
  // Alternate: seats 0/2/4 to the library, 1/3/5 to the incumbent.
  const incumbent = new CurrentGtoStrategyProvider();
  const library = new LibraryStrategyProvider(getGtoLibraryClient(), incumbent, false);
  const libraryTokens = tokens.filter((_, i) => i % 2 === 0);
  const routing: Record<string, BotStrategyProvider> = {};
  tokens.forEach((token, i) => {
    routing[token] = i % 2 === 0 ? library : incumbent;
  });
  setBotStrategyProvider(new SeatRoutingProvider(routing, incumbent));

  startGame(tokens[0]);

  let played = 0;
  let guard = 0;
  while (played < hands && guard < hands * 6000) {
    guard += 1;
    const game: Game = room.game;
    if (!game) break;
    const acting = game.sortedUsers.find((t) => userMap[t].isActing);
    if (acting && userMap[acting].isBot && !game.isSettling) {
      clearTimeout(game.botActionTimer);
      try {
        await game.performBotAction(acting);
      } catch {
        break;
      }
      continue;
    }
    const before = played;
    await tick();
    if (game.isSettling && game.nextGameTime > 0) {
      const pot = game.sortedUsers.reduce((s, t) => s + (userMap[t]?.totalBets || 0), 0);
      if (pot > 0) {
        played += 1;
        while (room.game === game && game.isSettling && played === before + 1) {
          await tick();
          if (!game.isSettling) break;
        }
      }
    }
  }

  const libraryBb = libraryTokens.reduce((sum, t) => sum + profitBb(room, t), 0);
  const incumbentBb = tokens
    .filter((t) => !libraryTokens.includes(t))
    .reduce((sum, t) => sum + profitBb(room, t), 0);
  return { played, libraryBb, incumbentBb };
}


/**
 * Advance the hand when nobody has an action pending.
 *
 * Timers are frozen, so the table cannot deal its own turn and river: those
 * transitions are scheduled behind setTimeout. Driving them by hand is what
 * makes this a full hand rather than flop betting followed by an immediate
 * three-card showdown.
 */
function advanceStreet(game: Game): boolean {
  if (game.isSettling) return false;
  // An all-in runout asks the table how many times to deal. Nobody is left to
  // answer with timers frozen, so answer once on everyone's behalf.
  game.sortedUsers.forEach((token) => {
    if (userMap[token] && !userMap[token].settleTimes) userMap[token].settleTimes = 1;
  });
  try {
    game.nextRound();
  } catch {
    return false;
  }
  return true;
}

// ----------------------------------------------------------------- mirror

/**
 * One deal, with the library holding the nominated seat group. Returns that
 * group's profit so the caller can compare it against the other assignment.
 */
async function playMirrorDeal(seed: number, libraryOnEven: boolean): Promise<number | null> {
  resetWorld();
  seedRandom(seed);
  const room = seatTable();
  const tokens = [...room.users];
  const incumbent = new CurrentGtoStrategyProvider();
  const library = new LibraryStrategyProvider(getGtoLibraryClient(), incumbent, false);
  const routing: Record<string, BotStrategyProvider> = {};
  tokens.forEach((token, i) => {
    const even = i % 2 === 0;
    routing[token] = even === libraryOnEven ? library : incumbent;
  });
  setBotStrategyProvider(new SeatRoutingProvider(routing, incumbent));

  startGame(tokens[0]);
  const game: Game = room.game;
  if (!game || game.sortedUsers.length !== 6) return null;
  game.sortedUsers.forEach((t) => {
    userMap[t].stack = BUY_IN;
  });

  for (let guard = 0; guard < 300 && !game.isSettling; guard += 1) {
    const acting = game.sortedUsers.find((t) => userMap[t].isActing);
    if (acting) {
      try {
        await game.performBotAction(acting);
      } catch {
        return null;
      }
      continue;
    }
    if (!advanceStreet(game)) break;
  }
  if (!game.isSettling) game.settle();

  // Always report the even seats, whichever engine held them: the paired
  // difference is then (that group under the library) minus (under the
  // incumbent), which is exactly zero when the engines are identical.
  const evenTokens = tokens.filter((_, i) => i % 2 === 0);
  return evenTokens.reduce((sum, t) => sum + (userMap[t].stack - BUY_IN) / BB, 0);
}

// -------------------------------------------------------------- statistics

function stats(diffs: number[]) {
  const n = diffs.length;
  if (n === 0) return null;
  const mean = diffs.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? diffs.reduce((s, d) => s + (d - mean) ** 2, 0) / (n - 1) : 0;
  return { n, mean, se: Math.sqrt(variance / n), sd: Math.sqrt(variance) };
}

async function main() {
  (process.env as Record<string, string>).NODE_ENV = "test";
  process.env.GTO_ALLOW_POSITIONAL_BORROW = "1";
  if (!(await getGtoLibraryClient().meta("S1"))) {
    console.error("策略库不可用");
    process.exit(1);
  }

  const unsilence = silenceTable();
  if (MODE === "free") {
    const restore = controlTimers(false);
    say(
      `\n六人桌 3 对 3：座位 0/2/4 = GTO 库，1/3/5 = 现网模型\n` +
        `${ROUNDS} 轮 × 每轮 ${COUNT} 手，盲注 ${SMALL_BLIND}/${BB}，买入 100bb，筹码连续累计\n`
    );
    const perRound: number[] = [];
    for (let r = 0; r < ROUNDS; r += 1) {
      resetLibraryTelemetry();
      const result = await runFreeSession(20_250_817 + r * 104_729, COUNT);
      const telemetry = getLibraryTelemetry();
      const decisions = telemetry.totalHits + telemetry.totalMisses + telemetry.totalQueryFailures;
      // Three library seats each play every hand.
      const per100 = (result.libraryBb / (result.played * 3)) * 100;
      perRound.push(per100);
      say(
        `  第 ${r + 1} 轮  ${String(result.played).padStart(3)} 手  ` +
          `GTO ${result.libraryBb >= 0 ? "+" : ""}${result.libraryBb.toFixed(1)}bb  ` +
          `现网 ${result.incumbentBb >= 0 ? "+" : ""}${result.incumbentBb.toFixed(1)}bb  ` +
          `→ GTO ${per100 >= 0 ? "+" : ""}${per100.toFixed(1)} bb/100  ` +
          `[零和校验 ${Math.abs(result.libraryBb + result.incumbentBb) < 0.01 ? "✅" : "❌"}]  ` +
          `库接管 ${telemetry.totalHits}/${decisions} 个翻后决策`
      );
      say(
        `           未命中原因 ${JSON.stringify(telemetry.missesByReason)}` +
          (telemetry.totalQueryFailures
            ? `  查询失败 ${JSON.stringify(telemetry.queryFailures)}`
            : "")
      );
    }
    const s = stats(perRound)!;
    say(
      `\n  三轮平均 ${s.mean >= 0 ? "+" : ""}${s.mean.toFixed(1)} bb/100，轮间标准差 ${s.sd.toFixed(1)}`
    );
    // A six-max player's results swing about 90bb/100; three seats over N hands
    // gives this much room for luck alone.
    const swing = 90 / Math.sqrt((COUNT * ROUNDS * 3) / 100);
    say(
      `  ⚠️ 这个样本量（${COUNT * ROUNDS} 手 × 3 座 = ${COUNT * ROUNDS * 3} 人次）的\n` +
        `     纯运气波动就有约 ±${(1.96 * swing).toFixed(0)} bb/100 —— 比任何真实差距都大。\n` +
        `     要在这个量级上读出胜负，需要约 2 万手。用 mirror 模式看真实差距。`
    );
    restore();
  } else {
    const restore = controlTimers(true);
    say(
      `\n六人桌 3 对 3（镜像配对）：同一副牌打两遍，两组引擎交换座位\n` +
        `${COUNT} 对牌，筹码每手钉回 100bb\n`
    );
    const diffs: number[] = [];
    let discarded = 0;
    for (let i = 0; i < COUNT; i += 1) {
      const seed = 4_242_424 + i * 7919;
      resetLibraryTelemetry();
      const withLibrary = await playMirrorDeal(seed, true);
      resetLibraryTelemetry();
      const withIncumbent = await playMirrorDeal(seed, false);
      if (withLibrary === null || withIncumbent === null) {
        discarded += 1;
        continue;
      }
      diffs.push(withLibrary - withIncumbent);
      if ((i + 1) % 250 === 0) process.stdout.write(`    ...${i + 1}/${COUNT} 对\n`);
    }
    const s = stats(diffs)!;
    // Three seats share the group result, so divide to get a per-player rate.
    const per100 = (s.mean / 3) * 100;
    const ci = ((1.96 * s.se) / 3) * 100;
    const zero = diffs.filter((d) => d === 0).length;
    say(`\n结果（正数 = GTO 库赢现网模型）:\n`);
    say(
      `  配对差值   n=${s.n}  ${per100 >= 0 ? "+" : ""}${per100.toFixed(2)} bb/100  ` +
        `95% CI [${(per100 - ci).toFixed(2)}, ${(per100 + ci).toFixed(2)}]` +
        (per100 - ci > 0 ? "  ← 显著为正" : per100 + ci < 0 ? "  ← 显著为负" : "  ← 跨 0，不显著")
    );
    say(
      `  完全相同的牌对: ${zero}/${s.n} (${((zero / s.n) * 100).toFixed(1)}%)  ` +
        `—— 库没出手或出手未改变结果，配对精确抵消`
    );
    say(`  丢弃 ${discarded} 对\n`);
    restore();
  }

  unsilence();
  restoreRandom();
  resetGtoLibraryClient();
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
