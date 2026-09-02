// 169×169 翻前全下权益矩阵（含牌除）：eq[h][v] = 手牌类别 h 对 v 的全下权益（平局各半）。
// 蒙特卡洛：每对类别抽 K 组（不冲突的组合对 + 5 张公共牌）。用于不动点迭代里的 5-bet 全下节点。
import { evaluateHand } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/gto/postflop/hand-eval";
import * as fs from "fs";

const RANKS = "23456789TJQKA";
const CLASSES: string[] = [];
for (let i = 12; i >= 0; i--) CLASSES.push(RANKS[i] + RANKS[i]);
for (let i = 12; i >= 0; i--) for (let j = i - 1; j >= 0; j--) { CLASSES.push(RANKS[i] + RANKS[j] + "s"); CLASSES.push(RANKS[i] + RANKS[j] + "o"); }
const K = Number(process.argv[2] || 300);
const out = process.argv[3] || "equity.json";

// card id = rank*4 + suit（与 src/gto/postflop/cards.ts 一致）
function combosOf(cls: string): Array<[number, number]> {
  const r1 = RANKS.indexOf(cls[0]); const r2 = RANKS.indexOf(cls[1]);
  const res: Array<[number, number]> = [];
  if (r1 === r2) { for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) res.push([r1 * 4 + a, r1 * 4 + b]); }
  else if (cls[2] === "s") { for (let s = 0; s < 4; s++) res.push([r1 * 4 + s, r2 * 4 + s]); }
  else { for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) if (a !== b) res.push([r1 * 4 + a, r2 * 4 + b]); }
  return res;
}
const COMBOS = CLASSES.map(combosOf);

// xorshift，固定种子，结果可复现
let seed = 0x9e3779b9;
function rnd() { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; }

function equity(h: number, v: number): number {
  const hc = COMBOS[h], vc = COMBOS[v];
  let won = 0, n = 0;
  const deck: number[] = new Array(52);
  for (let t = 0; t < K; t++) {
    const a = hc[Math.floor(rnd() * hc.length)];
    const b = vc[Math.floor(rnd() * vc.length)];
    if (a[0] === b[0] || a[0] === b[1] || a[1] === b[0] || a[1] === b[1]) continue;
    // 从剩余 48 张里抽 5 张（部分 Fisher–Yates）
    let m = 0;
    for (let c = 0; c < 52; c++) if (c !== a[0] && c !== a[1] && c !== b[0] && c !== b[1]) deck[m++] = c;
    for (let k = 0; k < 5; k++) { const j = k + Math.floor(rnd() * (m - k)); const tmp = deck[k]; deck[k] = deck[j]; deck[j] = tmp; }
    const board = [deck[0], deck[1], deck[2], deck[3], deck[4]];
    const rh = evaluateHand([a[0], a[1], ...board]);
    const rv = evaluateHand([b[0], b[1], ...board]);
    won += rh > rv ? 1 : rh === rv ? 0.5 : 0;
    n++;
  }
  return n ? won / n : 0.5;
}

const t0 = Date.now();
const eq: number[][] = CLASSES.map(() => new Array(CLASSES.length).fill(0));
for (let h = 0; h < CLASSES.length; h++) {
  for (let v = h; v < CLASSES.length; v++) {
    const e = h === v ? 0.5 : equity(h, v);
    eq[h][v] = e; eq[v][h] = 1 - e;
  }
}
fs.writeFileSync(out, JSON.stringify({ classes: CLASSES, samples: K, equity: eq.map(row => row.map(x => Math.round(x * 10000) / 10000)) }));
const idx = (c: string) => CLASSES.indexOf(c);
console.log(`wrote ${out} in ${((Date.now() - t0) / 1000).toFixed(1)}s; AA vs KK ${eq[idx("AA")][idx("KK")].toFixed(3)}, AKs vs QQ ${eq[idx("AKs")][idx("QQ")].toFixed(3)}, 72o vs AA ${eq[idx("72o")][idx("AA")].toFixed(3)}`);
