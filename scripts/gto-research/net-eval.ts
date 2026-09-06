/**
 * Ask the project's current postflop engine (distilled net + rules + guards) for its
 * action distribution for every combo in the acting player's reach range at three turn
 * decision points per library spot, and dump them for EV-loss scoring.
 *
 * Usage (from repo root, TS_NODE_TRANSPILE_ONLY=1):
 *   npx ts-node net-eval.ts <out.json> spots/*.json
 */
import * as fs from "fs";
import * as path from "path";
import { CurrentGtoStrategyProvider } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/bot/gto-strategy-provider";
import type { BotStrategyRequest } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/bot/types";
import type { Card } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/ApiType";

const RANKS = "23456789TJQKA";
const SUITS = "cdhs";
const rowStart = (lo: number) => lo * 51 - (lo * lo - lo) / 2;
function comboCards(idx: number): [number, number] {
  let lo = 0;
  while (rowStart(lo + 1) <= idx) lo++;
  return [lo, idx - rowStart(lo) + lo + 1];
}
const cardStr = (c: number) => RANKS[c >> 2] + SUITS[c & 3];
const RV: Record<string, number> = { A: 14, K: 13, Q: 12, J: 11, T: 10 };
const card = (t: string): Card => ({ num: RV[t[0]] || Number(t[0]), suit: t[1] } as Card);
const cards = (t: string): Card[] => (t.match(/.{2}/g) || []).map(card);

const BB = 2; // game chips per big blind; solver chips are 20 per bb -> game = solver / 10
const OPEN = 5; // 2.5bb

interface NodeSpec { name: string; acting: "bb" | "sb"; turnActions: Array<{ token: string; type: string; amount?: number }>; }

function buildRequest(spot: any, node: NodeSpec, hand: string): BotStrategyRequest {
  const cbc = spot.history.some((s: any) => s.action && s.action.startsWith("Bet"));
  const flopBet = cbc ? 3.3 : 0;
  const potBefore = 10 + 2 * flopBet;
  const players: any = {};
  for (const t of ["sb", "bb"]) {
    players[t] = { bet: 0, totalBets: OPEN + flopBet, stack: 200, isFolded: false, isAllIn: false, hands: cards("2c3d") };
  }
  const history: any[] = [
    { round: 0, type: "raise", token: "sb", amount: OPEN },
    { round: 0, type: "call", token: "bb", amount: OPEN },
  ];
  if (cbc) {
    history.push({ round: 1, type: "check", token: "bb" });
    history.push({ round: 1, type: "bet", token: "sb", amount: flopBet });
    history.push({ round: 1, type: "call", token: "bb", amount: flopBet });
  } else {
    history.push({ round: 1, type: "check", token: "bb" });
    history.push({ round: 1, type: "check", token: "sb" });
  }
  let raiseCount = 0;
  let currentBet = 0;
  for (const a of node.turnActions) {
    const amt = a.amount === undefined ? undefined : +(a.amount * potBefore).toFixed(2);
    history.push({ round: 2, type: a.type, token: a.token, amount: amt });
    if (a.type === "bet" || a.type === "raise") {
      raiseCount++;
      currentBet = amt!;
      players[a.token].bet = amt;
      players[a.token].totalBets += amt;
    }
  }
  players[node.acting].hands = cards(hand);
  const turn = spot.history.find((s: any) => s.card).card;
  return {
    round: 2,
    sortedUsers: ["sb", "bb"],
    players,
    boardCards: cards(spot.weights.canonFlop + turn),
    bbChips: BB,
    actingToken: node.acting,
    raiseCount,
    minimumRaiseTo: currentBet ? 2 * currentBet : BB,
    actionHistory: history,
    heroPositionLabel: node.acting === "bb" ? "BB" : "BTN",
    style: "standard",
  } as BotStrategyRequest;
}

const NODES: NodeSpec[] = [
  { name: "root", acting: "bb", turnActions: [] },
  { name: "ipCheck", acting: "sb", turnActions: [{ token: "bb", type: "check" }] },
  { name: "oopFacing", acting: "bb", turnActions: [{ token: "bb", type: "check" }, { token: "sb", type: "bet", amount: 0.75 }] },
];

async function main() {
  const [outPath, ...files] = process.argv.slice(2);
  const provider = new CurrentGtoStrategyProvider();
  const out: any = {};
  for (const f of files) {
    const spot = JSON.parse(fs.readFileSync(f, "utf8"));
    const key = path.basename(f, ".json");
    out[key] = {};
    const cbc = spot.history.some((s: any) => s.action && s.action.startsWith("Bet"));
    const potBefore = 10 + 2 * (cbc ? 3.3 : 0);
    for (const node of NODES) {
      const side = node.acting === "bb" ? spot.weights.oop : spot.weights.ip;
      const pot = node.name === "oopFacing" ? potBefore + 0.75 * potBefore : potBefore;
      const policies: any = {};
      let n = 0;
      const t0 = Date.now();
      for (let i = 0; i < 1326; i++) {
        if (!(side[i] > 0)) continue;
        const [a, b] = comboCards(i);
        const hand = cardStr(b) + cardStr(a);
        const req = buildRequest(spot, node, hand);
        const res = await provider.decide(req);
        if (!res) { policies[hand] = null; continue; }
        const adv: any = res.advice || {};
        const dist: Record<string, number> = adv.actionDistribution || {};
        const sizeChips = adv.recommendedSizeChips;
        const heroBet = req.players[node.acting].bet || 0;
        // size as % of the pot at the decision (bet) or, for a raise, the raise-to amount
        policies[hand] = {
          dist,
          argmax: res.fallbackAction,
          trust: adv.trust,
          sizePct: sizeChips !== undefined ? +((100 * (sizeChips - heroBet)) / pot).toFixed(1) : undefined,
          raiseToPct: sizeChips !== undefined ? +((100 * sizeChips) / pot).toFixed(1) : undefined,
          equity: adv.equityVsRange,
        };
        n++;
      }
      out[key][node.name] = { pot, policies };
      console.log(`${key} ${node.name}: ${n} combos in ${Date.now() - t0} ms`);
    }
    fs.writeFileSync(outPath, JSON.stringify(out));
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
