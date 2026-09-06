/**
 * Build flop-root "spot" files whose reach ranges are the six-max preflop chart's
 * BTN open / BB call ranges (uniform inside each hand class), so a flop can be solved
 * with the ranges the six-max bots actually bring to the flop instead of the library's
 * heads-up S1 ranges.
 *
 *   TS_NODE_TRANSPILE_ONLY=1 npx ts-node sixmax-ranges.ts <outDir> <flop> [flop...]
 */
import * as fs from "fs";
import * as path from "path";
import { getPreflopAdvice } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/gto/preflop/advice";

const RANKS = "23456789TJQKA";
const SUITS = "cdhs";
const rowStart = (lo: number) => lo * 51 - (lo * lo - lo) / 2;
const comboIndex = (a: number, b: number) => { const lo = Math.min(a, b), hi = Math.max(a, b); return rowStart(lo) + (hi - lo - 1); };
const cardId = (r: number, s: number) => r * 4 + s;

/** Hand-class keys ("AKs", "T9o", "77") -> 1326 weights, 1.0 on every combo of a listed class. */
function classesToWeights(classes: string[]): number[] {
  const w = new Array(1326).fill(0);
  for (const cls of classes) {
    const r1 = RANKS.indexOf(cls[0]), r2 = RANKS.indexOf(cls[1]);
    if (r1 < 0 || r2 < 0) continue;
    if (cls.length === 2 || r1 === r2) {
      for (let s1 = 0; s1 < 4; s1++) for (let s2 = s1 + 1; s2 < 4; s2++) w[comboIndex(cardId(r1, s1), cardId(r1, s2))] = 1;
    } else if (cls[2] === "s") {
      for (let s = 0; s < 4; s++) w[comboIndex(cardId(r1, s), cardId(r2, s))] = 1;
    } else {
      for (let s1 = 0; s1 < 4; s1++) for (let s2 = 0; s2 < 4; s2++) if (s1 !== s2) w[comboIndex(cardId(r1, s1), cardId(r2, s2))] = 1;
    }
  }
  return w;
}

function main() {
  const [outDir, ...flops] = process.argv.slice(2);
  const btn = getPreflopAdvice({ playerCount: 6, heroPosition: "BTN", heroPositionLabel: "BTN", effectiveStackBB: 100, scenario: "unopened", heroHand: "AKs" } as any);
  const bb = getPreflopAdvice({ playerCount: 6, heroPosition: "BB", heroPositionLabel: "BB", effectiveStackBB: 100, scenario: "vs-open", villainPosition: "BTN", openSizeBB: 2.5, heroHand: "AKs" } as any);
  const open = btn.ranges.raise || [];
  const call = bb.ranges.call || [];
  console.log(`BTN open classes ${open.length}, BB call classes ${call.length}; BB 3bet classes ${(bb.ranges.raise || []).length}`);
  const ip = classesToWeights(open), oop = classesToWeights(call);
  console.log(`combos: ip ${ip.filter((x) => x > 0).length}, oop ${oop.filter((x) => x > 0).length}`);
  fs.mkdirSync(outDir, { recursive: true });
  for (const flop of flops) {
    const dead = new Set((flop.match(/.{2}/g) || []).map((c) => cardId(RANKS.indexOf(c[0]), SUITS.indexOf(c[1]))));
    const strip = (w: number[]) => w.map((v, i) => { let lo = 0; while (rowStart(lo + 1) <= i) lo++; const hi = i - rowStart(lo) + lo + 1; return dead.has(lo) || dead.has(hi) ? 0 : v; });
    const spot = { flop, scenario: "6max-btn-bb", history: [], meta: { chips_per_bb: 20, starting_pot_bb: 5.5, effective_stack_bb: 97.5 }, weights: { oop: strip(oop), ip: strip(ip), node: 0, canonFlop: flop }, ranges: { open, call } };
    fs.writeFileSync(path.join(outDir, `${flop}_6max_root.json`), JSON.stringify(spot));
    console.log(`${flop}: oop ${spot.weights.oop.filter((x) => x > 0).length} ip ${spot.weights.ip.filter((x) => x > 0).length} live combos`);
  }
}
main();
