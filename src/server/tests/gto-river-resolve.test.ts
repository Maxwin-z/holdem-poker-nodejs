/**
 * River re-solve: the library's trees stop at the turn, so a river decision on
 * a covered line is solved on the spot from the turn-node reach ranges.
 *
 * The solver itself is the vendored MIT wasm; what these tests pin is the
 * plumbing that has bitten this project before — suit permutations, history
 * navigation, chip units — plus the two product claims: a distribution comes
 * back inside the latency budget, and a human's out-of-range hand gets a
 * labelled best response instead of nothing.
 */
import { assert } from "chai";
import { WasmRiverResolver, comboIndex, cardIdOf, rangeString } from "../gto-library/river-resolver";
import { LibraryStrategyProvider, toBotChoice } from "../gto-library/provider";
import type { LibraryClient, ReachWeights } from "../gto-library/library-client";
import type { LibraryQueryResponse, ScenarioMeta } from "../gto-library/client";
import { permuteCardString } from "../gto-library/cards";
import { getLibraryTelemetry, resetLibraryTelemetry } from "../gto-library/telemetry";
import type { BotStrategyRequest } from "../bot/types";

const RANKS = "__23456789TJQKA";
const card = (c: string) => ({ num: RANKS.indexOf(c[0]), suit: c[1] });
const cards = (s: string) => (s.match(/.{2}/g) || []).map(card);

/** A 1326 weight vector holding every combo of the given hand classes at 1.0. */
function classesToWeights(classes: string[]): number[] {
  const w = new Array(1326).fill(0);
  const R = "23456789TJQKA";
  for (const cls of classes) {
    const r1 = R.indexOf(cls[0]);
    const r2 = R.indexOf(cls[1]);
    const add = (a: number, b: number) => (w[comboIndex(a, b)] = 1);
    if (r1 === r2) for (let s1 = 0; s1 < 4; s1++) for (let s2 = s1 + 1; s2 < 4; s2++) add(r1 * 4 + s1, r1 * 4 + s2);
    else if (cls[2] === "s") for (let s = 0; s < 4; s++) add(r1 * 4 + s, r2 * 4 + s);
    else for (let s1 = 0; s1 < 4; s1++) for (let s2 = 0; s2 < 4; s2++) if (s1 !== s2) add(r1 * 4 + s1, r2 * 4 + s2);
  }
  return w;
}

const OOP_CLASSES = ["AA", "KK", "QQ", "JJ", "TT", "99", "88", "AKs", "AQs", "AJs", "KQs", "QJs", "JTs", "T9s", "98s", "AKo", "AQo", "KQo", "76s", "65s", "A5s", "A4s"];
const IP_CLASSES = ["AA", "KK", "QQ", "JJ", "TT", "99", "88", "77", "66", "AKs", "AQs", "AJs", "ATs", "KQs", "KJs", "QJs", "JTs", "T9s", "98s", "87s", "AKo", "AQo", "AJo", "KQo", "K9s", "Q9s", "J9s", "A9s", "A8s", "A7s", "A6s", "A5s", "A4s", "A3s", "A2s"];

describe("river re-solve", () => {
  const resolver = new WasmRiverResolver();

  it("returns a legal river distribution inside the budget", async () => {
    const started = Date.now();
    const r = await resolver.resolve({
      board: "7c6c5cKd2s",
      reach: { oop: classesToWeights(OOP_CLASSES), ip: classesToWeights(IP_CLASSES) },
      pot: 166,
      stack: 1917,
      hero: "OOP",
      hand: "AhKh",
      riverActions: [],
    });
    assert.ok(r, "no resolution");
    assert.closeTo(r!.freqs.reduce((a, b) => a + b, 0), 1, 1e-6);
    assert.deepEqual(r!.actions.map((a) => a.replace(/\(.*\)/, "")), ["Check", "Bet", "Bet", "AllIn"]);
    assert.isBelow(r!.exploitabilityPct, 1.0);
    assert.isBelow(Date.now() - started, 5000);
    assert.equal(r!.player, "OOP");
    assert.isFalse(r!.heroWeightAdded);
  });

  it("walks the river actions already taken and offers the facing-bet menu", async () => {
    const r = await resolver.resolve({
      board: "7c6c5cKd2s",
      reach: { oop: classesToWeights(OOP_CLASSES), ip: classesToWeights(IP_CLASSES) },
      pot: 166,
      stack: 1917,
      hero: "OOP",
      hand: "AcAd",
      // OOP checked, IP bet 41% of the pot (an off-menu size): the tree must
      // contain that exact line, so hero now chooses among fold/call/raise.
      riverActions: [
        { player: "OOP", type: "check" },
        { player: "IP", type: "bet", amountTo: 68 },
      ],
    });
    assert.ok(r, "no resolution");
    const labels = r!.actions.map((a) => a.replace(/\(.*\)/, ""));
    assert.include(labels, "Fold");
    assert.include(labels, "Call");
    assert.include(labels, "Raise");
    // Aces facing a small river bet never fold.
    assert.isBelow(r!.freqs[labels.indexOf("Fold")], 0.05);
    // Raise labels are street totals in solver chips, so a raise must exceed the bet.
    const raise = r!.actions.find((a) => a.startsWith("Raise"))!;
    assert.isAbove(Number(raise.match(/\((\d+)\)/)![1]), 68);
  });

  it("is invariant under a consistent suit permutation", async () => {
    // Permute every suit (c<->h, d<->s) in the board, both ranges and the hand:
    // the game is identical, so the distribution must be identical.
    const perm = [2, 3, 0, 1];
    const permuteWeights = (w: number[]) => {
      const out = new Array(1326).fill(0);
      for (let a = 0; a < 52; a++) {
        for (let b = a + 1; b < 52; b++) {
          const v = w[comboIndex(a, b)];
          if (!(v > 0)) continue;
          const pa = (a >> 2) * 4 + perm[a & 3];
          const pb = (b >> 2) * 4 + perm[b & 3];
          out[comboIndex(pa, pb)] = v;
        }
      }
      return out;
    };
    const oop = classesToWeights(OOP_CLASSES);
    const ip = classesToWeights(IP_CLASSES);
    const base = await resolver.resolve({ board: "KhQh4h9s2c", reach: { oop, ip }, pot: 166, stack: 1917, hero: "IP", hand: "AhJh", riverActions: [{ player: "OOP", type: "check" }] });
    const board = ("KhQh4h9s2c".match(/.{2}/g) || []).map((c) => permuteCardString(c, perm)).join("");
    const hand = ("AhJh".match(/.{2}/g) || []).map((c) => permuteCardString(c, perm)).join("");
    const permuted = await resolver.resolve({ board, reach: { oop: permuteWeights(oop), ip: permuteWeights(ip) }, pot: 166, stack: 1917, hero: "IP", hand, riverActions: [{ player: "OOP", type: "check" }] });
    assert.ok(base && permuted);
    assert.deepEqual(permuted!.actions, base!.actions);
    permuted!.freqs.forEach((f, i) => assert.closeTo(f, base!.freqs[i], 1e-4));
    // And the permuted hand is a flush on the permuted board just as the original was.
    assert.equal(board, "KcQc4c9d2h");
    assert.equal(hand, "AcJc");
  });

  it("adds an out-of-range hero hand at epsilon weight and says so", async () => {
    const oop = classesToWeights(OOP_CLASSES);
    const heroIdx = comboIndex(cardIdOf("7d"), cardIdOf("2h"));
    assert.equal(oop[heroIdx], 0);
    const denied = await resolver.resolve({ board: "7c6c5cKd2s", reach: { oop, ip: classesToWeights(IP_CLASSES) }, pot: 166, stack: 1917, hero: "OOP", hand: "7d2h", riverActions: [] });
    assert.isNull(denied, "a bot's out-of-range hand is not served");
    const r = await resolver.resolve({ board: "7c6c5cKd2s", reach: { oop, ip: classesToWeights(IP_CLASSES) }, pot: 166, stack: 1917, hero: "OOP", hand: "7d2h", riverActions: [], epsilonHand: 0.001 });
    assert.ok(r);
    assert.isTrue(r!.heroWeightAdded);
    assert.closeTo(r!.freqs.reduce((a, b) => a + b, 0), 1, 1e-6);
  });

  it("formats ranges the solver parses (explicit combos, high card first, weights scaled to 1)", () => {
    const w = new Array(1326).fill(0);
    w[comboIndex(cardIdOf("Ah"), cardIdOf("Kh"))] = 0.5;
    w[comboIndex(cardIdOf("2c"), cardIdOf("3d"))] = 1;
    const s = rangeString(w);
    assert.include(s, "AhKh:0.5000");
    assert.include(s, "3d2c:1.0000");
  });
});

describe("river re-solve through the provider", () => {

  /** A library stub: S1 metas, and reach weights for the one turn node the test walks to. */
  function stubClient(): LibraryClient & { weightsCalls: Array<{ history: unknown }> } {
    const meta: ScenarioMeta = { chips_per_bb: 20, starting_pot_bb: 5, effective_stack_bb: 97.5, preflop_line: "SB open 2.5x, BB call", faces: 1755 } as ScenarioMeta;
    const weightsCalls: Array<{ history: unknown }> = [];
    return {
      disabled: false,
      status: "stub",
      latencies: [],
      weightsCalls,
      async query(): Promise<LibraryQueryResponse> {
        return { ok: false, error: "the stub only serves the river" };
      },
      async meta() {
        return meta;
      },
      async combos() {
        return null;
      },
      async weights(flop: string, _scenario: string, history): Promise<ReachWeights | null> {
        weightsCalls.push({ history });
        // The sidecar canonicalises KhQh4h to KcQc4c with perm h->c, c->h.
        return { oop: classesToWeights(OOP_CLASSES), ip: classesToWeights(IP_CLASSES), node: 42, canonFlop: "KcQc4c", perm: [2, 1, 0, 3] };
      },
      shutdown() {},
    };
  }

  function riverRequest(acting: "sb" | "bb", hand: string, riverActions: BotStrategyRequest["actionHistory"] = []): BotStrategyRequest {
    // Heads-up, 20-chip big blind, solver chips are exactly game chips here.
    const players: BotStrategyRequest["players"] = {};
    for (const t of ["sb", "bb"]) {
      players[t] = { bet: 0, totalBets: 116, stack: 2000, isFolded: false, isAllIn: false, hands: cards(t === acting ? hand : "2c3d") };
    }
    for (const a of riverActions) {
      if (typeof a.amount === "number") {
        players[a.token].bet = a.amount;
        players[a.token].totalBets = 116 + a.amount;
      }
    }
    return {
      round: 3,
      sortedUsers: ["sb", "bb"],
      players,
      boardCards: cards("KhQh4h9s2c"),
      bbChips: 20,
      actingToken: acting,
      raiseCount: riverActions.filter((a) => a.type === "bet" || a.type === "raise").length,
      minimumRaiseTo: 20,
      actionHistory: [
        { round: 0, type: "raise", token: "sb", amount: 50 },
        { round: 0, type: "call", token: "bb", amount: 50 },
        { round: 1, type: "check", token: "bb", amount: 0 },
        { round: 1, type: "bet", token: "sb", amount: 33 },
        { round: 1, type: "call", token: "bb", amount: 33 },
        { round: 2, type: "check", token: "bb", amount: 0 },
        { round: 2, type: "check", token: "sb", amount: 0 },
        ...riverActions,
      ],
      heroPositionLabel: acting === "bb" ? "BB" : "BTN",
      style: "standard",
    } as BotStrategyRequest;
  }

  it("serves a river decision on a covered line, with the history stopped at the turn", async () => {
    resetLibraryTelemetry();
    const client = stubClient();
    const provider = new LibraryStrategyProvider(client, undefined, false, new WasmRiverResolver());
    const result = await provider.decide(riverRequest("bb", "AhJh"));
    assert.ok(result, "no result");
    assert.match(result!.source, /^gto-library-v1:S1H?:river$/);
    assert.closeTo(result!.choices.reduce((s, c) => s + c.probability, 0), 1, 1e-6);
    // The library was asked for the turn node, never for the river card.
    const history = client.weightsCalls[0].history as Array<{ action?: string; card?: string }>;
    assert.deepEqual(history, [{ action: "Check" }, { action: "Bet(33)" }, { action: "Call" }, { card: "9s" }, { action: "Check" }, { action: "Check" }]);
    const t = getLibraryTelemetry();
    assert.equal(t.riverResolvedHits, 1);
    // The stub answers every meta, so the heads-up re-solve (S1H) wins the match.
    assert.equal((t.hitsByScenario.S1 || 0) + (t.hitsByScenario.S1H || 0), 1);
    assert.equal(result!.advice!.trust, "solved");
    assert.include(result!.advice!.dataSource || "", "river re-solve");
  });

  it("puts the villain's real river bet in the tree and answers facing it", async () => {
    resetLibraryTelemetry();
    const provider = new LibraryStrategyProvider(stubClient(), undefined, false, new WasmRiverResolver());
    // BB checks, BTN bets 60 into a 166 pot: BB (hero) faces a 36% bet.
    const result = await provider.decide(
      riverRequest("bb", "KcKd", [
        { round: 3, type: "check", token: "bb", amount: 0 },
        { round: 3, type: "bet", token: "sb", amount: 60 },
      ])
    );
    assert.ok(result, "no result");
    const actions = result!.choices.map((c) => c.action);
    assert.include(actions, "fold");
    assert.include(actions, "call");
    assert.include(actions, "raise");
    const fold = result!.choices.find((c) => c.action === "fold")!;
    assert.isBelow(fold.probability, 0.05, "top set does not fold a third-pot bet");
    const raise = result!.choices.find((c) => c.action === "raise")!;
    assert.isAbove(raise.sizeChips!, 60);
  });

  it("labels a human's out-of-range hand as a best response, and refuses it for a bot", async () => {
    resetLibraryTelemetry();
    const provider = new LibraryStrategyProvider(stubClient(), undefined, false, new WasmRiverResolver());
    const bot = await provider.decide(riverRequest("bb", "7d2h"));
    // Falls through to the fallback engine: not a library source.
    assert.ok(bot);
    assert.notInclude(bot!.source, "gto-library");
    assert.equal(getLibraryTelemetry().missesByReason["river-resolve-failed"], 1);

    const advice = await provider.adviceFor(riverRequest("bb", "7d2h"));
    assert.ok(advice, "human advice missing");
    assert.equal(advice!.trust, "solved-approx");
    assert.isTrue(advice!.limitations.some((l) => l.includes("最优回应")));
    assert.equal(getLibraryTelemetry().riverEpsilonHands, 1);
  });

  it("keeps the river on the fallback without a resolver", async () => {
    resetLibraryTelemetry();
    const provider = new LibraryStrategyProvider(stubClient(), undefined, false, null);
    const result = await provider.decide(riverRequest("bb", "AhJh"));
    assert.ok(result);
    assert.notInclude(result!.source, "gto-library");
    assert.equal(getLibraryTelemetry().missesByReason["river-not-in-library"], 1);
  });

  it("stands in the closest in-range hand for a human's out-of-range flop hand", async () => {
    resetLibraryTelemetry();
    // A library that knows two hands on the flop: the strategy grid says which
    // classes reach the node, `query` answers only for hands in range.
    const queried: string[] = [];
    const client: LibraryClient = {
      ...stubClient(),
      async query(req): Promise<LibraryQueryResponse> {
        queried.push(req.hand);
        if (req.hand === "7d2h") return { ok: false, error: "7d2h 不在 OOP 的到达范围里" };
        return { ok: true, actions: ["Check", "Bet(33)", "Bet(75)"], freqs: [0.7, 0.2, 0.1], player: "OOP", node: 0, canon_flop: "KcQc4c", exact_face: true };
      },
      async strategy() {
        // Reaching classes on K Q 4: 22 (nothing), K5s (top pair), 76s (nothing, but a draw-less air hand).
        return { player: "OOP", actions: ["Check", "Bet(33)", "Bet(75)"], cells: [
          { hand: "22", combos: 6, weight: 6, freqs: [1, 0, 0] },
          { hand: "K5s", combos: 3, weight: 3, freqs: [0.5, 0.3, 0.2] },
          { hand: "76s", combos: 4, weight: 4, freqs: [0.9, 0.1, 0] },
        ] };
      },
    };
    const provider = new LibraryStrategyProvider(client, undefined, false, null);
    const flop: BotStrategyRequest = { ...riverRequest("bb", "7d2h"), round: 1, boardCards: cards("KhQh4h"), actionHistory: [
      { round: 0, type: "raise", token: "sb", amount: 50 },
      { round: 0, type: "call", token: "bb", amount: 50 },
    ] } as BotStrategyRequest;
    flop.players.sb.totalBets = 50;
    flop.players.bb.totalBets = 50;
    // A bot with the same hand is simply not served.
    const bot = await provider.decide(flop);
    assert.notInclude(bot!.source, "gto-library");
    // A human gets the closest in-range hand's strategy: 7d2h is seven-high on
    // KhQh4h (high card), so 22 (a pair) and K5s (top pair) are further away
    // than 76s (also high card).
    const advice = await provider.adviceFor(flop);
    assert.ok(advice, "no advice");
    assert.equal(advice!.trust, "solved-approx");
    assert.match(queried[queried.length - 1], /^[76][cdhs][76][cdhs]$/);
    assert.isTrue(advice!.notes.some((n) => n.includes("牌力最接近")));
    assert.equal(getLibraryTelemetry().substituteHands, 1);
  });

  it("converts river labels through toBotChoice without pot scaling", () => {
    const bet = toBotChoice("Bet(124)", 0.4, 20, 20, 1);
    assert.equal(bet.action, "bet");
    assert.equal(bet.sizeChips, 124);
    const allin = toBotChoice("AllIn(1917)", 0.1, 20, 20, 1);
    assert.equal(allin.action, "allin");
    assert.equal(allin.sizeChips, 1917);
  });
});
