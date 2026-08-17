import type { BotStrategyRequest } from "../bot/types";
import { cardToString, cardsToString, gameChipsToSolverChips } from "./cards";
import type { ScenarioMeta } from "./client";

export type ScenarioId = "S1" | "S2" | "S3";

/**
 * Why a decision could not be served from the library. These are the buckets
 * reported as the coverage histogram — every miss is attributable.
 */
export type RejectReason =
  | "preflop"
  | "river-not-in-library"
  | "not-heads-up-table"
  | "not-two-players"
  | "preflop-line-unsupported"
  | "pot-out-of-tolerance"
  | "stack-out-of-tolerance"
  | "missing-board"
  | "missing-hand";

export interface ScenarioMatch {
  ok: true;
  scenario: ScenarioId;
  flop: string;
  hand: string;
  history: Array<{ action: string } | { card: string }>;
  /** BB acts first postflop, so the BB is OOP and the SB is IP. */
  expectedPlayer: "OOP" | "IP";
  observed: { potBb: number; effectiveStackBb: number; openBb: number };
}

export interface ScenarioMiss {
  ok: false;
  reason: RejectReason;
  detail?: string;
}

export type ScenarioDecision = ScenarioMatch | ScenarioMiss;

/**
 * The library was solved at fixed pot/stack depths. Playing an S1 tree in a pot
 * that drifted away from 5bb/97.5bb is a different game, so each scenario is
 * gated by a band rather than assumed. Bands are deliberately tight: LIBRARY_V1
 * §5.3 showed that borrowing a neighbouring scenario moved BB's check frequency
 * by 39 points, so a near miss is worse than a heuristic fallback.
 */
const POT_TOLERANCE = 0.2;
const STACK_TOLERANCE = 0.15;
const OPEN_BB = { min: 2.0, max: 3.0 };
const THREE_BET_BB = { min: 8, max: 12 };
const FOUR_BET_BB = { min: 18, max: 26 };

interface PreflopStep {
  token: string;
  type: string;
  amountBb: number;
}

function inBand(value: number, band: { min: number; max: number }): boolean {
  return value >= band.min && value <= band.max;
}

function withinTolerance(actual: number, target: number, tolerance: number): boolean {
  return Math.abs(actual - target) <= target * tolerance;
}

/**
 * Decide whether a live decision point is covered by the precomputed library,
 * and if so build the exact query for it.
 */
export function matchScenario(
  request: BotStrategyRequest,
  metas: Record<ScenarioId, ScenarioMeta>
): ScenarioDecision {
  const { round, sortedUsers, players, bbChips, boardCards, actingToken } = request;

  if (round === 0) return { ok: false, reason: "preflop" };
  if (round >= 3) return { ok: false, reason: "river-not-in-library" };

  // The library models a two-handed game, where the small blind is the button
  // and therefore acts last after the flop. At a six-max table the button is a
  // third seat, so a blind-versus-blind pot has the small blind acting *first*
  // — the two seats hold the opposite positions to the ones the tree solved.
  // The trees are range-bound to those positions (the out-of-position node
  // holds the caller's 651 combos, not the opener's), so a six-max pot is a
  // different game and not something to serve by swapping the seats over.
  if (sortedUsers.length !== 2) {
    return {
      ok: false,
      reason: "not-heads-up-table",
      detail: `${sortedUsers.length} seats`,
    };
  }

  const live = sortedUsers.filter((token) => !players[token]?.isFolded);
  if (live.length !== 2) {
    return { ok: false, reason: "not-two-players", detail: `${live.length} live` };
  }

  // Seat order puts the small blind at index 0 and the big blind at index 1.
  const sb = sortedUsers[0];
  const bb = sortedUsers[1];
  const preflop: PreflopStep[] = request.actionHistory
    .filter((entry) => entry.round === 0 && (entry.token === sb || entry.token === bb))
    .map((entry) => ({
      token: entry.token,
      type: entry.type,
      amountBb: (entry.amount || 0) / bbChips,
    }));

  const line = classifyPreflop(preflop, sb, bb);
  if (!line) {
    return {
      ok: false,
      reason: "preflop-line-unsupported",
      detail: preflop.map((s) => `${s.token === sb ? "SB" : "BB"}:${s.type}@${s.amountBb.toFixed(2)}`).join(" "),
    };
  }

  const meta = metas[line.scenario];
  // Both figures describe the table as the flop is dealt, which is what the
  // scenario was solved at. Measuring the *current* pot would grow with every
  // postflop bet and push turn decisions out of tolerance for no good reason.
  const contributions = preflopContributions(request);
  const potBb = live.reduce((total, token) => total + (contributions[token] || 0), 0) / bbChips;
  const effectiveStackBb =
    Math.min(...live.map((token) => players[token].stack - (contributions[token] || 0))) / bbChips;

  if (!withinTolerance(potBb, meta.starting_pot_bb, POT_TOLERANCE)) {
    return {
      ok: false,
      reason: "pot-out-of-tolerance",
      detail: `${potBb.toFixed(2)}bb vs ${meta.starting_pot_bb}bb (${line.scenario})`,
    };
  }
  if (!withinTolerance(effectiveStackBb, meta.effective_stack_bb, STACK_TOLERANCE)) {
    return {
      ok: false,
      reason: "stack-out-of-tolerance",
      detail: `${effectiveStackBb.toFixed(2)}bb vs ${meta.effective_stack_bb}bb (${line.scenario})`,
    };
  }

  if (boardCards.length < 3) return { ok: false, reason: "missing-board" };
  if (round >= 2 && boardCards.length < 4) return { ok: false, reason: "missing-board" };
  const hero = players[actingToken]?.hands;
  if (!hero || hero.length < 2) return { ok: false, reason: "missing-hand" };

  const history = buildPostflopHistory(request, meta.chips_per_bb);

  return {
    ok: true,
    scenario: line.scenario,
    flop: cardsToString(boardCards.slice(0, 3)),
    hand: cardsToString(hero.slice(0, 2)),
    history,
    expectedPlayer: actingToken === bb ? "OOP" : "IP",
    observed: { potBb, effectiveStackBb, openBb: line.openBb },
  };
}

/**
 * What each player put in before the flop. Recorded amounts are street totals
 * and already include the posted blind, so the last preflop entry for a player
 * is their whole preflop contribution.
 */
function preflopContributions(request: BotStrategyRequest): Record<string, number> {
  const contributions: Record<string, number> = {};
  request.actionHistory
    .filter((entry) => entry.round === 0)
    .forEach((entry) => {
      if (typeof entry.amount === "number") contributions[entry.token] = entry.amount;
    });
  return contributions;
}

/**
 * Map the actual preflop betting to one of the three solved lines. Anything
 * else (limp pots, 5-bets, non-standard sizing) is explicitly not covered —
 * see LIBRARY_V1 §5.3 for why guessing here is harmful.
 */
function classifyPreflop(
  steps: PreflopStep[],
  sb: string,
  bb: string
): { scenario: ScenarioId; openBb: number } | null {
  const aggressive = (type: string) => type === "raise" || type === "bet" || type === "allin";

  if (steps.length === 2) {
    const [open, response] = steps;
    if (
      open.token === sb &&
      aggressive(open.type) &&
      inBand(open.amountBb, OPEN_BB) &&
      response.token === bb &&
      response.type === "call"
    ) {
      return { scenario: "S1", openBb: open.amountBb };
    }
    return null;
  }

  if (steps.length === 3) {
    const [open, threeBet, response] = steps;
    if (
      open.token === sb &&
      aggressive(open.type) &&
      inBand(open.amountBb, OPEN_BB) &&
      threeBet.token === bb &&
      aggressive(threeBet.type) &&
      inBand(threeBet.amountBb, THREE_BET_BB) &&
      response.token === sb &&
      response.type === "call"
    ) {
      return { scenario: "S2", openBb: open.amountBb };
    }
    return null;
  }

  if (steps.length === 4) {
    const [open, threeBet, fourBet, response] = steps;
    if (
      open.token === sb &&
      aggressive(open.type) &&
      inBand(open.amountBb, OPEN_BB) &&
      threeBet.token === bb &&
      aggressive(threeBet.type) &&
      inBand(threeBet.amountBb, THREE_BET_BB) &&
      fourBet.token === sb &&
      aggressive(fourBet.type) &&
      inBand(fourBet.amountBb, FOUR_BET_BB) &&
      response.token === bb &&
      response.type === "call"
    ) {
      return { scenario: "S3", openBb: open.amountBb };
    }
    return null;
  }

  return null;
}

/**
 * Replay the postflop action into solver labels. Amounts in the game are
 * street totals ("raise to"), which is exactly what the tree's Bet(N)/Raise(N)
 * labels mean — but N is quoted in solver chips (20 per BB), not game chips.
 */
export function buildPostflopHistory(
  request: BotStrategyRequest,
  chipsPerBb: number
): Array<{ action: string } | { card: string }> {
  const history: Array<{ action: string } | { card: string }> = [];
  for (let street = 1; street <= request.round; street += 1) {
    if (street === 2) {
      history.push({ card: cardToString(request.boardCards[3]) });
    }
    request.actionHistory
      .filter((entry) => entry.round === street)
      .forEach((entry) => {
        history.push({ action: toSolverAction(entry, request.bbChips, chipsPerBb) });
      });
  }
  return history;
}

function toSolverAction(
  entry: { type: string; amount?: number },
  bbChips: number,
  chipsPerBb: number
): string {
  const chips = gameChipsToSolverChips(entry.amount || 0, bbChips, chipsPerBb);
  switch (entry.type) {
    case "check":
      return "Check";
    case "fold":
      return "Fold";
    case "call":
      return "Call";
    case "bet":
      return `Bet(${chips})`;
    case "raise":
      return `Raise(${chips})`;
    case "allin":
      return `AllIn(${chips})`;
    default:
      return entry.type;
  }
}
