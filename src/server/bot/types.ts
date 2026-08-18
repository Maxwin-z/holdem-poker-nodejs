import type { Card } from "../../ApiType";
import type { PreflopAdvice } from "../../gto/preflop/types";
import type { PostflopAdvice } from "../../gto/postflop/types";

export type BotStyle = "standard" | "tight" | "loose";
/**
 * Which brain a bot plays with. `gto` reads the precomputed solve library
 * where the spot is covered and falls through to `model` everywhere else,
 * so the two are layers rather than alternatives.
 */
export type BotEngine = "gto" | "model";
export type BotStyleSelection = BotStyle | "random";
export type BotAction =
  | "fold"
  | "check"
  | "call"
  | "bet"
  | "raise"
  | "allin";

export interface StrategyPlayerState {
  bet: number;
  totalBets: number;
  stack: number;
  isFolded: boolean;
  isAllIn: boolean;
  hands: Card[];
}

export interface OpponentTendencies {
  sampleHands: number;
  vpip: number;
  pfr: number;
  foldToRaise: number;
  postflopFold: number;
  postflopCall: number;
  postflopAggression: number;
}

export interface BotStrategyRequest {
  round: number;
  sortedUsers: string[];
  players: Record<string, StrategyPlayerState>;
  boardCards: Card[];
  bbChips: number;
  actingToken: string;
  lastRaiserToken?: string;
  raiseCount: number;
  minimumRaiseTo: number;
  actionHistory: { round: number; type: string; token: string; amount?: number }[];
  heroPositionLabel: string;
  style: BotStyle;
  opponentTendencies?: OpponentTendencies;
}

export interface BotStrategyChoice {
  action: BotAction;
  probability: number;
  /** Total chips committed on this street after the action. */
  sizeChips?: number;
}

export interface BotStrategyResult {
  choices: BotStrategyChoice[];
  fallbackAction: BotAction;
  equityVsRange?: number;
  source: string;
  /** Structured context used to explain and audit a sampled bot decision. */
  diagnostics?: Record<string, unknown>;
  /** Immutable strategy snapshot used by hand replay. */
  advice?: PreflopAdvice | PostflopAdvice;
}

export interface BotStrategyProvider {
  readonly id: string;
  decide(
    request: BotStrategyRequest
  ): BotStrategyResult | null | Promise<BotStrategyResult | null>;
  /**
   * Guidance for a seat this provider is not playing — the human's. Optional
   * because only a provider with a stronger answer than the heuristic engine
   * has anything to add here; when it is absent, or returns null, the caller
   * keeps its own advice.
   */
  adviceFor?(
    request: BotStrategyRequest
  ): PostflopAdvice | null | Promise<PostflopAdvice | null>;
}
