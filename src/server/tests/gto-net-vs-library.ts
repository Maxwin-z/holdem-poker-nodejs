/**
 * 工具（不是测试）：现网蒸馏网 vs 求解库：在**我们自己的域**（单挑 100bb、S1 翻牌）上量一次一致率。
 *
 * model.ts 里那个 84.48% 是在 PokerBench 的分布上测的，不是这里。这个脚本拿库当
 * 真值，分两个体制比：
 *   A 首先行动（无人下注）—— lead.ts 顶部说网络在这里失效的那个体制
 *   B 面对下注 —— 说网络在这里单调正常的那个体制
 */
import { HttpLibraryClient } from "../gto-library/http-client";
import { LibraryStrategyProvider } from "../gto-library/provider";
import { CurrentGtoStrategyProvider } from "../bot/gto-strategy-provider";
import type { BotStrategyRequest } from "../bot/types";
import type { Card } from "../../ApiType";

const RANKS: Record<string, number> = { A: 14, K: 13, Q: 12, J: 11, T: 10 };
const card = (t: string): Card => ({ num: RANKS[t[0]] || Number(t[0]), suit: t[1] } as Card);
const cards = (t: string): Card[] => (t.match(/.{2}/g) || []).map(card);

const FLOPS = [
  "AcKd7h", "QcQd4h", "Jc7d2h", "Tc9c6d", "8c7c2d", "KcQc4c",
  "7c6c5c", "9c5d2h", "Ac8c3d", "Kd9h4c", "Ts6s3h", "5c4d3h",
];
const BB = 2;
const STACK = 200;
const OPEN = 5; // 2.5bb —— S1 的解算线

/** 固定种子的取牌，跑两次结果一样。 */
let seed = 20260901;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

const DECK: string[] = [];
for (const r of "23456789TJQKA") for (const s of "cdhs") DECK.push(r + s);

function dealHand(dead: Set<string>): string | null {
  for (let attempt = 0; attempt < 50; attempt++) {
    const a = DECK[Math.floor(rnd() * 52)];
    const b = DECK[Math.floor(rnd() * 52)];
    if (a === b || dead.has(a) || dead.has(b)) continue;
    return a + b;
  }
  return null;
}

function request(flop: string, heroHand: string, facingBet: boolean): BotStrategyRequest {
  const players: any = {};
  ["sb", "bb"].forEach((t) => {
    players[t] = {
      bet: 0,
      totalBets: OPEN,
      stack: STACK,
      isFolded: false,
      isAllIn: false,
      hands: cards("2c3d"), // 占位，下面覆盖英雄
    };
  });
  const history: any[] = [
    { round: 0, type: "raise", token: "sb", amount: OPEN },
    { round: 0, type: "call", token: "bb", amount: OPEN },
  ];
  // A：BB 先行动，无人下注。B：BB 下注三分之一池，轮到 IP 的 SB。
  const actingToken = facingBet ? "sb" : "bb";
  if (facingBet) {
    history.push({ round: 1, type: "bet", token: "bb", amount: 3.3 });
    players.bb.bet = 3.3;
  }
  players[actingToken].hands = cards(heroHand);
  return {
    round: 1,
    sortedUsers: ["sb", "bb"],
    players,
    boardCards: cards(flop),
    bbChips: BB,
    actingToken,
    raiseCount: facingBet ? 1 : 0,
    minimumRaiseTo: facingBet ? 6.6 : 2,
    actionHistory: history,
    heroPositionLabel: actingToken === "bb" ? "BB" : "BTN",
    style: "standard",
  } as BotStrategyRequest;
}

interface Tally {
  spots: number;
  argmaxMatch: number;
  libMass: Record<string, number>;
  netMass: Record<string, number>;
  /** 库说下注/加注、网络说过牌/弃牌的次数，反过来同理 —— 方向性错误 */
  netTooPassive: number;
  netTooAggressive: number;
  byTrust: Record<string, { n: number; match: number }>;
  /** 库自己那条混合策略里最大那个频率之和 —— argmax 一致率的理论天花板 */
  libMaxFreq: number;
  /** 网络弃牌但库不弃：多打出来的那些弃牌是谁做的决定 */
  overFoldByTrust: Record<string, number>;
}

const empty = (): Tally => ({
  spots: 0,
  argmaxMatch: 0,
  libMass: {},
  netMass: {},
  netTooPassive: 0,
  netTooAggressive: 0,
  byTrust: {},
  libMaxFreq: 0,
  overFoldByTrust: {},
});

const AGGRO = new Set(["bet", "raise", "allin"]);

function addMass(into: Record<string, number>, choices: any[]) {
  for (const c of choices) into[c.action] = (into[c.action] || 0) + c.probability;
}

async function main() {
  const lib = new LibraryStrategyProvider(
    new HttpLibraryClient(process.env.GTO_LIBRARY_URL!, process.env.GTO_LIBRARY_SECRET!)
  );
  const net = new CurrentGtoStrategyProvider();

  const tallies: Record<string, Tally> = { A: empty(), B: empty() };
  const examples: string[] = [];
  let outOfRange = 0;

  for (const flop of FLOPS) {
    const dead = new Set(flop.match(/.{2}/g) || []);
    for (let i = 0; i < 30; i++) {
      const hand = dealHand(dead);
      if (!hand) continue;
      for (const [key, facingBet] of [["A", false], ["B", true]] as const) {
        const req = request(flop, hand, facingBet);
        const libResult = await lib.decide(req);
        if (!libResult || !libResult.source.startsWith("gto-library")) {
          if (key === "A") outOfRange++;
          continue;
        }
        const netResult = await net.decide(req);
        if (!netResult) continue;
        const t = tallies[key];
        t.spots++;
        const match = libResult.fallbackAction === netResult.fallbackAction;
        if (match) t.argmaxMatch++;
        // 归因：这个决定实际是网络做的，还是守卫（anti-punt / 合理性闸门 /
        // lead 规则）改写的。不分开的话「网络不准」和「守卫太紧」看起来一样。
        const trust = (netResult as any).advice?.trust || "?";
        t.byTrust[trust] = t.byTrust[trust] || { n: 0, match: 0 };
        t.byTrust[trust].n++;
        if (match) t.byTrust[trust].match++;
        t.libMaxFreq += Math.max(...libResult.choices.map((c: any) => c.probability));
        addMass(t.libMass, libResult.choices);
        // 用未经 style 校准的原始分布，校准是另一件事
        const dist = (netResult as any).advice?.actionDistribution || {};
        for (const k of Object.keys(dist)) {
          t.netMass[k] = (t.netMass[k] || 0) + (dist[k] || 0) / 100;
        }
        if (netResult.fallbackAction === "fold" && libResult.fallbackAction !== "fold") {
          t.overFoldByTrust[trust] = (t.overFoldByTrust[trust] || 0) + 1;
          if (key === "B" && trust === "heuristic" && examples.length < 6) {
            const eq = (netResult as any).advice?.equityVsRange;
            examples.push(
              `  ${flop}  ${hand}  我们:弃牌 (对继续范围权益 ${eq === undefined ? "-" : (eq * 100).toFixed(1) + "%"})` +
                `   库: ${libResult.choices
                  .filter((c: any) => c.probability > 0.01)
                  .map((c: any) => `${c.action} ${(c.probability * 100).toFixed(0)}%`)
                  .join(" / ")}`
            );
          }
        }
        const libAggro = AGGRO.has(libResult.fallbackAction);
        const netAggro = AGGRO.has(netResult.fallbackAction);
        if (libAggro && !netAggro) t.netTooPassive++;
        if (!libAggro && netAggro) t.netTooAggressive++;
      }
    }
  }

  const label: Record<string, string> = {
    A: "A 首先行动（无人下注）",
    B: "B 面对三分之一池下注",
  };
  for (const key of ["A", "B"]) {
    const t = tallies[key];
    if (!t.spots) {
      console.log(`${label[key]}: 没有可比样本`);
      continue;
    }
    console.log(`\n=== ${label[key]} · ${t.spots} 个局面 ===`);
    console.log(`argmax 一致率     ${((t.argmaxMatch / t.spots) * 100).toFixed(1)}%`);
    const keys = Array.from(new Set([...Object.keys(t.libMass), ...Object.keys(t.netMass)]));
    let mad = 0;
    for (const k of keys) {
      const l = ((t.libMass[k] || 0) / t.spots) * 100;
      const n = ((t.netMass[k] || 0) / t.spots) * 100;
      mad += Math.abs(l - n);
      console.log(`  ${k.padEnd(6)} 库 ${l.toFixed(1).padStart(5)}%   网络 ${n.toFixed(1).padStart(5)}%   Δ ${(n - l).toFixed(1).padStart(6)}pp`);
    }
    console.log(`总变差            ${(mad / 2).toFixed(1)}pp`);
    console.log(`argmax 天花板      ${((t.libMaxFreq / t.spots) * 100).toFixed(1)}%  （库自己的混合策略里最大频率的均值）`);
    console.log(`网络过于被动      ${((t.netTooPassive / t.spots) * 100).toFixed(1)}%   过于激进 ${((t.netTooAggressive / t.spots) * 100).toFixed(1)}%`);
    const over = Object.values(t.overFoldByTrust).reduce((a, b) => a + b, 0);
    console.log(`多余的弃牌        ${over} 次 (${((over / t.spots) * 100).toFixed(1)}% 的局面)  归属: ${JSON.stringify(t.overFoldByTrust)}`);
    console.log("  按决策机制拆分：");
    for (const [trust, v] of Object.entries(t.byTrust).sort((a, b) => b[1].n - a[1].n)) {
      console.log(`    ${trust.padEnd(12)} ${String(v.n).padStart(4)} 次 (${((v.n / t.spots) * 100).toFixed(0)}%)   argmax 一致 ${((v.match / v.n) * 100).toFixed(1)}%`);
    }
  }
  if (examples.length) {
    console.log("\n守卫把跟注改写成弃牌的例子：");
    examples.forEach((e) => console.log(e));
  }
  console.log(`\n（手牌不在库范围内而跳过：${outOfRange} 次）`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
