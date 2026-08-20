/**
 * Types for the postflop GTO guidance engine.
 *
 * Strategy comes from the gto-poker-overlay postflop engine: a distilled
 * neural-net policy for heads-up spots plus a transparent range-aware
 * heuristic for multiway / fallback, with a soundness gate on top.
 */

import type { AdviceTrust } from "../trust";

export type PostflopStreet = "flop" | "turn" | "river";

export type PostflopAction =
  | "fold"
  | "check"
  | "call"
  | "bet"
  | "raise"
  | "allin";

export type BoardTexture =
  | "dry"
  | "semi_wet"
  | "wet"
  | "very_wet"
  | "monotone"
  | "paired_dry"
  | "paired_wet";

export interface PostflopSituation {
  street: PostflopStreet;
  /** Hero hole cards as card ids (0-51). */
  heroCards: [number, number];
  /** Community cards as card ids (3, 4, or 5). */
  board: number[];
  /** Total pot in chips (all streets so far). */
  pot: number;
  /** Highest bet on the current street in chips. */
  currentBet: number;
  /** Hero's bet on the current street in chips. */
  heroBet: number;
  /** Chips needed to call this street (currentBet - heroBet, >= 0). */
  toCall: number;
  /** Chips hero can still put in this street (stack - total committed). */
  heroRemaining: number;
  /** Big blind in chips. */
  bigBlind: number;
  /** Effective stack in big blinds (min of involved stacks). */
  effectiveStackBB: number;
  /** Non-folded, non-all-in opponents still in the hand. */
  activeVillainCount: number;
  /** Hero acts last postflop. */
  heroInPosition: boolean;
  /** Hero took the preflop betting lead (last preflop raise/all-in). */
  isPreflopAggressor: boolean;
  /** Any preflop raise happened (used to fall back to position). */
  preflopHasRaise: boolean;
  /** Pot was 3-bet+ preflop. */
  threeBetPot: boolean;
  /** Bets + raises on this street before hero's action. */
  streetBetCount: number;
  /** A raise (not just a bet) happened on this street. */
  facedRaiseThisStreet: boolean;
  /** Optional display label (e.g. "BTN", "BB"). */
  heroPositionLabel?: string;
  /** Optional raw board cards for display. */
  boardCards?: { num: number; suit: string }[];
  /**
   * Optional action-line-tracked villain range (concrete combos). When
   * present the engine measures equity against it instead of the generic
   * board-only continuing-range model.
   */
  villainRange?: [number, number][];
}

export interface PostflopActionDistribution {
  fold: number;
  check: number;
  call: number;
  bet: number;
  raise: number;
  allin: number;
}

export interface PostflopHeroAdvice {
  hand: string;
  action: PostflopAction;
  /** Probability of the recommended action (0-100). */
  frequency: number;
  sizeChips?: number;
  sizeBB?: number;
  message: string;
}

export interface ContinuingRangeCombo {
  /** Exact suited combo, e.g. ["Ah", "Kh"]. */
  cards: [string, string];
  /** Canonical hand class used for grouping, e.g. AKs / AKo / QQ. */
  handClass: string;
  /** Hero's equity against this exact combo (0-1). */
  heroEquity: number;
  win: number;
  tie: number;
  lose: number;
  samples: number;
}

export interface ContinuingRangeDetails {
  /** Full candidate count before the bounded evaluation sample. */
  candidateComboCount: number;
  /** Concrete combos that were actually evaluated. */
  evaluatedComboCount: number;
  sampled: boolean;
  combos: ContinuingRangeCombo[];
}

export interface PostflopAdvice {
  kind: "postflop";
  street: PostflopStreet;
  /** Board cards as text, e.g. ["As","Kd","7c"]. */
  board: string[];
  boardTexture: BoardTexture;
  heroPosition: "IP" | "OOP";
  heroPositionLabel: string;
  potChips: number;
  potBB: number;
  /** Chips hero needed to call at decision time (0 when not facing a bet). */
  toCallChips?: number;
  /** Same in big blinds; lets graders compute pot-odds EV from the advice. */
  toCallBB?: number;
  effectiveStackBB: number;
  /** Deterministic equity vs a random hand (0-1). */
  equityVsRandom: number;
  /** Equity vs the modeled continuing range (0-1). */
  equityVsRange?: number;
  /** Number of villain combos evaluated for the range equity. */
  equityRangeCombos?: number;
  /** Hand-group keys of the evaluated continuing range (≤ 160 combos). */
  continuingRange?: string[];
  /** Suit-aware evaluated combos and their individual equity breakdown. */
  continuingRangeDetails?: ContinuingRangeDetails;
  heroHandKey: string;
  actionDistribution: PostflopActionDistribution;
  recommended: PostflopAction;
  recommendedSizeChips?: number;
  recommendedSizeBB?: number;
  hero?: PostflopHeroAdvice;
  notes: string[];
  /** 哪些部分是近似 / 简化（当前局面下适用）。 */
  limitations: string[];
  /** 实际游戏相对 GTO 基线的偏移建议。 */
  adjustments: string[];
  reasoning: string;
  dataSource: string;
  /** How this advice was produced (model / heuristic). */
  trust?: AdviceTrust;
  /**
   * The solved strategy for the acting player's whole range at this node, one
   * entry per hand class.
   *
   * Only a library-served decision can carry this: a distilled net answers for
   * the hero's hand alone and has no range-wide strategy to show. Its presence
   * — not the trust label — is what the advice card keys the range table on, so
   * a future trust value cannot silently turn the table off.
   */
  solvedRangeStrategy?: SolvedRangeStrategy;
}

/** Per-hand-class strategy across the acting player's range. */
export interface SolvedRangeStrategy {
  /** Which seat's range this is: the player to act. */
  player: "OOP" | "IP";
  /** Solver action labels in `freqs` order, e.g. ["Check", "Bet(132)"]. */
  actions: string[];
  /** Those labels mapped to the game's own actions and chip amounts. */
  actionLabels: Array<{ action: PostflopAction; label: string; sizeChips?: number }>;
  cells: SolvedRangeCell[];
}

export interface SolvedRangeCell {
  /** Hand class, e.g. "AKs" / "JJ" / "T9o". */
  hand: string;
  /** How many combos of the class still reach this node. */
  combos: number;
  /** Reach-weighted frequencies summing to 1, aligned with `actions`. */
  freqs: number[];
}

export const POSTFLOP_ACTIONS: PostflopAction[] = [
  "fold",
  "check",
  "call",
  "bet",
  "raise",
  "allin",
];
