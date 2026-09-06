import { CurrentGtoStrategyProvider } from "../bot/gto-strategy-provider";
import { buildPostflopAdvice } from "../../gto/postflop/from-game-state";
import type {
  PostflopAdvice,
  PostflopActionDistribution,
  PostflopAction,
  SolvedRangeStrategy,
} from "../../gto/postflop/types";
import type {
  BotAction,
  BotStrategyChoice,
  BotStrategyProvider,
  BotStrategyRequest,
  BotStrategyResult,
} from "../bot/types";
import { cardToId } from "../../gto/postflop/cards";
import { evaluateHand } from "../../gto/postflop/hand-eval";
import { cardToString, permuteCardString, solverChipsToGameChips } from "./cards";
// Type-only: importing `client` for its value would drag `child_process` into
// the Cloudflare Worker bundle, where the provider has to run against the HTTP
// client instead. Type imports are erased at compile time, so this is free.
import type { LibraryQueryResponse, ScenarioMeta } from "./client";
import type { LibraryClient } from "./library-client";
// Type-only for the same reason: the wasm resolver reads its binary with `fs`.
import type { RiverAction, RiverResolution, RiverResolver } from "./river-resolver";
import { ALL_SCENARIOS, matchScenario, MatchOptions, ScenarioId, ScenarioMatch, ScenarioMetas } from "./scenario";
import { getLibraryTelemetry } from "./telemetry";

const SCENARIOS: ScenarioId[] = ALL_SCENARIOS;

/**
 * One console line per decision saying whether the library served it and why.
 *
 * The counters in `telemetry.ts` answer "how often" but nobody reads them
 * during a hand, and every miss looks identical from the outside: the card
 * just says 简化规则. `matchScenario` already builds the numbers that explain
 * a rejection (observed pot/stack/SPR against the solved ones) and then throws
 * them away — this prints them at the moment the decision is made.
 *
 * Off unless `GTO_LIBRARY_DEBUG=1`: production serves ~1.8 QPS at a hundred
 * tables and this would be a line per decision. Read at call time, not module
 * load, so a test can flip it.
 */
function debug(event: string, fields: Record<string, unknown>) {
  if (process.env.GTO_LIBRARY_DEBUG !== "1") return;
  const body = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  console.log(`[gto-library] ${event} ${body}`);
}

/** Who is asking, for the debug line. Never includes hole cards. */
function who(request: BotStrategyRequest): Record<string, unknown> {
  return {
    seat: request.heroPositionLabel,
    street: ["preflop", "flop", "turn", "river"][request.round] || request.round,
    seats: request.sortedUsers.length,
  };
}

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

  private metas: ScenarioMetas | null = null;
  private metaPromise: Promise<ScenarioMetas | null> | null = null;

  constructor(
    private readonly client: LibraryClient,
    private readonly fallback: BotStrategyProvider = new CurrentGtoStrategyProvider(),
    /** Also compute the heuristic answer at matched points, for comparison. */
    private readonly shadowCompare: boolean = process.env.GTO_SHADOW_COMPARE === "1",
    /**
     * Solves river decisions on covered lines from the library's turn-node
     * reach ranges. Without one, the river stays `river-not-in-library` and
     * falls back exactly as before.
     */
    private readonly riverResolver: RiverResolver | null = null
  ) {}

  /**
   * Which scenarios this library carries. Availability drives the matcher: the
   * production HTTP library only has S1/S2/S3, the local sidecar on the USB
   * disk has all nine, and a scenario whose meta is missing is simply never
   * matched. Only a library with none of them counts as unavailable.
   */
  private async loadMetas(): Promise<ScenarioMetas | null> {
    if (this.metas) return this.metas;
    if (!this.metaPromise) {
      this.metaPromise = (async () => {
        const entries = await Promise.all(
          SCENARIOS.map(async (scenario) => {
            try {
              return [scenario, await this.client.meta(scenario)] as const;
            } catch {
              return [scenario, null] as const;
            }
          })
        );
        const metas: ScenarioMetas = {};
        entries.forEach(([scenario, meta]) => {
          if (meta) metas[scenario] = meta as ScenarioMeta;
        });
        if (Object.keys(metas).length === 0) return null;
        this.metas = metas;
        return this.metas;
      })();
    }
    return this.metaPromise;
  }

  async decide(request: BotStrategyRequest): Promise<BotStrategyResult | null> {
    const solved = await this.lookup(request);
    if (!solved) return this.fallback.decide(request);
    const { match, response, choices } = solved;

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
      getLibraryTelemetry().comparisons.push({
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
      source: `${this.id}:${match.scenario}${match.riverResolved ? ":river" : ""}${match.borrowed ? ":approx" : ""}`,
      advice: buildLibraryAdvice(request, match, response, choices),
      diagnostics: {
        scenario: match.scenario,
        borrowedFromHeadsUp: match.borrowed,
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

  /**
   * The same lookup a bot decision makes, for the seat a human is sitting in.
   *
   * Without this the library only ever answers when a bot is to act: a human in
   * the identical spot got the heuristic engine's guidance, and — because review
   * grades a human decision against whatever advice was published at the time —
   * their hand history could never carry `trust=solved` even where a solve
   * existed. Returns null on any miss, which leaves the caller on the heuristic.
   */
  async adviceFor(request: BotStrategyRequest): Promise<PostflopAdvice | null> {
    // A human seat keeps the big-blind depth band (see `STACK_TOLERANCE` in
    // scenario.ts); a bot decision is gated on SPR alone.
    const solved = await this.lookup(request, { forHumanAdvice: true });
    if (!solved) return null;
    const advice = buildLibraryAdvice(
      request,
      solved.match,
      solved.response,
      solved.choices
    );
    if (!advice) return null;
    const rangeStrategy = await this.solvedRangeStrategy(request, solved);
    return rangeStrategy ? { ...advice, solvedRangeStrategy: rangeStrategy } : advice;
  }

  /**
   * The acting range's strategy at this node, for the advice card's range table.
   *
   * Asked for only after a query has already hit, for two reasons. It keeps the
   * extra traffic proportional to *served* decisions rather than to every gate
   * rejection — the HTTP library is rate limited by a token bucket — and a
   * decision that could not be answered has no card to hang the table on.
   *
   * Every failure path returns null and the advice ships without the table. An
   * older library build does not know the op at all, so "no grid" has to be an
   * ordinary outcome rather than a broken decision.
   */
  private async solvedRangeStrategy(
    request: BotStrategyRequest,
    solved: LibraryLookup
  ): Promise<SolvedRangeStrategy | null> {
    if (!this.client.strategy) return null;
    const { match } = solved;
    try {
      const raw = await this.client.strategy(match.flop, match.scenario, match.history);
      if (!raw || !raw.cells.length) return null;
      // The table is labelled as the hero's own range, so reading another
      // seat's strategy into it would be worse than showing nothing.
      if (raw.player !== match.expectedPlayer) {
        getLibraryTelemetry().playerMismatches += 1;
        return null;
      }
      const metas = this.metas;
      const chipsPerBb = metas?.[match.scenario]?.chips_per_bb ?? 20;
      return {
        player: raw.player,
        actions: raw.actions,
        actionLabels: raw.actions.map((label) => {
          const choice = toBotChoice(
            label,
            0,
            request.bbChips,
            chipsPerBb,
            match.potScale
          );
          return {
            action: choice.action as PostflopAction,
            label,
            sizeChips: choice.sizeChips,
          };
        }),
        cells: raw.cells.map((cell) => ({
          hand: cell.hand,
          combos: cell.combos,
          freqs: cell.freqs,
        })),
      };
    } catch (e) {
      return null;
    }
  }

  /**
   * Gate, query, and validate — everything the two entry points share. A null
   * return means the spot is not served; the reason has already been counted.
   */
  private async lookup(
    request: BotStrategyRequest,
    options: MatchOptions = {}
  ): Promise<LibraryLookup | null> {
    const telemetry = getLibraryTelemetry();

    const metas = await this.loadMetas();
    if (!metas) {
      // Without this the counters stay at zero and "the library is unreachable"
      // is indistinguishable from "the gate rejected every spot" — both look
      // like a silent fallback to the heuristic engine. It is the difference
      // between a broken deployment and a working one, so it has to be named.
      telemetry.recordQueryFailure("library-unreachable");
      debug("unreachable", { ...who(request), client: this.client.status });
      return null;
    }

    const match = matchScenario(request, metas, {
      ...options,
      allowRiver: !!this.riverResolver && process.env.GTO_RIVER_RESOLVE !== "0",
    });
    if (!match.ok) {
      telemetry.recordMiss(match.reason);
      debug("miss", { ...who(request), reason: match.reason, detail: match.detail });
      return null;
    }

    if (match.river) {
      return this.resolveRiver(request, match, match.river, metas[match.scenario]!, options);
    }

    let response = await this.client.query({
      flop: match.flop,
      scenario: match.scenario,
      hand: match.hand,
      history: match.history,
    });

    // A human holding a hand the solved range never reaches (a bot cannot:
    // it plays the same chart). On the flop and turn the library has nothing
    // for that combo, so the advice borrows the strategy of the closest hand
    // that *is* in range — same made hand where possible, nearest strength
    // otherwise — and says so. The river path solves the hand itself instead.
    let substituteHand: string | undefined;
    if (
      options.forHumanAdvice &&
      !response.ok &&
      /不在.*到达范围/.test(response.error || "") &&
      this.client.strategy
    ) {
      const substitute = await this.substituteHand(request, match);
      if (substitute) {
        const retry = await this.client.query({
          flop: match.flop,
          scenario: match.scenario,
          hand: substitute,
          history: match.history,
        });
        if (retry.ok && retry.actions && retry.freqs) {
          response = retry;
          substituteHand = substitute;
          telemetry.substituteHands += 1;
        }
      }
    }

    if (!response.ok || !response.actions || !response.freqs) {
      telemetry.recordQueryFailure(response.error || "unknown");
      debug("query-failed", {
        ...who(request),
        scenario: match.scenario,
        flop: match.flop,
        error: response.error || "unknown",
      });
      return null;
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
      return null;
    }

    const meta = metas[match.scenario]!;
    const choices = response.actions.map((label, index) =>
      toBotChoice(
        label,
        response.freqs![index],
        request.bbChips,
        meta.chips_per_bb,
        match.potScale
      )
    );

    telemetry.recordHit(match.scenario);
    // Counted separately so "how much is the line borrow actually serving" is a
    // number in the coverage report rather than a guess from the hit total.
    if (match.lineBorrowed) telemetry.lineBorrowedHits += 1;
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
    debug("hit", {
      ...who(request),
      scenario: match.scenario,
      flop: `${match.flop}${response.canon_flop ? `→${response.canon_flop}` : ""}`,
      node: response.node,
      player: response.player,
      face: response.exact_face ? "exact" : "cluster-rep",
      borrowed: match.borrowed ? (match.lineBorrowed ? "line" : "position") : undefined,
      spr: match.observed.spr.toFixed(2),
      actions: response.actions.join("/"),
      freqs: response.freqs.map((f) => `${Math.round(f * 100)}%`).join("/"),
      latencyMs: response.latency_ms,
    });

    return {
      match: substituteHand ? { ...match, substituteHand } : match,
      response: { ...response, actions: response.actions, freqs: response.freqs },
      choices,
    };
  }

  /**
   * The in-range hand whose made hand on this board is closest to hero's
   * (same category first, then nearest strength), rendered in real suits for
   * a library query. Null when the range grid is unavailable or empty.
   */
  private async substituteHand(request: BotStrategyRequest, match: ScenarioMatch): Promise<string | null> {
    try {
      const grid = await this.client.strategy!(match.flop, match.scenario, match.history);
      if (!grid || grid.player !== match.expectedPlayer || !grid.cells.length) return null;
      const board = request.boardCards.slice(0, match.river ? 5 : request.round >= 2 ? 4 : 3);
      const boardIds = board.map(cardToId);
      const hero = request.players[request.actingToken].hands.slice(0, 2);
      const heroRank = evaluateHand([...hero.map(cardToId), ...boardIds]);
      const heroCategory = Math.floor(heroRank / 1_000_000);
      const blocked = new Set(boardIds);
      const RANKS = "23456789TJQKA";
      const SUITS = ["c", "d", "h", "s"];
      let best: { hand: string; score: number } | null = null;
      for (const cell of grid.cells) {
        if (!(cell.weight > 0) || cell.combos <= 0) continue;
        const r1 = RANKS.indexOf(cell.hand[0]);
        const r2 = RANKS.indexOf(cell.hand[1]);
        if (r1 < 0 || r2 < 0) continue;
        const pairs: Array<[number, number]> = [];
        if (r1 === r2) {
          for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) pairs.push([r1 * 4 + a, r1 * 4 + b]);
        } else if (cell.hand[2] === "s") {
          for (let s = 0; s < 4; s++) pairs.push([r1 * 4 + s, r2 * 4 + s]);
        } else {
          for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) if (a !== b) pairs.push([r1 * 4 + a, r2 * 4 + b]);
        }
        for (const [c1, c2] of pairs) {
          if (blocked.has(c1) || blocked.has(c2)) continue;
          const rank = evaluateHand([c1, c2, ...boardIds]);
          const category = Math.floor(rank / 1_000_000);
          // Same made hand beats a nearer number in another category: a pair
          // and a flush draw may sit close in rank and play nothing alike.
          const score = Math.abs(rank - heroRank) + (category === heroCategory ? 0 : 5_000_000);
          if (!best || score < best.score) {
            const toCard = (id: number) => cardToString({ num: (id >> 2) + 2, suit: SUITS[id & 3] } as never);
            best = { hand: toCard(c1) + toCard(c2), score };
          }
        }
      }
      return best ? best.hand : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * A river decision on a covered line: the library carries the reach ranges
   * up to the end of the turn, the resolver solves the river from there with
   * the real pot and stacks. Everything downstream (choices, advice card,
   * telemetry) is the same shape as a library hit, with its own labels.
   */
  private async resolveRiver(
    request: BotStrategyRequest,
    match: ScenarioMatch,
    river: NonNullable<ScenarioMatch["river"]>,
    meta: ScenarioMeta,
    options: MatchOptions
  ): Promise<LibraryLookup | null> {
    const telemetry = getLibraryTelemetry();
    const resolver = this.riverResolver!;
    const reach = await this.client.weights(match.flop, match.scenario, match.history);
    if (!reach) {
      telemetry.recordMiss("river-reach-unavailable");
      debug("miss", { ...who(request), reason: "river-reach-unavailable", scenario: match.scenario });
      return null;
    }
    // Everything the reach weights are combined with has to be in the same
    // canonical suit space the sidecar put the flop into.
    const perm = reach.perm;
    const board = reach.canonFlop + permuteCardString(river.turnCard, perm) + permuteCardString(river.riverCard, perm);
    const heroCards = match.hand.match(/.{2}/g) || [];
    const hand = heroCards.map((c) => permuteCardString(c, perm)).join("");

    let resolution: RiverResolution | null;
    try {
      resolution = await resolver.resolve({
        board,
        reach: { oop: reach.oop, ip: reach.ip },
        pot: river.potChips,
        stack: river.stackChips,
        hero: match.expectedPlayer,
        hand,
        riverActions: river.actions as RiverAction[],
        // A bot's hand is always inside the solved range (it plays the same
        // chart). A human's may not be; their advice is then the best response
        // to the equilibrium, labelled as such below.
        epsilonHand: options.forHumanAdvice ? 0.001 : undefined,
      });
    } catch (e) {
      telemetry.recordMiss("river-resolve-failed");
      debug("miss", { ...who(request), reason: "river-resolve-failed", error: e instanceof Error ? e.message : String(e) });
      return null;
    }
    if (!resolution) {
      telemetry.recordMiss("river-resolve-failed");
      debug("miss", { ...who(request), reason: "river-resolve-failed", scenario: match.scenario, board });
      return null;
    }

    const solved = resolution;
    const choices = solved.actions.map((label, index) =>
      toBotChoice(label, solved.freqs[index], request.bbChips, meta.chips_per_bb, 1)
    );
    telemetry.recordHit(match.scenario);
    telemetry.riverResolvedHits += 1;
    telemetry.riverSolveMs.push(resolution.latencyMs);
    if (resolution.heroWeightAdded) telemetry.riverEpsilonHands += 1;
    if (match.lineBorrowed) telemetry.lineBorrowedHits += 1;
    debug("hit", {
      ...who(request),
      scenario: match.scenario,
      river: board,
      node: resolution.node,
      player: resolution.player,
      iterations: resolution.iterations,
      expl: resolution.exploitabilityPct.toFixed(3),
      epsilonHand: resolution.heroWeightAdded || undefined,
      actions: resolution.actions.join("/"),
      freqs: resolution.freqs.map((f) => `${Math.round(f * 100)}%`).join("/"),
      latencyMs: resolution.latencyMs,
    });
    return {
      match: { ...match, riverResolved: true, riverEpsilonHand: resolution.heroWeightAdded },
      response: {
        ok: true,
        actions: resolution.actions,
        freqs: resolution.freqs,
        player: resolution.player,
        node: resolution.node,
        canon_flop: reach.canonFlop,
        perm,
        exact_face: true,
        latency_ms: resolution.latencyMs,
      },
      choices,
    };
  }
}

interface LibraryLookup {
  match: ScenarioMatch & { riverResolved?: boolean; riverEpsilonHand?: boolean; substituteHand?: string };
  /** Narrowed: `lookup` only returns once the strategy arrays are present. */
  response: LibraryQueryResponse & { actions: string[]; freqs: number[] };
  choices: BotStrategyChoice[];
}

/**
 * Build the strategy snapshot that hand replay renders.
 *
 * The heuristic engine already derives the board texture, equities and range
 * reads for the same spot, so that scaffold is reused and only the strategy
 * itself is replaced by the solved frequencies. Without this, a library-served
 * decision would show an empty card in review — which is half of what the
 * library is for.
 */
/**
 * Name the approximation in the data source rather than collapsing every kind
 * of borrow into one word: a six-max table served from a two-handed solve and
 * a squeeze pot served from S2 are different trades, and a coverage report that
 * cannot separate them cannot tell you which one to stop making.
 */
function borrowLabel(match: { borrowed: boolean; lineBorrowed?: boolean }): string {
  if (!match.borrowed) return "";
  // The six-max borrow keeps the label it has always had, so existing reports
  // and logs stay comparable; only the new trade gets a new name.
  return match.lineBorrowed ? " (borrowed: line)" : " (borrowed)";
}

function buildLibraryAdvice(
  request: BotStrategyRequest,
  match: {
    scenario: ScenarioId;
    flop: string;
    expectedPlayer: "OOP" | "IP";
    borrowed: boolean;
    lineBorrowed?: boolean;
    riverResolved?: boolean;
    riverEpsilonHand?: boolean;
    /** The in-range hand whose strategy stands in for hero's out-of-range one. */
    substituteHand?: string;
    hand?: string;
  },
  response: { actions?: string[]; freqs?: number[]; canon_flop?: string; exact_face?: boolean },
  choices: BotStrategyChoice[]
): PostflopAdvice | undefined {
  const scaffold = buildPostflopAdvice({
    round: request.round,
    sortedUsers: request.sortedUsers,
    players: request.players,
    boardCards: request.boardCards,
    bbChips: request.bbChips,
    actingToken: request.actingToken,
    actionHistory: request.actionHistory,
    heroPositionLabel: request.heroPositionLabel,
  });
  if (!scaffold) return undefined;

  const distribution: PostflopActionDistribution = {
    fold: 0,
    check: 0,
    call: 0,
    bet: 0,
    raise: 0,
    allin: 0,
  };
  choices.forEach((choice) => {
    distribution[choice.action as keyof PostflopActionDistribution] +=
      choice.probability * 100;
  });

  const best = choices.reduce((a, b) => (b.probability > a.probability ? b : a));
  // The distribution has one slot per action, but a solved strategy mixes
  // several bet sizes at one node; keep the per-size split as a note so review
  // does not silently lose it.
  const sizeBreakdown = (response.actions || [])
    .map((label, index) => `${label} ${(((response.freqs || [])[index] || 0) * 100).toFixed(1)}%`)
    .join(" / ");

  return {
    ...scaffold,
    heroPosition: match.expectedPlayer,
    actionDistribution: distribution,
    recommended: best.action as PostflopAction,
    recommendedSizeChips: best.sizeChips,
    recommendedSizeBB:
      best.sizeChips !== undefined ? best.sizeChips / request.bbChips : undefined,
    dataSource: `gto-library-v1 ${match.scenario}${match.riverResolved ? " + river re-solve" : ""}${borrowLabel(match)}`,
    // 借用来的解不能标成 "solved"。位置与底池类型对得上，但范围是别的局面的，
    // 把它呈现成精确解正是这个项目一路在躲的那类错误。范围外手牌的河牌建议
    // 是对均衡的最优回应，同样不是均衡本身。
    trust: match.borrowed || match.riverEpsilonHand || match.substituteHand ? "solved-approx" : "solved",
    notes: [
      match.riverResolved
        ? `河牌实时重解（剧本 ${match.scenario} 的转牌到达范围 + 真实底池/后手，可利用度 ≤ 0.5% 底池）`
        : `预计算解 ${match.scenario}（${match.flop} → 同构类 ${response.canon_flop}）`,
      ...(match.substituteHand ? [`手牌 ${match.hand} 不在该剧本的到达范围内，采用牌力最接近的范围内手牌 ${match.substituteHand} 的策略`] : []),
      `求解器频率：${sizeBreakdown}`,
      ...scaffold.notes,
    ],
    limitations: [
      ...(match.riverEpsilonHand
        ? ["这手牌不在该剧本的翻前到达范围内：建议是对对手均衡策略的最优回应，不是均衡本身，不适用 0.5% 底池的验收"]
        : []),
      ...(match.substituteHand
        ? ["这手牌不在该剧本的翻前到达范围内：建议借用牌力最接近的范围内手牌的策略，是近似，不适用 0.5% 底池的验收"]
        : []),
      // Two different approximations can be live at once — a squeeze pot at a
      // six-max table is both — and they cost different things, so review has
      // to see each one that actually applies rather than whichever won a
      // ternary.
      ...(request.sortedUsers.length !== 2
        ? ["六人桌借用单挑解：位置与底池类型相同，但范围不同，策略为近似"]
        : []),
      ...(match.lineBorrowed
        ? [
            "squeeze 底池借用 S2：角色、位置与 SPR 都对得上，但库里的有位置方是" +
              "开池的人，这里是冷跟或直接跟 3bet 的人，范围不同，策略为近似",
          ]
        : []),
      ...(response.exact_face === false ? ["牌面用了聚类代表面，策略为近似"] : []),
      ...(match.riverResolved ? [] : ["河牌不在库内，该街由实时重解给出；重解不可用时回落到启发式引擎"]),
      ...scaffold.limitations,
    ],
    reasoning: match.riverResolved
      ? `此河牌决策点由实时重解给出（剧本 ${match.scenario} 的转牌到达范围，真实底池与后手，` +
        `可利用度 ≤ 0.5% 底池），非启发式估计。`
      : `此决策点由 V1 预计算库直接给出（剧本 ${match.scenario}，` +
        `可利用度 ≤ 0.5% 底池），非启发式估计。`,
  };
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
  chipsPerBb: number,
  /** `ScenarioMatch.potScale`; 1 when the live pot is the solved one. */
  potScale = 1
): BotStrategyChoice {
  const amount = label.match(/\((\d+)\)/);
  const sizeChips = amount
    ? solverChipsToGameChips(Number(amount[1]), bbChips, chipsPerBb, potScale)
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
