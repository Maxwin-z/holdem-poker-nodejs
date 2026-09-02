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
  | "spr-out-of-tolerance"
  /** SPR is off because the preflop sizing differs from the solved line, not
   *  because the table drifted — the stack is still right. */
  | "pot-off-solved-line"
  | "stack-out-of-tolerance"
  | "missing-board"
  | "missing-hand"
  /** River on a covered line, but the library gave no reach weights for the turn node. */
  | "river-reach-unavailable"
  /** River on a covered line, but the re-solve failed (bad tree, desynced history, solver error). */
  | "river-resolve-failed";

export interface ScenarioMatch {
  ok: true;
  scenario: ScenarioId;
  flop: string;
  hand: string;
  history: Array<{ action: string } | { card: string }>;
  /** Which seat of the tree the acting player occupies. */
  expectedPlayer: "OOP" | "IP";
  /**
   * True when anything about this spot is an approximation of the solved one —
   * a larger table, a preflop route the tree did not solve, or both. Drives the
   * `solved-approx` label, so it must never be false for a borrowed hit.
   */
  borrowed: boolean;
  /** True when the roles match but the preflop route to them does not. */
  lineBorrowed: boolean;
  /**
   * `solved starting pot / observed starting pot`, both in bb — the factor
   * that turns a real chip amount into the tree's own scale and back.
   *
   * Bet menus are quoted as pot fractions, so this is 1 exactly when the live
   * pot equals the solved one; with the measured S1 band it ranges over about
   * 0.8–1.8. It is carried on the match rather than recomputed at each
   * conversion so both directions cannot drift apart.
   */
  potScale: number;
  observed: { potBb: number; effectiveStackBb: number; spr: number; openBb: number };
  /**
   * Present for a river decision on a covered line. `history` then stops at
   * the turn's last action (the library's export depth), and the river is
   * solved from the reach weights at that node with these real numbers.
   */
  river?: {
    /** Real (unpermuted) turn and river cards. */
    turnCard: string;
    riverCard: string;
    /** Pot as the river was dealt and effective stack behind, in solver chips. */
    potChips: number;
    stackChips: number;
    /** River actions already taken, street totals in solver chips. */
    actions: Array<{ player: "OOP" | "IP"; type: string; amountTo?: number }>;
  };
}

export interface ScenarioMiss {
  ok: false;
  reason: RejectReason;
  detail?: string;
}

export type ScenarioDecision = ScenarioMatch | ScenarioMiss;

/**
 * The library was solved at fixed pot/stack depths. What has to match is the
 * **stack-to-pot ratio**, not the pot and the stack separately: the solved
 * tree's shape is fixed by how many pot-sized bets fit behind, and the bet menu
 * is quoted as fractions of the pot, so two spots with equal SPR play the same
 * game whatever their absolute size. Six-max dead money makes this concrete — a
 * folded small blind turns a 5bb pot into 5.5bb and drags SPR from 19.5 down
 * to 17.7.
 */
/**
 * Accepted stack-to-pot ratio as multipliers of the solved SPR, per scenario.
 *
 * S1 was measured (docs/GTO_RESEARCH_2026-09.md §3.4–3.5, 2026-09-01): playing
 * the solved strategy with the stack anywhere between 0.55× and 1.25× of the
 * solved one costs ≤0.07% of the pot on average and 0.31% at worst across 25
 * turn nodes and one full flop tree — all inside the solver's own convergence
 * noise. The old ±10% band was inherited from a *range* mismatch (a limp pot
 * borrowing S1 moved BB's check frequency by 39 points), which is a different
 * thing from an SPR mismatch.
 *
 * S2 (SPR 4.5) was measured the same way on 10 turn nodes: 0.7×–1.25× costs
 * ≤0.16% of the pot on average (max 0.33%), but 0.55× costs 0.40% on average
 * and more than 0.5% on 3 of 10 nodes, so its floor is 0.7. S3 (SPR 1.8) is
 * close to all-in territory: the bet-facing nodes lose 0.2–0.35% on average and
 * up to 0.9% at 0.7×–1.25×, so it keeps the narrow band.
 *
 * `GTO_SPR_TOLERANCE` (a symmetric ± fraction) overrides every scenario for
 * measurement runs such as the coverage simulation.
 */
const SPR_BAND: Record<ScenarioId, [number, number]> = {
  S1: [0.55, 1.25],
  S2: [0.7, 1.25],
  S3: [0.9, 1.1],
};

function sprBand(scenario: ScenarioId): [number, number] {
  const override = process.env.GTO_SPR_TOLERANCE;
  if (override) {
    const t = Number(override);
    return [1 - t, 1 + t];
  }
  return SPR_BAND[scenario];
}

/**
 * The stack is also checked in big blinds, but only for the advice shown to a
 * human. That band guards the assumption that the preflop ranges baked into the
 * tree are the ones that reached the flop. For a bot decision the assumption
 * holds at any depth — the bots open and defend from one 100bb chart whatever
 * their stack — so the SPR band above is the only thing that matters. A human
 * seat gives no such guarantee, and the advice card claims "solved", so there
 * the depth stays inside the band the ranges were built for.
 */
const STACK_TOLERANCE = Number(process.env.GTO_STACK_TOLERANCE || 0.15);
/**
 * Which raise sizes count as an open. The upper end used to be 3bb because the
 * SPR band could not admit anything larger; with the measured band a 4bb open
 * (pot 8bb, SPR 12 ≈ 0.62×) is served from S1 like a 2.5bb one.
 */
const OPEN_BB = { min: 2.0, max: 4.0 };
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
export interface MatchOptions {
  /**
   * True when the answer will be shown to a human as advice. Keeps the
   * big-blind depth band on; a bot decision is gated on SPR alone (see
   * `STACK_TOLERANCE`).
   */
  forHumanAdvice?: boolean;
  /**
   * True when a river resolver is available: a river decision then passes the
   * flop/turn gates like any other and comes back with `river` filled in,
   * instead of being refused as `river-not-in-library`.
   */
  allowRiver?: boolean;
}

export function matchScenario(
  request: BotStrategyRequest,
  metas: Record<ScenarioId, ScenarioMeta>,
  options: MatchOptions = {}
): ScenarioDecision {
  const { round, sortedUsers, players, bbChips, boardCards, actingToken } = request;

  if (round === 0) return { ok: false, reason: "preflop" };
  if (round >= 3 && !options.allowRiver) return { ok: false, reason: "river-not-in-library" };
  if (round > 3) return { ok: false, reason: "river-not-in-library" };

  // The library models a two-handed game, where the small blind is the button
  // and therefore acts last after the flop. At a six-max table the button is a
  // third seat, so a blind-versus-blind pot has the small blind acting *first*
  // — the two seats hold the opposite positions to the ones the tree solved.
  // The trees are range-bound to those positions (the out-of-position node
  // holds the caller's 651 combos, not the opener's), so a six-max pot is a
  // different game and not something to serve by swapping the seats over.
  if (sortedUsers.length !== 2 && !allowPositionalBorrow()) {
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

  // The two seats still in the hand, in postflop order: whoever acts first is
  // out of position. Two handed that is the big blind, because the small blind
  // holds the button; at a larger table it is the seat closest to the button's
  // left. This must mirror Game.firstToActPostflop exactly.
  const postflopOrder =
    sortedUsers.length === 2 ? [sortedUsers[1], sortedUsers[0]] : sortedUsers;
  const liveOrdered = postflopOrder.filter((token) => !players[token]?.isFolded);
  const oop = liveOrdered[0];
  const ip = liveOrdered[1];
  const preflop: PreflopStep[] = request.actionHistory
    .filter((entry) => entry.round === 0 && (entry.token === oop || entry.token === ip))
    .map((entry) => ({
      token: entry.token,
      type: entry.type,
      amountBb: (entry.amount || 0) / bbChips,
    }));

  const line =
    classifyPreflop(preflop, oop, ip) ||
    (allowLineBorrow() ? classifyBorrowedLine(preflop, oop, ip) : null);
  if (!line) {
    return {
      ok: false,
      reason: "preflop-line-unsupported",
      detail: preflop
        .map((s) => `${s.token === oop ? "OOP" : "IP"}:${s.type}@${s.amountBb.toFixed(2)}`)
        .join(" "),
    };
  }

  const meta = metas[line.scenario];
  // Both figures describe the table as the flop is dealt, which is what the
  // scenario was solved at. Measuring the *current* pot would grow with every
  // postflop bet and push turn decisions out of tolerance for no good reason.
  const contributions = preflopContributions(request);
  // Blinds that folded left their money behind. The trees model a two-handed
  // pot with no dead money, so counting it is what surfaces the mismatch
  // rather than hiding it: a folded small blind makes a 5bb pot into 5.5bb.
  const deadChips = sortedUsers
    .filter((token) => players[token]?.isFolded)
    .reduce((total, token) => total + (players[token].totalBets || 0), 0);
  const potBb =
    (live.reduce((total, token) => total + (contributions[token] || 0), 0) + deadChips) / bbChips;
  const effectiveStackBb =
    Math.min(...live.map((token) => players[token].stack - (contributions[token] || 0))) / bbChips;

  if (
    options.forHumanAdvice &&
    !withinTolerance(effectiveStackBb, meta.effective_stack_bb, STACK_TOLERANCE)
  ) {
    return {
      ok: false,
      reason: "stack-out-of-tolerance",
      detail: `${effectiveStackBb.toFixed(2)}bb vs ${meta.effective_stack_bb}bb (${line.scenario})`,
    };
  }

  const spr = effectiveStackBb / potBb;
  const solvedSpr = meta.effective_stack_bb / meta.starting_pot_bb;
  const [low, high] = sprBand(line.scenario);
  const ratio = spr / solvedSpr;
  if (ratio < low || ratio > high) {
    // Same verdict either way, but the two causes need different fixes and one
    // reported as the other sends you chasing the wrong one. If the pot alone
    // would already push the ratio out of the band with the solved stack, the
    // *pot* is what is wrong: the preflop sizing differs from the solved line
    // or dead money inflated it (a folded limper). Otherwise it is the stack
    // drifting over a session, which is what the other label means.
    const potRatio = potBb / meta.starting_pot_bb;
    const potIsOff = potRatio > 1 / low || potRatio < 1 / high;
    return {
      ok: false,
      reason: potIsOff ? "pot-off-solved-line" : "spr-out-of-tolerance",
      detail:
        `SPR ${spr.toFixed(2)} vs ${solvedSpr.toFixed(2)} ` +
        `(底池 ${potBb.toFixed(2)}bb vs 解算 ${meta.starting_pot_bb}bb / ` +
        `后手 ${effectiveStackBb.toFixed(2)}bb, ${line.scenario}，开池 ${line.openBb.toFixed(2)}bb)`,
    };
  }

  if (boardCards.length < 3) return { ok: false, reason: "missing-board" };
  if (round >= 2 && boardCards.length < 4) return { ok: false, reason: "missing-board" };
  if (round >= 3 && boardCards.length < 5) return { ok: false, reason: "missing-board" };
  const hero = players[actingToken]?.hands;
  if (!hero || hero.length < 2) return { ok: false, reason: "missing-hand" };

  const potScale = meta.starting_pot_bb / potBb;
  // The library's trees stop at the turn, so a river request's history stops
  // there too; the river itself is solved from that node (see `river` below).
  const history = buildPostflopHistory(request, meta.chips_per_bb, potScale, Math.min(round, 2));

  let river: ScenarioMatch["river"];
  if (round >= 3) {
    // Real numbers, unscaled: the river subgame is built from the pot as the
    // river was dealt and the chips behind, both in solver chips (20/bb).
    const streetTotals: Record<string, number> = {};
    request.actionHistory
      .filter((entry) => entry.round <= 2)
      .forEach((entry) => {
        if (typeof entry.amount === "number") streetTotals[`${entry.round}:${entry.token}`] = entry.amount;
      });
    const contributed = (token: string) =>
      [0, 1, 2].reduce((sum, street) => sum + (streetTotals[`${street}:${token}`] || 0), 0);
    const potAtRiver = live.reduce((total, token) => total + contributed(token), 0) + deadChips;
    const stackAtRiver = Math.min(...live.map((token) => players[token].stack - contributed(token)));
    const toSolverChips = (chips: number) => (chips / bbChips) * meta.chips_per_bb;
    river = {
      turnCard: cardToString(boardCards[3]),
      riverCard: cardToString(boardCards[4]),
      potChips: toSolverChips(potAtRiver),
      stackChips: toSolverChips(stackAtRiver),
      actions: request.actionHistory
        .filter((entry) => entry.round === 3 && (entry.token === oop || entry.token === ip))
        .map((entry) => ({
          player: entry.token === oop ? ("OOP" as const) : ("IP" as const),
          type: entry.type,
          amountTo:
            typeof entry.amount === "number" && entry.type !== "check" && entry.type !== "fold"
              ? toSolverChips(entry.amount)
              : undefined,
        })),
    };
  }

  return {
    ok: true,
    scenario: line.scenario,
    flop: cardsToString(boardCards.slice(0, 3)),
    hand: cardsToString(hero.slice(0, 2)),
    history,
    expectedPlayer: actingToken === oop ? "OOP" : "IP",
    borrowed: sortedUsers.length !== 2 || !!line.lineBorrowed,
    lineBorrowed: !!line.lineBorrowed,
    potScale,
    observed: { potBb, effectiveStackBb, spr, openBb: line.openBb },
    river,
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

interface PreflopLine {
  scenario: ScenarioId;
  openBb: number;
  /** The roles match, but the route to them is not the one that was solved. */
  lineBorrowed?: boolean;
}

/**
 * Map the actual preflop betting to one of the three solved lines.
 *
 * The test is on **roles, not seats**. Each tree binds a betting role to a
 * position: S1 puts the opener in position and the caller out of it, S2 puts
 * the three-bettor out of position, S3 the four-bettor back in position. A pot
 * matches only when the live seats hold those same roles — which is why a
 * six-max blind-versus-blind pot never matches (there the opener acts first)
 * while a button-versus-blind pot does.
 *
 * Anything else — limp pots, five-bets, non-standard sizing — is not covered.
 * See LIBRARY_V1 §5.3 for why guessing here is harmful.
 */
function classifyPreflop(
  steps: PreflopStep[],
  oop: string,
  ip: string
): PreflopLine | null {
  const aggressive = (type: string) => type === "raise" || type === "bet" || type === "allin";

  if (steps.length === 2) {
    const [open, response] = steps;
    if (
      open.token === ip &&
      aggressive(open.type) &&
      inBand(open.amountBb, OPEN_BB) &&
      response.token === oop &&
      response.type === "call"
    ) {
      return { scenario: "S1", openBb: open.amountBb };
    }
    return null;
  }

  if (steps.length === 3) {
    const [open, threeBet, response] = steps;
    if (
      open.token === ip &&
      aggressive(open.type) &&
      inBand(open.amountBb, OPEN_BB) &&
      threeBet.token === oop &&
      aggressive(threeBet.type) &&
      inBand(threeBet.amountBb, THREE_BET_BB) &&
      response.token === ip &&
      response.type === "call"
    ) {
      return { scenario: "S2", openBb: open.amountBb };
    }
    return null;
  }

  if (steps.length === 4) {
    const [open, threeBet, fourBet, response] = steps;
    if (
      open.token === ip &&
      aggressive(open.type) &&
      inBand(open.amountBb, OPEN_BB) &&
      threeBet.token === oop &&
      aggressive(threeBet.type) &&
      inBand(threeBet.amountBb, THREE_BET_BB) &&
      fourBet.token === ip &&
      aggressive(fourBet.type) &&
      inBand(fourBet.amountBb, FOUR_BET_BB) &&
      response.token === oop &&
      response.type === "call"
    ) {
      return { scenario: "S3", openBb: open.amountBb };
    }
    return null;
  }

  return null;
}

/**
 * The squeeze pot: the two live seats hold S2's roles, but the player who
 * opened is a third seat that has since folded.
 *
 * S2's flop node is "out-of-position three-bettor versus in-position caller",
 * and that is exactly who is sitting here — the out-of-position player raised
 * into the 3-bet band and the in-position player called it. What differs is the
 * route: in the solved tree the caller opened the pot, here they either
 * cold-called someone else's open first or entered at the 3-bet itself.
 *
 * That route difference is a **range** difference, and its size has not been
 * measured against S2 the way the positional borrow was measured against S1
 * (87.6% / 87.4% overlap, +25.7 bb/100 over 9000 duplicate pairs). Until it
 * has, this stays behind `GTO_ALLOW_LINE_BORROW=1` and off by default.
 *
 * The role test is strict on purpose. The out-of-position player must be the
 * *only* aggressor between the two: if the in-position player raised at any
 * point they are a four-bettor, not S2's caller, and serving them S2 would be
 * the same silent error as swapping the seats over.
 */
function classifyBorrowedLine(
  steps: PreflopStep[],
  oop: string,
  ip: string
): PreflopLine | null {
  if (steps.length < 2) return null;
  const aggressive = (type: string) => type === "raise" || type === "bet" || type === "allin";

  if (steps.filter((step) => aggressive(step.type)).length !== 1) return null;

  const last = steps[steps.length - 1];
  const raise = steps[steps.length - 2];
  if (last.token !== ip || last.type !== "call") return null;
  if (raise.token !== oop || !aggressive(raise.type)) return null;
  if (!inBand(raise.amountBb, THREE_BET_BB)) return null;
  // "Raise to" and "call to" are both street totals, so a caller who is not
  // matching the raise is short or all-in — a different node either way.
  if (Math.abs(last.amountBb - raise.amountBb) > 1e-6) return null;

  // Whatever came before must be the in-position player putting in open-sized
  // money passively. Anything else (a limp war, the out-of-position player
  // calling first) is a shape this borrow makes no claim about.
  const before = steps.slice(0, steps.length - 2);
  if (
    before.some(
      (step) => step.token !== ip || step.type !== "call" || step.amountBb > OPEN_BB.max
    )
  ) {
    return null;
  }

  return {
    scenario: "S2",
    // The opener is not one of the live seats, so there is no open size to
    // report; the cold-call amount is the closest stand-in when there was one.
    openBb: before.length ? before[before.length - 1].amountBb : 0,
    lineBorrowed: true,
  };
}

/**
 * Serving a six-max pot from a two-handed solve keeps the positions and the pot
 * type but not the ranges: a six-max button opens far tighter than a two-handed
 * one, so the strategy is an approximation.
 *
 * On by default, because the size of that approximation has since been measured
 * instead of assumed:
 *  - 9000 duplicate pairs of BTN-open/BB-call put the borrowed solve at
 *    **+25.7 bb/100** against the distilled model inside the pots it takes over
 *    (CI [+4.8, +46.7]); the out-of-position side carries it at +48.4.
 *  - The range overlap with S1 is **87.6% (IP) / 87.4% (OOP)**, so 76.6% of
 *    those pots have both hands inside the solved ranges rather than a few.
 *
 * Every borrowed hit is still labelled `:approx` / `solved-approx`, so nothing
 * presents it as an exact solve. Set the variable to "0" to force it back off.
 */
export function allowPositionalBorrow(): boolean {
  return process.env.GTO_ALLOW_POSITIONAL_BORROW !== "0";
}

/**
 * Serving a squeeze pot from S2 keeps the roles, the position assignment and
 * the SPR, but not the ranges: S2's in-position player opened the pot, while
 * this one cold-called someone else's open or entered at the 3-bet.
 *
 * **Off by default, and it should stay off until measured.** The positional
 * borrow earned its default by numbers — 87.6% / 87.4% range overlap with S1
 * and +25.7 bb/100 over 9000 duplicate pairs. Nothing equivalent exists for
 * this one yet: `gto-library-range-overlap.ts` has to be pointed at S2's
 * in-position range with the squeeze route, and `gto-library-duplicate-match.ts`
 * has to show the borrowed solve beating the distilled model in the pots it
 * takes over. Turning it on before that would be assuming the approximation is
 * small, which is the habit this whole gate exists to break.
 *
 * What it is worth, measured end to end on a 900-hand fixed-depth six-max table
 * (`m1-reject-histogram`, both arms): takeover **27.9% → 30.7%** of postflop
 * decisions, about +3 points.
 *
 * It is not the +8 the line check alone suggests, and the gap is the point:
 * accepting the line moves 10 points out of `preflop-line-unsupported` but 11
 * points *into* `pot-off-solved-line`. The chips the folded opener left behind
 * push the pot past S2's solved 20bb, and the ±10% SPR band throws most of
 * those pots straight back out. Squeeze pots are dead-money pots by
 * construction, so the depth gate — not the line check — is the binding
 * constraint on this family. Widening the SPR band to chase them would be the
 * wrong trade; §9.4 tightened it for good reasons.
 *
 * The share tracks the bots' preflop tendencies, so treat it as an order of
 * magnitude, not a forecast.
 */
export function allowLineBorrow(): boolean {
  return process.env.GTO_ALLOW_LINE_BORROW === "1";
}

/**
 * Replay the postflop action into solver labels. Amounts in the game are
 * street totals ("raise to"), which is exactly what the tree's Bet(N)/Raise(N)
 * labels mean — but N is quoted in solver chips (20 per BB), not game chips.
 */
export function buildPostflopHistory(
  request: BotStrategyRequest,
  chipsPerBb: number,
  potScale = 1,
  /** Last street to include; the library's trees end at the turn (2). */
  throughStreet: number = request.round
): Array<{ action: string } | { card: string }> {
  const history: Array<{ action: string } | { card: string }> = [];
  for (let street = 1; street <= Math.min(request.round, throughStreet); street += 1) {
    if (street === 2) {
      history.push({ card: cardToString(request.boardCards[3]) });
    }
    request.actionHistory
      .filter((entry) => entry.round === street)
      .forEach((entry) => {
        history.push({
          action: toSolverAction(entry, request.bbChips, chipsPerBb, potScale),
        });
      });
  }
  return history;
}

function toSolverAction(
  entry: { type: string; amount?: number },
  bbChips: number,
  chipsPerBb: number,
  potScale: number
): string {
  const chips = gameChipsToSolverChips(entry.amount || 0, bbChips, chipsPerBb, potScale);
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
