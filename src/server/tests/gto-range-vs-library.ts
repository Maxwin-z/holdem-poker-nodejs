/**
 * 工具（不是测试）：`range.ts` 猜的「对手继续范围」 vs 库里的**真实**下注范围。
 *
 * anti-punt 底价（engine.ts）用「英雄对继续范围的权益」和底池赔率比大小来决定
 * 要不要强制弃牌，而那个继续范围是 range.ts 手写枚举出来的猜测。gto-net-vs-library
 * 量到我们面对三分之一池下注时多弃 30 个点的牌，其中三分之二出自这条底价 ——
 * 这个脚本量的是**上游**：那个猜测本身偏多少。
 *
 * 三个口径：
 *   1. 范围构成：按 169 个手牌类聚合后的总变差
 *   2. 权益：英雄对「我们猜的范围」与对「真实下注范围」的权益差
 *   3. 后果：按 26.8% 的底价阈值，有多少局面的弃牌决定会翻过来
 *
 * 跑法：
 *   set -a && . ./.dev.vars && set +a && npx ts-node src/server/tests/gto-range-vs-library.ts
 */
import { HttpLibraryClient } from "../gto-library/http-client";
import type { CardId } from "../../gto/postflop/cards";
import { cardToId, handGroupName } from "../../gto/postflop/cards";
import { villainContinuingRange } from "../../gto/postflop/range";
import { equityVsRange } from "../../gto/postflop/equity";

const FLOPS = ["AcKd7h", "QcQd4h", "Jc7d2h", "Tc9c6d", "8c7c2d", "KcQc4c"];
const HANDS_PER_FLOP = 5;

/**
 * 面对三分之一池下注时 anti-punt 的触发线：底池 10 筹码、下注 3.3，
 * 底池赔率 3.3/13.3 = 24.8%，加 engine.ts 里那 2% 的缓冲。
 */
const FOLD_THRESHOLD = 3.3 / 13.3 + 0.02;

const RANKS: Record<string, number> = { A: 14, K: 13, Q: 12, J: 11, T: 10 };
const toId = (t: string): CardId =>
  cardToId({ num: RANKS[t[0]] || Number(t[0]), suit: t[1] });
const idsOf = (t: string): CardId[] => (t.match(/.{2}/g) || []).map(toId);

let seed = 20260901;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

const DECK_STR: string[] = [];
for (const r of "23456789TJQKA") for (const s of "cdhs") DECK_STR.push(r + s);

function normalise(w: Record<string, number>): Record<string, number> {
  const total = Object.values(w).reduce((a, b) => a + b, 0);
  if (!total) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(w)) out[k] = v / total;
  return out;
}

function totalVariation(a: Record<string, number>, b: Record<string, number>): number {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let sum = 0;
  for (const k of keys) sum += Math.abs((a[k] || 0) - (b[k] || 0));
  return sum / 2;
}

async function main() {
  const client = new HttpLibraryClient(
    process.env.GTO_LIBRARY_URL!,
    process.env.GTO_LIBRARY_SECRET!
  );

  let tvSum = 0;
  let eqOursSum = 0;
  let eqTrueSum = 0;
  let spots = 0;
  let foldOurs = 0;
  let foldTrue = 0;
  let flipped = 0;
  const worstOver: Record<string, number> = {};

  for (const flop of FLOPS) {
    const st = await client.strategy(flop, "S1", []);
    if (!st) {
      console.log(`${flop}: 库没返回策略，跳过`);
      continue;
    }
    // 我们面对的是三分之一池那一注，所以真值是「用它下注的那部分范围」。
    const betIdx = st.actions.findIndex((a) => /^Bet/.test(a));
    if (betIdx < 0) continue;

    const trueClassWeight: Record<string, number> = {};
    for (const cell of st.cells) {
      const w = cell.weight * (cell.freqs[betIdx] || 0);
      if (w > 0) trueClassWeight[cell.hand] = w;
    }
    const trueClass = normalise(trueClassWeight);

    const boardIds = idsOf(flop);
    const boardSet = new Set(boardIds);

    for (let i = 0; i < HANDS_PER_FLOP; i++) {
      const a = DECK_STR[Math.floor(rnd() * 52)];
      const b = DECK_STR[Math.floor(rnd() * 52)];
      if (a === b) continue;
      const heroIds = [toId(a), toId(b)] as [CardId, CardId];
      if (boardSet.has(heroIds[0]) || boardSet.has(heroIds[1])) continue;

      const blocked = new Set<CardId>([...heroIds, ...boardIds]);

      // 我们猜的范围
      const ourCombos = villainContinuingRange(heroIds, boardIds, {
        aggression: true,
        multiway: false,
      });
      const ourClassWeight: Record<string, number> = {};
      for (const [c1, c2] of ourCombos) {
        const g = handGroupName(c1, c2);
        ourClassWeight[g] = (ourClassWeight[g] || 0) + 1;
      }
      const ourClass = normalise(ourClassWeight);

      // 真实下注范围展开成组合
      const trueCombos: [CardId, CardId][] = [];
      const classCount: Record<string, number> = {};
      for (let x = 0; x < 52; x++) {
        if (blocked.has(x)) continue;
        for (let y = x + 1; y < 52; y++) {
          if (blocked.has(y)) continue;
          const g = handGroupName(x, y);
          if (!trueClass[g]) continue;
          trueCombos.push([x, y]);
          classCount[g] = (classCount[g] || 0) + 1;
        }
      }
      if (!trueCombos.length || !ourCombos.length) continue;

      // 一次算完两个范围的并集，再各自加权平均
      const unionKey = new Set<string>();
      const union: [CardId, CardId][] = [];
      for (const [c1, c2] of [...ourCombos, ...trueCombos]) {
        const lo = Math.min(c1, c2);
        const hi = Math.max(c1, c2);
        const k = `${lo},${hi}`;
        if (unionKey.has(k)) continue;
        unionKey.add(k);
        union.push([lo, hi]);
      }
      const res = equityVsRange(heroIds, boardIds, union);
      const eqByCombo = new Map<string, number>();
      for (const d of res.details) {
        const lo = Math.min(d.cards[0], d.cards[1]);
        const hi = Math.max(d.cards[0], d.cards[1]);
        eqByCombo.set(`${lo},${hi}`, d.equity);
      }
      const lookup = (c1: CardId, c2: CardId) =>
        eqByCombo.get(`${Math.min(c1, c2)},${Math.max(c1, c2)}`);

      let ourEqSum = 0;
      let ourN = 0;
      for (const [c1, c2] of ourCombos) {
        const e = lookup(c1, c2);
        if (e === undefined) continue;
        ourEqSum += e;
        ourN++;
      }
      let trueEqSum = 0;
      let trueW = 0;
      for (const [c1, c2] of trueCombos) {
        const e = lookup(c1, c2);
        if (e === undefined) continue;
        const g = handGroupName(c1, c2);
        const w = trueClass[g] / classCount[g];
        trueEqSum += w * e;
        trueW += w;
      }
      if (!ourN || !trueW) continue;

      const eqOurs = ourEqSum / ourN;
      const eqTrue = trueEqSum / trueW;
      const tv = totalVariation(ourClass, trueClass);

      spots++;
      tvSum += tv;
      eqOursSum += eqOurs;
      eqTrueSum += eqTrue;
      const fo = eqOurs < FOLD_THRESHOLD;
      const ft = eqTrue < FOLD_THRESHOLD;
      if (fo) foldOurs++;
      if (ft) foldTrue++;
      if (fo && !ft) flipped++;

      for (const k of new Set([...Object.keys(ourClass), ...Object.keys(trueClass)])) {
        worstOver[k] = (worstOver[k] || 0) + ((ourClass[k] || 0) - (trueClass[k] || 0));
      }

      console.log(
        `${flop}  ${a}${b}  权益 我们 ${(eqOurs * 100).toFixed(1)}%  真实 ${(eqTrue * 100).toFixed(1)}%  ` +
          `Δ ${((eqTrue - eqOurs) * 100).toFixed(1).padStart(6)}pp  范围总变差 ${(tv * 100).toFixed(0)}%` +
          `  ${fo ? (ft ? "[都弃]" : "[我们多弃]") : ft ? "[我们该弃没弃]" : ""}`
      );
    }
  }

  if (!spots) {
    console.log("没有可比样本");
    return;
  }
  console.log(`\n=== ${spots} 个局面 ===`);
  console.log(`范围构成总变差   平均 ${((tvSum / spots) * 100).toFixed(1)}%`);
  console.log(
    `对范围权益       我们 ${((eqOursSum / spots) * 100).toFixed(1)}%   真实 ${((eqTrueSum / spots) * 100).toFixed(1)}%   ` +
      `低估 ${(((eqTrueSum - eqOursSum) / spots) * 100).toFixed(1)}pp`
  );
  console.log(
    `按 ${(FOLD_THRESHOLD * 100).toFixed(1)}% 底价   我们弃 ${foldOurs} 次   真实该弃 ${foldTrue} 次   ` +
      `其中 ${flipped} 次是多弃的（${((flipped / spots) * 100).toFixed(0)}% 的局面）`
  );

  const sorted = Object.entries(worstOver).sort((a, b) => b[1] - a[1]);
  const fmt = (e: [string, number]) => `${e[0]} ${((e[1] / spots) * 100).toFixed(1)}pp`;
  console.log(`\n我们高估最多的手牌类：${sorted.slice(0, 8).map(fmt).join("， ")}`);
  console.log(`我们漏掉最多的手牌类：${sorted.slice(-8).reverse().map(fmt).join("， ")}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
