/**
 * 接管率：一张自然的六人桌上，库到底服务了多少个决策点？
 *
 * 覆盖率链条上的每一环都单独量过了（同形率、范围重合度、SPR 容差），但把它们
 * 乘起来得到的是**上限**，不是实际值。这里量实际值，而且是端到端量的 —— 数的是
 * 闸门自己记的命中与拒绝，不是另写一份判定逻辑去推算。
 *
 * 跑两遍，唯一的差别是筹码模式：
 *   现金桌  —— 筹码累计，赢家越叠越高
 *   陪练桌  —— 每手重置回买入深度（room.fixedDepth）
 *
 * 用法：npx ts-node src/server/tests/gto-library-coverage.ts [手数]
 */
import { addBot, createRoom, createUser, roomMap, startGame, userMap } from "../service";
import type { Game } from "../service/Room";
import { getGtoLibraryClient, resetGtoLibraryClient } from "../gto-library/client";
import { LibraryStrategyProvider } from "../gto-library/provider";
import { setBotStrategyProvider } from "../bot/strategy-registry";
import { getLibraryTelemetry, resetLibraryTelemetry } from "../gto-library/telemetry";

const HANDS = Number(process.argv[2] || 120);
const SMALL_BLIND = 10;
const BUY_IN = SMALL_BLIND * 200; // 100bb

const tick = () => new Promise((r) => setImmediate(r));

/** 每手牌都会打印整张牌桌，几百手下来报告本身就被冲没了。 */
function silenceTable() {
  const original = console.log;
  console.log = () => {};
  return () => {
    console.log = original;
  };
}

/** 机器人思考时间在这里只是等待，压掉它就是压掉整个跑批的墙钟时间。 */
function compressTimers() {
  const original = global.setTimeout;
  (global as any).setTimeout = (fn: any, d?: number, ...a: any[]) =>
    original(fn, Math.max(0, Math.floor((d || 0) * 0.002)), ...a);
  return () => {
    (global as any).setTimeout = original;
  };
}

interface Coverage {
  hands: number;
  decisions: number;
  postflopDecisions: number;
  hits: number;
  misses: Record<string, number>;
  failures: Record<string, number>;
  finalStacksBb: number[];
}

async function run(fixedDepth: boolean): Promise<Coverage> {
  Object.keys(userMap).forEach((k) => delete userMap[k]);
  Object.keys(roomMap).forEach((k) => delete roomMap[k]);
  resetLibraryTelemetry();

  const unsilence = silenceTable();
  const owner = createUser("coverage", "Coverage", "");
  const room = createRoom(owner.token, SMALL_BLIND, BUY_IN);
  owner.isBot = true;
  owner.isReady = true;
  owner.botEngine = "gto";
  // BOTS=1 就是单挑桌（房主 + 1 个机器人）；默认 6 人桌
  for (let i = 0; i < Number(process.env.BOTS || 5); i += 1) addBot(owner.token, "standard", "gto");
  room.fixedDepth = fixedDepth;
  startGame(owner.token);

  const restore = compressTimers();
  let hands = 0;
  let guard = 0;
  while (hands < HANDS && guard < HANDS * 5000) {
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
    const before = hands;
    await tick();
    if (game.isSettling && game.nextGameTime > 0) {
      const pot = game.sortedUsers.reduce((s, t) => s + (userMap[t]?.totalBets || 0), 0);
      if (pot > 0) {
        hands += 1;
        while (room.game === game && game.isSettling && hands === before + 1) {
          await tick();
          if (!game.isSettling) break;
        }
      }
    }
  }
  restore();
  unsilence();

  const telemetry = getLibraryTelemetry();
  const decisions = telemetry.totalHits + telemetry.totalMisses + telemetry.totalQueryFailures;
  return {
    hands,
    decisions,
    postflopDecisions: decisions - (telemetry.missesByReason.preflop || 0),
    hits: telemetry.totalHits,
    misses: { ...telemetry.missesByReason },
    failures: { ...telemetry.queryFailures },
    finalStacksBb: room.users.map((t) => userMap[t].stack / (SMALL_BLIND * 2)),
  };
}

function report(label: string, c: Coverage) {
  const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(1)}%` : "-");
  console.log(`\n=== ${label} ===`);
  console.log(`  手数                  ${c.hands}`);
  console.log(`  决策点（全部）        ${c.decisions}`);
  console.log(`  决策点（翻后）        ${c.postflopDecisions}`);
  console.log(
    `  库服务                ${c.hits}` +
      `   全部 ${pct(c.hits, c.decisions)} / 翻后 ${pct(c.hits, c.postflopDecisions)}`
  );
  const misses = Object.entries(c.misses).sort((a, b) => b[1] - a[1]);
  console.log("  拒绝原因:");
  misses.forEach(([reason, n]) => console.log(`    ${reason.padEnd(26)} ${n}`));
  const failures = Object.entries(c.failures).sort((a, b) => b[1] - a[1]);
  if (failures.length) {
    console.log("  查询失败:");
    failures.forEach(([reason, n]) => console.log(`    ${reason.padEnd(26)} ${n}`));
  }
  const stacks = c.finalStacksBb.map((s) => s.toFixed(0)).join(" / ");
  console.log(`  结束时各家筹码(bb)    ${stacks}`);
}

async function main() {
  (process.env as Record<string, string>).NODE_ENV = "test";
  const client = getGtoLibraryClient();
  if ((await client.meta("S1")) === null) {
    console.error("库不可读（外置盘没插？），这个测量没有意义，直接退出。");
    process.exit(1);
  }
  // 两种引擎都指向库，否则半桌机器人根本不会去查，接管率的分母就不是整桌。
  // 与线上一致：河牌走 wasm 重解（GTO_RIVER_RESOLVE=0 关掉），否则河牌全部记为库外
  const { WasmRiverResolver } = await import("../gto-library/river-resolver");
  setBotStrategyProvider(
    new LibraryStrategyProvider(client, undefined, undefined, process.env.GTO_RIVER_RESOLVE === "0" ? null : new WasmRiverResolver())
  );

  const cash = await run(false);
  report(`现金桌（筹码累计）  ${HANDS} 手`, cash);
  const drill = await run(true);
  report(`陪练桌（每手重置）  ${HANDS} 手`, drill);

  const rate = (c: Coverage) => (c.postflopDecisions ? c.hits / c.postflopDecisions : 0);
  console.log(
    `\n翻后接管率：现金桌 ${(rate(cash) * 100).toFixed(1)}% → ` +
      `陪练桌 ${(rate(drill) * 100).toFixed(1)}%`
  );
  console.log(
    "注意：这三条比例受当前机器人的翻前倾向影响，不是六人桌的固有属性。\n" +
      "真人跛入和打多人底池的频率更高，多人翻牌那一栏会明显变大。"
  );

  resetGtoLibraryClient();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
