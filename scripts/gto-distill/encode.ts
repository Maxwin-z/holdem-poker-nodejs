/**
 * Encode dataset rows (build_dataset.py JSONL) into feature vectors with the SAME
 * encoder the live engine uses (`src/gto/postflop/features.ts` encodeSpot, 51 dims),
 * plus the six numbers a distilled policy needs that the PokerBench-era encoder never
 * saw: SPR, pot in big blinds, to-call fraction, street bet count, position, and the
 * legal-slot mask of the fixed action menu.
 *
 * Output: <out>.f32 (rows × FEAT_DIM float32), <out>.tgt.f32 (rows × SLOTS target
 * distribution over the fixed menu), <out>.mask.u8 (rows × SLOTS legal), <out>.meta.json
 * (dims, slot names, row count, per-row group + weight for splitting/weighting).
 *
 *   TS_NODE_TRANSPILE_ONLY=1 npx ts-node scripts/gto-distill/encode.ts pilot.jsonl out/pilot
 *
 * Fixed action menu (slots): a solver label maps to one slot; at inference the slot
 * maps back to the nearest legal action of the live node.
 */
import * as fs from "fs";
import * as readline from "readline";
import { encodeSpot, FEATURE_DIM, Spot } from "../../src/gto/postflop/features";
import { cardToId } from "../../src/gto/postflop/cards";

export const SLOTS = ["fold", "check", "call", "bet_small", "bet_mid", "bet_big", "bet_over", "raise", "allin"] as const;
export const EXTRA_DIM = 6;
export const FEAT_DIM = FEATURE_DIM + EXTRA_DIM;

const RANKS = "__23456789TJQKA";
function card(c: string) {
  return cardToId({ num: RANKS.indexOf(c[0].toUpperCase()), suit: c[1].toLowerCase() });
}

export interface Row {
  board: string;
  street: "flop" | "turn" | "river";
  hero: "OOP" | "IP";
  hand: string;
  pot: number;
  stack: number;
  to_call: number;
  bet_count: number;
  aggressor: boolean;
  scenario: string;
  actions: string[];
  target: number[];
  weight: number;
  group: string;
}

/** Which slot a solver label at a node with pot `pot` falls into. */
export function slotOf(label: string, pot: number, toCall: number): number {
  const amount = Number((label.match(/\((\d+(?:\.\d+)?)\)/) || [])[1] || 0);
  if (label.startsWith("Fold")) return 0;
  if (label.startsWith("Check")) return 1;
  if (label.startsWith("Call")) return 2;
  if (label.startsWith("AllIn")) return 8;
  if (label.startsWith("Raise")) return 7;
  // Bet(N): N is the street total; before the bet the pot excludes it.
  const potBefore = Math.max(1, pot - toCall);
  const frac = amount / potBefore;
  if (frac <= 0.45) return 3;
  if (frac <= 0.9) return 4;
  if (frac <= 1.4) return 5;
  return 6;
}

export function spotOf(row: Row): Spot {
  const hole = row.hand.match(/.{2}/g)!.map(card) as [number, number];
  const board = row.board.match(/.{2}/g)!.map(card);
  const facing = row.to_call > 0;
  const potBefore = Math.max(1, row.pot - row.to_call);
  const canRaise = row.actions.some((a) => a.startsWith("Raise"));
  const canBet = row.actions.some((a) => a.startsWith("Bet"));
  const offered = row.actions.map((a) => Number((a.match(/\((\d+(?:\.\d+)?)\)/) || [])[1] || 0)).filter((x) => x > 0);
  return {
    holeCards: hole,
    board,
    street: row.street,
    heroPos: row.hero,
    facingBet: facing,
    toCallFrac: facing ? row.to_call / potBefore : 0,
    offeredSizeFrac: offered.length ? offered[0] / potBefore : 0,
    canCheck: !facing,
    canBet,
    canCall: facing,
    canRaise,
    canFold: facing,
    threeBetPot: row.scenario === "S2" || row.scenario === "S3" || row.scenario === "squeeze",
    isPreflopAggressor: row.hero === "IP", // the library's IP is the preflop aggressor in S1/S2CC; S2's OOP 3-bettor is the exception, encoded via threeBetPot
    facedRaiseThisStreet: row.actions.some((a) => a.startsWith("Fold")) && row.bet_count > 1,
    streetBetCount: row.bet_count,
  };
}

export function encodeRow(row: Row): { x: Float32Array; y: Float32Array; mask: Uint8Array } {
  const base = encodeSpot(spotOf(row));
  const x = new Float32Array(FEAT_DIM);
  x.set(base, 0);
  const potBefore = Math.max(1, row.pot - row.to_call);
  x[FEATURE_DIM + 0] = Math.min(4, Math.log1p(row.stack / potBefore)); // SPR (log)
  x[FEATURE_DIM + 1] = Math.min(6, Math.log1p(potBefore / 20)); // pot in bb (log)
  x[FEATURE_DIM + 2] = Math.min(3, row.to_call / potBefore);
  x[FEATURE_DIM + 3] = Math.min(1, row.bet_count / 3);
  x[FEATURE_DIM + 4] = row.hero === "IP" ? 1 : 0;
  x[FEATURE_DIM + 5] = row.aggressor ? 1 : 0;
  const y = new Float32Array(SLOTS.length);
  const mask = new Uint8Array(SLOTS.length);
  row.actions.forEach((label, i) => {
    const s = slotOf(label, row.pot, row.to_call);
    y[s] += row.target[i];
    mask[s] = 1;
  });
  return { x, y, mask };
}

async function main() {
  const [input, outPrefix] = process.argv.slice(2);
  const rl = readline.createInterface({ input: fs.createReadStream(input) });
  const xs: Float32Array[] = [];
  const ys: Float32Array[] = [];
  const masks: Uint8Array[] = [];
  const groups: string[] = [];
  const weights: number[] = [];
  const scenarios: string[] = [];
  for await (const line of rl) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Row;
    const { x, y, mask } = encodeRow(row);
    xs.push(x); ys.push(y); masks.push(mask); groups.push(row.group); weights.push(row.weight); scenarios.push(row.scenario);
  }
  const n = xs.length;
  const X = new Float32Array(n * FEAT_DIM);
  const Y = new Float32Array(n * SLOTS.length);
  const M = new Uint8Array(n * SLOTS.length);
  xs.forEach((x, i) => X.set(x, i * FEAT_DIM));
  ys.forEach((y, i) => Y.set(y, i * SLOTS.length));
  masks.forEach((m, i) => M.set(m, i * SLOTS.length));
  fs.writeFileSync(`${outPrefix}.f32`, Buffer.from(X.buffer));
  fs.writeFileSync(`${outPrefix}.tgt.f32`, Buffer.from(Y.buffer));
  fs.writeFileSync(`${outPrefix}.mask.u8`, Buffer.from(M.buffer));
  fs.writeFileSync(`${outPrefix}.meta.json`, JSON.stringify({ rows: n, featDim: FEAT_DIM, baseDim: FEATURE_DIM, slots: SLOTS, groups, weights, scenarios }));
  console.log(`encoded ${n} rows × ${FEAT_DIM} features, ${SLOTS.length} slots -> ${outPrefix}.*`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
