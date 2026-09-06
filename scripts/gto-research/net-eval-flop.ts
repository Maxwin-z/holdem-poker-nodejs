/**
 * Flop-street twin of net-eval.ts: the current engine's action distribution for every
 * combo of the acting player's S1 root range at four flop decision points
 * (OOP root, IP after check, OOP facing a 33% c-bet, OOP facing a 75% c-bet).
 *
 *   TS_NODE_TRANSPILE_ONLY=1 npx ts-node net-eval-flop.ts <out.json> spots-flop/*_S1_root.json
 */
import * as fs from "fs";
import * as path from "path";
import { CurrentGtoStrategyProvider } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/bot/gto-strategy-provider";
import type { BotStrategyRequest } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/bot/types";
import type { Card } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/ApiType";

const RANKS = "23456789TJQKA";
const SUITS = "cdhs";
const rowStart = (lo: number) => lo * 51 - (lo * lo - lo) / 2;
function comboCards(idx: number): [number, number] { let lo = 0; while (rowStart(lo + 1) <= idx) lo++; return [lo, idx - rowStart(lo) + lo + 1]; }
const cardStr = (c: number) => RANKS[c >> 2] + SUITS[c & 3];
const RV: Record<string, number> = { A: 14, K: 13, Q: 12, J: 11, T: 10 };
const card = (t: string): Card => ({ num: RV[t[0]] || Number(t[0]), suit: t[1] } as Card);
const cards = (t: string): Card[] => (t.match(/.{2}/g) || []).map(card);
const BB = 2, OPEN = 5; // game chips: 1bb = 2 chips; 2.5bb open

interface NodeSpec { name: string; acting: "bb" | "sb"; flopActions: Array<{ token: string; type: string; frac?: number }>; }
const NODES: NodeSpec[] = [
  { name: "root", acting: "bb", flopActions: [] },
  { name: "ipCheck", acting: "sb", flopActions: [{ token: "bb", type: "check" }] },
  { name: "oopFacing33", acting: "bb", flopActions: [{ token: "bb", type: "check" }, { token: "sb", type: "bet", frac: 0.33 }] },
  { name: "oopFacing75", acting: "bb", flopActions: [{ token: "bb", type: "check" }, { token: "sb", type: "bet", frac: 0.75 }] },
];

function buildRequest(flop: string, node: NodeSpec, hand: string): BotStrategyRequest {
  const players: any = {};
  for (const t of ["sb", "bb"]) players[t] = { bet: 0, totalBets: OPEN, stack: 200, isFolded: false, isAllIn: false, hands: cards("2c3d") };
  const history: any[] = [{ round: 0, type: "raise", token: "sb", amount: OPEN }, { round: 0, type: "call", token: "bb", amount: OPEN }];
  let raiseCount = 0, currentBet = 0;
  for (const a of node.flopActions) {
    const amt = a.frac === undefined ? undefined : +(a.frac * 10).toFixed(2);
    history.push({ round: 1, type: a.type, token: a.token, amount: amt });
    if (a.type === "bet") { raiseCount++; currentBet = amt!; players[a.token].bet = amt; players[a.token].totalBets += amt; }
  }
  players[node.acting].hands = cards(hand);
  return { round: 1, sortedUsers: ["sb", "bb"], players, boardCards: cards(flop), bbChips: BB, actingToken: node.acting, raiseCount, minimumRaiseTo: currentBet ? 2 * currentBet : BB, actionHistory: history, heroPositionLabel: node.acting === "bb" ? "BB" : "BTN", style: "standard" } as BotStrategyRequest;
}

async function main() {
  const [outPath, ...files] = process.argv.slice(2);
  const provider = new CurrentGtoStrategyProvider();
  const out: any = {};
  for (const f of files) {
    const spot = JSON.parse(fs.readFileSync(f, "utf8"));
    const key = path.basename(f, ".json");
    const flop = spot.weights.canonFlop;
    out[key] = {};
    for (const node of NODES) {
      const side = node.acting === "bb" ? spot.weights.oop : spot.weights.ip;
      const facing = node.flopActions.find((a) => a.type === "bet");
      const pot = 10 + (facing ? facing.frac! * 10 : 0);
      const policies: any = {};
      let n = 0;
      for (let i = 0; i < 1326; i++) {
        if (!(side[i] > 0)) continue;
        const [a, b] = comboCards(i);
        const hand = cardStr(b) + cardStr(a);
        const res = await provider.decide(buildRequest(flop, node, hand));
        if (!res) { policies[hand] = null; continue; }
        const adv: any = res.advice || {};
        const sizeChips = adv.recommendedSizeChips;
        const heroBet = 0;
        policies[hand] = { dist: adv.actionDistribution || {}, argmax: res.fallbackAction, trust: adv.trust, sizePct: sizeChips !== undefined ? +((100 * (sizeChips - heroBet)) / pot).toFixed(1) : undefined, raiseToPct: sizeChips !== undefined ? +((100 * sizeChips) / pot).toFixed(1) : undefined, equity: adv.equityVsRange };
        n++;
      }
      out[key][node.name] = { pot, policies };
      console.log(`${key} ${node.name}: ${n} combos`);
    }
    fs.writeFileSync(outPath, JSON.stringify(out));
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
