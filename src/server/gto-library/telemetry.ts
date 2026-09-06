import type { RejectReason, ScenarioId } from "./scenario";

export interface ShadowComparison {
  scenario: ScenarioId;
  flop: string;
  canonFlop: string;
  hand: string;
  street: number;
  player: "OOP" | "IP";
  libraryActions: string[];
  libraryFreqs: number[];
  heuristicAction?: string;
  heuristicFreqs?: Record<string, number>;
}

/** Counters behind the coverage section of the integration report. */
export class LibraryTelemetry
{
  hitsByScenario: Record<string, number> = {};
  missesByReason: Record<string, number> = {};
  /** Library matched the state but the query itself failed (out of range, etc). */
  queryFailures: Record<string, number> = {};
  exactFace = 0;
  approximateFace = 0;
  /** Hits served by borrowing S2 for a squeeze pot (GTO_ALLOW_LINE_BORROW). */
  lineBorrowedHits = 0;
  /** River decisions answered by the real-time re-solve (counted in hitsByScenario too). */
  riverResolvedHits = 0;
  /** River decisions where hero's hand was outside the reach range and was added at epsilon weight. */
  riverEpsilonHands = 0;
  riverSolveMs: number[] = [];
  /** Flop/turn advice for a human whose hand was outside the range, served with the closest in-range hand's strategy. */
  substituteHands = 0;
  translatedActions = 0;
  playerMismatches = 0;
  latenciesMs: number[] = [];
  comparisons: ShadowComparison[] = [];
  observedPots: number[] = [];
  observedStacks: number[] = [];

  recordHit(scenario: ScenarioId) {
    this.hitsByScenario[scenario] = (this.hitsByScenario[scenario] || 0) + 1;
  }

  recordMiss(reason: RejectReason) {
    this.missesByReason[reason] = (this.missesByReason[reason] || 0) + 1;
  }

  recordQueryFailure(error: string) {
    const key = classifyError(error);
    this.queryFailures[key] = (this.queryFailures[key] || 0) + 1;
  }

  get totalHits(): number {
    return Object.values(this.hitsByScenario).reduce((a, b) => a + b, 0);
  }

  get totalMisses(): number {
    return Object.values(this.missesByReason).reduce((a, b) => a + b, 0);
  }

  get totalQueryFailures(): number {
    return Object.values(this.queryFailures).reduce((a, b) => a + b, 0);
  }

  percentile(p: number): number {
    if (this.latenciesMs.length === 0) return 0;
    const sorted = [...this.latenciesMs].sort((a, b) => a - b);
    const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return sorted[index];
  }

  reset() {
    this.hitsByScenario = {};
    this.missesByReason = {};
    this.queryFailures = {};
    this.exactFace = 0;
    this.approximateFace = 0;
    this.lineBorrowedHits = 0;
    this.riverResolvedHits = 0;
    this.riverEpsilonHands = 0;
    this.riverSolveMs = [];
    this.substituteHands = 0;
    this.translatedActions = 0;
    this.playerMismatches = 0;
    this.latenciesMs = [];
    this.comparisons = [];
    this.observedPots = [];
    this.observedStacks = [];
  }
}

function classifyError(error: string): string {
  // Not a per-hand failure: the library never answered its startup handshake,
  // so nothing after it can work. Falling into "other" would bury exactly the
  // one signal that separates a broken deployment from a working one.
  if (error === "library-unreachable") return error;
  if (/不在.*到达范围/.test(error)) return "hand-out-of-range";
  if (/无法映射动作/.test(error)) return "action-unmappable";
  if (/不可能发出/.test(error)) return "impossible-deal";
  if (/终局/.test(error)) return "terminal-node";
  if (/timeout|exited|spawn/i.test(error)) return "sidecar-unavailable";
  return "other";
}

let shared = new LibraryTelemetry();

export function getLibraryTelemetry(): LibraryTelemetry {
  return shared;
}

export function resetLibraryTelemetry() {
  shared = new LibraryTelemetry();
  return shared;
}
