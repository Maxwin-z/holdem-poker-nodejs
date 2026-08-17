import { CurrentGtoStrategyProvider } from "../bot/gto-strategy-provider";
import type {
  BotAction,
  BotStrategyChoice,
  BotStrategyProvider,
  BotStrategyRequest,
  BotStrategyResult,
} from "../bot/types";
import { solverChipsToGameChips } from "./cards";
import { getGtoLibraryClient, GtoLibraryClient, ScenarioMeta } from "./client";
import { matchScenario, ScenarioId } from "./scenario";
import { getLibraryTelemetry } from "./telemetry";

const SCENARIOS: ScenarioId[] = ["S1", "S2", "S3"];

/**
 * Serves bot decisions from the precomputed V1 library when the live state is
 * one of the solved scenarios, and defers to the existing heuristic engine
 * otherwise.
 *
 * Two deliberate properties:
 *  - Library frequencies are returned **uncalibrated**. The style and exploit
 *    multipliers in the heuristic provider exist to shape a heuristic; applying
 *    them to a solved equilibrium would just make it not an equilibrium.
 *  - Every miss is attributed to a reason and counted, so coverage is
 *    measurable rather than assumed.
 */
export class LibraryStrategyProvider implements BotStrategyProvider {
  readonly id = "gto-library-v1";

  private metas: Record<ScenarioId, ScenarioMeta> | null = null;
  private metaPromise: Promise<Record<ScenarioId, ScenarioMeta> | null> | null = null;

  constructor(
    private readonly client: GtoLibraryClient = getGtoLibraryClient(),
    private readonly fallback: BotStrategyProvider = new CurrentGtoStrategyProvider(),
    /** Also compute the heuristic answer at matched points, for comparison. */
    private readonly shadowCompare: boolean = process.env.GTO_SHADOW_COMPARE === "1"
  ) {}

  private async loadMetas(): Promise<Record<ScenarioId, ScenarioMeta> | null> {
    if (this.metas) return this.metas;
    if (!this.metaPromise) {
      this.metaPromise = (async () => {
        const entries = await Promise.all(
          SCENARIOS.map(async (scenario) => [scenario, await this.client.meta(scenario)] as const)
        );
        if (entries.some(([, meta]) => !meta)) return null;
        const metas = {} as Record<ScenarioId, ScenarioMeta>;
        entries.forEach(([scenario, meta]) => {
          metas[scenario] = meta as ScenarioMeta;
        });
        this.metas = metas;
        return this.metas;
      })();
    }
    return this.metaPromise;
  }

  async decide(request: BotStrategyRequest): Promise<BotStrategyResult | null> {
    const telemetry = getLibraryTelemetry();

    const metas = await this.loadMetas();
    if (!metas) return this.fallback.decide(request);

    const match = matchScenario(request, metas);
    if (!match.ok) {
      telemetry.recordMiss(match.reason);
      return this.fallback.decide(request);
    }

    const response = await this.client.query({
      flop: match.flop,
      scenario: match.scenario,
      hand: match.hand,
      history: match.history,
    });

    if (!response.ok || !response.actions || !response.freqs) {
      telemetry.recordQueryFailure(response.error || "unknown");
      return this.fallback.decide(request);
    }

    // A player mismatch means our replayed history diverged from the tree —
    // trusting the frequencies at that point would be reading another seat's
    // strategy, so treat it as a miss rather than a warning.
    if (response.player && response.player !== match.expectedPlayer) {
      telemetry.playerMismatches += 1;
      telemetry.recordQueryFailure("player-mismatch");
      if (process.env.GTO_DEBUG_MISMATCH === "1") {
        console.warn(
          "[gto-library] seat desync",
          JSON.stringify({
            scenario: match.scenario,
            expected: match.expectedPlayer,
            treeSays: response.player,
            actingSeat: request.sortedUsers.indexOf(request.actingToken),
            seats: request.sortedUsers.length,
            round: request.round,
            history: match.history,
            node: response.node,
          })
        );
      }
      return this.fallback.decide(request);
    }

    const meta = metas[match.scenario];
    const choices = response.actions.map((label, index) =>
      toBotChoice(label, response.freqs![index], request.bbChips, meta.chips_per_bb)
    );

    telemetry.recordHit(match.scenario);
    if (response.exact_face) telemetry.exactFace += 1;
    else telemetry.approximateFace += 1;
    if (response.translated && response.translated.length > 0) {
      telemetry.translatedActions += response.translated.length;
    }
    if (typeof response.latency_ms === "number") {
      telemetry.latenciesMs.push(response.latency_ms);
    }
    telemetry.observedPots.push(match.observed.potBb);
    telemetry.observedStacks.push(match.observed.effectiveStackBb);

    let heuristicAction: string | undefined;
    let heuristicFreqs: Record<string, number> | undefined;
    if (this.shadowCompare) {
      const shadow = await this.fallback.decide(request);
      if (shadow) {
        heuristicAction = shadow.fallbackAction;
        heuristicFreqs = {};
        shadow.choices.forEach((choice) => {
          heuristicFreqs![choice.action] =
            (heuristicFreqs![choice.action] || 0) + choice.probability;
        });
      }
      telemetry.comparisons.push({
        scenario: match.scenario,
        flop: match.flop,
        canonFlop: response.canon_flop || match.flop,
        hand: match.hand,
        street: request.round,
        player: match.expectedPlayer,
        libraryActions: response.actions,
        libraryFreqs: response.freqs,
        heuristicAction,
        heuristicFreqs,
      });
    }

    const best = choices.reduce((a, b) => (b.probability > a.probability ? b : a));

    return {
      choices,
      fallbackAction: best.action,
      source: `${this.id}:${match.scenario}`,
      diagnostics: {
        scenario: match.scenario,
        realFlop: match.flop,
        canonicalFlop: response.canon_flop,
        suitPermutation: response.perm,
        queryHand: response.query_hand,
        heroHand: match.hand,
        player: response.player,
        node: response.node,
        exactFace: response.exact_face,
        translated: response.translated,
        solverActions: response.actions,
        solverFreqs: response.freqs,
        observedPotBb: match.observed.potBb,
        observedEffectiveStackBb: match.observed.effectiveStackBb,
        latencyMs: response.latency_ms,
      },
    };
  }
}

/**
 * Solver labels carry the size in solver chips: "Bet(33)" on a 100-chip pot is
 * a third-pot bet, and at 20 chips per BB that is 1.65bb. Converting back to
 * table chips is what makes the strategy playable at any blind level.
 */
export function toBotChoice(
  label: string,
  probability: number,
  bbChips: number,
  chipsPerBb: number
): BotStrategyChoice {
  const amount = label.match(/\((\d+)\)/);
  const sizeChips = amount
    ? solverChipsToGameChips(Number(amount[1]), bbChips, chipsPerBb)
    : undefined;

  let action: BotAction;
  if (/^Check/.test(label)) action = "check";
  else if (/^Fold/.test(label)) action = "fold";
  else if (/^Call/.test(label)) action = "call";
  else if (/^AllIn/i.test(label)) action = "allin";
  else if (/^Raise/.test(label)) action = "raise";
  else action = "bet";

  return { action, probability, sizeChips };
}
