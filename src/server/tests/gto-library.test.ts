import { assert } from "chai";
import type { Card } from "../../ApiType";
import type { BotStrategyRequest } from "../bot/types";
import { GtoLibraryClient } from "../gto-library/client";
import { buildPostflopHistory, matchScenario } from "../gto-library/scenario";
import type { ScenarioId, ScenarioMetas } from "../gto-library/scenario";
import type { ScenarioMeta } from "../gto-library/client";
import { LibraryStrategyProvider, toBotChoice } from "../gto-library/provider";
import type { LibraryClient } from "../gto-library/library-client";

const BB_CHIPS = 2; // small blind 1
const CHIPS_PER_BB = 20;

function card(text: string): Card {
  const ranks: Record<string, number> = { A: 14, K: 13, Q: 12, J: 11, T: 10 };
  return { num: ranks[text[0]] || Number(text[0]), suit: text[1] };
}

function cards(text: string): Card[] {
  return (text.match(/.{2}/g) || []).map(card);
}

/** What the production HTTP library carries: the three original two-handed trees. */
const METAS: ScenarioMetas = {
  S1: {
    chips_per_bb: 20,
    starting_pot_bb: 5,
    effective_stack_bb: 97.5,
    preflop_line: "SB open 2.5x, BB call",
    faces: 1755,
  },
  S2: {
    chips_per_bb: 20,
    starting_pot_bb: 20,
    effective_stack_bb: 90,
    preflop_line: "SB open 2.5x, BB 3-bet 10bb, SB call",
    faces: 1755,
  },
  S3: {
    chips_per_bb: 20,
    starting_pot_bb: 44,
    effective_stack_bb: 78,
    preflop_line: "4-bet",
    faces: 1755,
  },
};

/** A heads-up table: SB (the button) opens 2.5x, BB calls. */
function srpRequest(overrides: Partial<BotStrategyRequest> = {}): BotStrategyRequest {
  const tokens = ["sb", "bb"];
  const players: BotStrategyRequest["players"] = {};
  tokens.forEach((token) => {
    players[token] = {
      bet: 0,
      totalBets: 5,
      stack: 200, // 100bb
      isFolded: false,
      isAllIn: false,
      hands: [],
    };
  });
  players.sb.hands = cards("AhKh");
  players.bb.hands = cards("Ah2h");

  return {
    round: 1,
    sortedUsers: tokens,
    players,
    boardCards: cards("KhQh4h"),
    bbChips: BB_CHIPS,
    actingToken: "bb",
    raiseCount: 1,
    minimumRaiseTo: 0,
    actionHistory: [
      { round: 0, type: "raise", token: "sb", amount: 5 },
      { round: 0, type: "call", token: "bb", amount: 5 },
    ],
    heroPositionLabel: "BB",
    style: "standard",
    ...overrides,
  };
}

/**
 * The same betting line at a six-max table. The button is a third seat, so the
 * small blind acts first after the flop — the opposite of the solved game.
 */
function sixMaxRequest(): BotStrategyRequest {
  const tokens = ["sb", "bb", "utg", "mp", "co", "btn"];
  const players: BotStrategyRequest["players"] = {};
  tokens.forEach((token) => {
    players[token] = {
      bet: 0,
      totalBets: ["sb", "bb"].includes(token) ? 5 : 0,
      stack: 200,
      isFolded: !["sb", "bb"].includes(token),
      isAllIn: false,
      hands: [],
    };
  });
  players.sb.hands = cards("AhKh");
  players.bb.hands = cards("Ah2h");
  return {
    ...srpRequest(),
    sortedUsers: tokens,
    players,
  };
}

describe("gto-library scenario matcher", () => {
  it("matches a heads-up single raised pot as S1 with BB out of position", () => {
    const decision = matchScenario(srpRequest(), METAS);
    assert.isTrue(decision.ok, JSON.stringify(decision));
    if (!decision.ok) return;
    assert.equal(decision.scenario, "S1");
    assert.equal(decision.flop, "KhQh4h");
    assert.equal(decision.hand, "Ah2h");
    assert.equal(decision.expectedPlayer, "OOP");
    assert.closeTo(decision.observed.potBb, 5, 0.01);
    assert.closeTo(decision.observed.effectiveStackBb, 97.5, 0.01);
  });

  it("marks the small blind as in position", () => {
    const decision = matchScenario(srpRequest({ actingToken: "sb" }), METAS);
    assert.isTrue(decision.ok);
    if (!decision.ok) return;
    assert.equal(decision.expectedPlayer, "IP");
  });

  it("classifies a 3-bet pot as S2 and a 4-bet pot as S3", () => {
    const threeBet = srpRequest({
      actionHistory: [
        { round: 0, type: "raise", token: "sb", amount: 5 },
        { round: 0, type: "raise", token: "bb", amount: 20 },
        { round: 0, type: "call", token: "sb", amount: 20 },
      ],
    });
    threeBet.players.sb.totalBets = 20;
    threeBet.players.bb.totalBets = 20;
    const s2 = matchScenario(threeBet, METAS);
    assert.isTrue(s2.ok, JSON.stringify(s2));
    if (s2.ok) assert.equal(s2.scenario, "S2");

    const fourBet = srpRequest({
      actionHistory: [
        { round: 0, type: "raise", token: "sb", amount: 5 },
        { round: 0, type: "raise", token: "bb", amount: 20 },
        { round: 0, type: "raise", token: "sb", amount: 44 },
        { round: 0, type: "call", token: "bb", amount: 44 },
      ],
    });
    fourBet.players.sb.totalBets = 44;
    fourBet.players.bb.totalBets = 44;
    const s3 = matchScenario(fourBet, METAS);
    assert.isTrue(s3.ok, JSON.stringify(s3));
    if (s3.ok) assert.equal(s3.scenario, "S3");
  });

  it("rejects everything the library does not cover, with a reason", () => {
    const rejections: Array<[BotStrategyRequest, string]> = [
      [srpRequest({ round: 0 }), "preflop"],
      [srpRequest({ round: 3, boardCards: cards("KhQh4h9c2d") }), "river-not-in-library"],
    ];
    rejections.forEach(([request, reason]) => {
      const decision = matchScenario(request, METAS);
      assert.isFalse(decision.ok);
      if (!decision.ok) assert.equal(decision.reason, reason);
    });

    // A limp pot has no solved scenario (LIBRARY_V1 §5.3).
    const limp = srpRequest({
      actionHistory: [
        { round: 0, type: "call", token: "sb", amount: 2 },
        { round: 0, type: "check", token: "bb", amount: 2 },
      ],
    });
    limp.players.sb.totalBets = 2;
    limp.players.bb.totalBets = 2;
    const limpDecision = matchScenario(limp, METAS);
    assert.isFalse(limpDecision.ok);
    if (!limpDecision.ok) assert.equal(limpDecision.reason, "preflop-line-unsupported");
  });

  it("rejects a pot whose depth drifted away from the solved configuration", () => {
    const short = srpRequest();
    short.players.sb.stack = 100; // 50bb, not the solved 100bb
    short.players.bb.stack = 100;
    // A bot is gated on SPR alone: 47.5bb behind a 5bb pot is 0.49× the solved
    // ratio, below the measured 0.55× floor.
    const decision = matchScenario(short, METAS);
    assert.isFalse(decision.ok);
    if (!decision.ok) assert.equal(decision.reason, "spr-out-of-tolerance");
    // The advice a human sees keeps the big-blind depth band, and that band
    // fires first.
    const advice = matchScenario(short, METAS, { forHumanAdvice: true });
    assert.isFalse(advice.ok);
    if (!advice.ok) assert.equal(advice.reason, "stack-out-of-tolerance");
  });

  it("serves a bot at any depth inside the measured S1 band", () => {
    // 60bb and 120bb effective are 0.6× and 1.23× the solved SPR: both inside
    // [0.55, 1.25], both served; the same seats as human advice are not.
    [120, 240].forEach((chips) => {
      const drift = srpRequest();
      drift.players.sb.stack = chips;
      drift.players.bb.stack = chips;
      const decision = matchScenario(drift, METAS);
      assert.isTrue(decision.ok, `${chips / 2}bb should be served: ${JSON.stringify(decision)}`);
      const advice = matchScenario(drift, METAS, { forHumanAdvice: true });
      assert.isFalse(advice.ok);
    });
  });

  describe("positional borrowing at a larger table", () => {
    /** Six-max seats: [SB, BB, UTG, MP, CO, BTN]; everyone folds but two. */
    function sixMax(
      live: [string, string],
      history: BotStrategyRequest["actionHistory"],
      acting: string
    ): BotStrategyRequest {
      const tokens = ["sb", "bb", "utg", "mp", "co", "btn"];
      const players: BotStrategyRequest["players"] = {};
      tokens.forEach((token) => {
        const inHand = live.includes(token);
        players[token] = {
          bet: 0,
          // Folded blinds leave their post behind as dead money.
          totalBets: inHand ? 5 : token === "sb" ? 1 : token === "bb" ? 2 : 0,
          stack: 200,
          isFolded: !inHand,
          isAllIn: false,
          hands: cards("Ah2h"),
        };
      });
      return srpRequest({ sortedUsers: tokens, players, actionHistory: history, actingToken: acting });
    }

    beforeEach(() => { process.env.GTO_ALLOW_POSITIONAL_BORROW = "1"; });

    afterEach(() => { delete process.env.GTO_ALLOW_POSITIONAL_BORROW; });

    it("accepts button versus big blind: the opener has position, as in S1", () => {
      // BB is first to act after the flop, so BB is OOP and BTN is IP —
      // the same roles the S1 tree holds.
      const decision = matchScenario(
        sixMax(["bb", "btn"], [
          { round: 0, type: "raise", token: "btn", amount: 5 },
          { round: 0, type: "call", token: "bb", amount: 5 },
        ], "bb"),
        METAS
      );
      assert.isTrue(decision.ok, JSON.stringify(decision));
      if (!decision.ok) return;
      assert.equal(decision.scenario, "S1");
      assert.equal(decision.expectedPlayer, "OOP");
      assert.isTrue(decision.borrowed);
      // The folded small blind's post is dead money the tree never modelled:
      // it lifts the pot to 5.5bb and pulls SPR from 19.5 down to 17.7.
      assert.closeTo(decision.observed.potBb, 5.5, 0.01);
      assert.closeTo(decision.observed.spr, 97.5 / 5.5, 0.01);
    });

    it("still refuses the blind war, where the opener acts first", () => {
      // SB opens and also leads after the flop, so the aggressor is OOP —
      // a seat the trees have no range for, borrowing enabled or not.
      const decision = matchScenario(
        sixMax(["sb", "bb"], [
          { round: 0, type: "raise", token: "sb", amount: 5 },
          { round: 0, type: "call", token: "bb", amount: 5 },
        ], "sb"),
        METAS
      );
      assert.isFalse(decision.ok);
      if (!decision.ok) assert.equal(decision.reason, "preflop-line-unsupported");
    });

    it("keeps a larger table out entirely when borrowing is switched off", () => {
      // Borrowing is on by default now, so the off-switch is what needs a test:
      // "0" has to close the door completely, not merely relabel the hit.
      process.env.GTO_ALLOW_POSITIONAL_BORROW = "0";
      const decision = matchScenario(
        sixMax(["bb", "btn"], [
          { round: 0, type: "raise", token: "btn", amount: 5 },
          { round: 0, type: "call", token: "bb", amount: 5 },
        ], "bb"),
        METAS
      );
      assert.isFalse(decision.ok);
      if (!decision.ok) assert.equal(decision.reason, "not-heads-up-table");
    });
  });

  it("labels a borrowed six-max solve as approximate, not solved", async () => {
    // The seats and the pot type match S1, but the ranges are a two-handed
    // game's. Presenting that as a solve is the same class of error as the
    // unpermuted flush draw: plausible output, wrong provenance.
    process.env.GTO_ALLOW_POSITIONAL_BORROW = "1";
    const tokens = ["sb", "bb", "utg", "mp", "co", "btn"];
    const players: BotStrategyRequest["players"] = {};
    tokens.forEach((token) => {
      const live = token === "bb" || token === "btn";
      players[token] = {
        bet: 0,
        totalBets: live ? 5 : token === "sb" ? 1 : 0,
        stack: 200,
        isFolded: !live,
        isAllIn: false,
        hands: cards("Ah2h"),
      };
    });
    const decision = matchScenario(
      srpRequest({
        sortedUsers: tokens,
        players,
        actingToken: "bb",
        actionHistory: [
          { round: 0, type: "raise", token: "btn", amount: 5 },
          { round: 0, type: "call", token: "bb", amount: 5 },
        ],
      }),
      METAS
    );
    delete process.env.GTO_ALLOW_POSITIONAL_BORROW;
    assert.isTrue(decision.ok, JSON.stringify(decision));
    if (decision.ok) assert.isTrue(decision.borrowed);
  });

  it("refuses the same betting line at a six-max table", () => {
    // Identical preflop action, but the button is a third seat, so the small
    // blind leads after the flop and the two seats hold the opposite positions
    // to the ones the trees were solved for.
    //
    // Borrowing is on by default, so the seat-count gate no longer catches
    // this — what refuses it is the role test, which is the gate that has to
    // hold: a blind war has the opener out of position, and no tree has a
    // range for that seat.
    const decision = matchScenario(sixMaxRequest(), METAS);
    assert.isFalse(decision.ok);
    if (!decision.ok) assert.equal(decision.reason, "preflop-line-unsupported");
  });

  describe("squeeze pots (GTO_ALLOW_LINE_BORROW)", () => {
    /** A library that answers every gate-passing spot; `strategy` is the variable. */
    function stubClient(over: Partial<LibraryClient>): LibraryClient {
      return {
        disabled: false,
        status: "stub",
        latencies: [],
        async meta(scenario: string) {
          return METAS[scenario as ScenarioId] || null;
        },
        async query() {
          return {
            ok: true,
            actions: ["Check", "Bet(132)"],
            freqs: [0.6, 0.4],
            player: "OOP" as const,
            exact_face: true,
            canon_flop: "KhQh4h",
          };
        },
        async combos() {
          return null;
        },
        async weights() {
          return null;
        },
        shutdown() {},
        ...over,
      };
    }

    /**
     * The screenshot spot, scaled to this file's blinds: UTG opens 3bb, MP
     * cold-calls, BB three-bets to 10bb, UTG folds, MP calls. The two live
     * seats end up holding S2's roles — out-of-position three-bettor versus
     * in-position caller — but MP got there by calling someone else's open.
     *
     * Depth is inside both bands on purpose: pot 23.5bb (with UTG's 3bb and the
     * small blind left behind as dead money), effective stack 100bb, SPR 4.26
     * against S2's solved 4.5. The point of these tests is the *line* check, so
     * nothing else may be what decides them.
     */
    function squeezeRequest(
      overrides: Partial<BotStrategyRequest> = {},
      history?: BotStrategyRequest["actionHistory"]
    ): BotStrategyRequest {
      const tokens = ["sb", "bb", "utg", "mp", "co", "btn"];
      const players: BotStrategyRequest["players"] = {};
      const dead: Record<string, number> = { sb: 1, utg: 6, co: 0, btn: 0 };
      tokens.forEach((token) => {
        const live = token === "bb" || token === "mp";
        players[token] = {
          bet: 0,
          totalBets: live ? 20 : dead[token],
          stack: live ? 220 : 100,
          isFolded: !live,
          isAllIn: false,
          hands: cards("Ah2h"),
        };
      });
      return srpRequest({
        sortedUsers: tokens,
        players,
        actingToken: "bb",
        actionHistory: history || [
          { round: 0, type: "raise", token: "utg", amount: 6 },
          { round: 0, type: "call", token: "mp", amount: 6 },
          { round: 0, type: "fold", token: "sb" },
          { round: 0, type: "raise", token: "bb", amount: 20 },
          { round: 0, type: "fold", token: "utg" },
          { round: 0, type: "call", token: "mp", amount: 20 },
        ],
        ...overrides,
      });
    }

    afterEach(() => {
      delete process.env.GTO_ALLOW_LINE_BORROW;
    });

    it("refuses a squeeze pot by default", () => {
      // Off unless asked for: the range cost of this borrow has not been
      // measured against S2, and an unmeasured approximation must not ship
      // switched on just because the geometry lines up.
      const decision = matchScenario(squeezeRequest(), METAS);
      assert.isFalse(decision.ok, JSON.stringify(decision));
      if (!decision.ok) assert.equal(decision.reason, "preflop-line-unsupported");
    });

    it("serves it from S2 when the borrow is switched on, labelled as borrowed", () => {
      process.env.GTO_ALLOW_LINE_BORROW = "1";
      const decision = matchScenario(squeezeRequest(), METAS);
      assert.isTrue(decision.ok, JSON.stringify(decision));
      if (!decision.ok) return;
      assert.equal(decision.scenario, "S2");
      assert.equal(decision.expectedPlayer, "OOP");
      // `borrowed` is what drives the solved-approx label, so a line borrow
      // that left it false would present an approximation as a solve.
      assert.isTrue(decision.borrowed);
      assert.isTrue(decision.lineBorrowed);
    });

    it("still refuses when the in-position player raised: that is a four-bettor", () => {
      // Same seats, same depth, but MP four-bets and BB calls. The roles are
      // now inverted relative to S2 and serving it anyway would be the seat
      // swap in another costume.
      process.env.GTO_ALLOW_LINE_BORROW = "1";
      const decision = matchScenario(
        squeezeRequest({ actingToken: "bb" }, [
          { round: 0, type: "raise", token: "utg", amount: 6 },
          { round: 0, type: "call", token: "mp", amount: 6 },
          { round: 0, type: "raise", token: "bb", amount: 20 },
          { round: 0, type: "fold", token: "utg" },
          { round: 0, type: "raise", token: "mp", amount: 44 },
          { round: 0, type: "call", token: "bb", amount: 44 },
        ]),
        METAS
      );
      assert.isFalse(decision.ok, JSON.stringify(decision));
      if (!decision.ok) assert.equal(decision.reason, "preflop-line-unsupported");
    });

    it("still refuses when the raise is an open, not a three-bet", () => {
      // Out-of-position player opens 3bb and the other calls: S1's roles with
      // the positions the wrong way round. The borrow only claims S2's node.
      process.env.GTO_ALLOW_LINE_BORROW = "1";
      const decision = matchScenario(
        squeezeRequest({}, [
          { round: 0, type: "raise", token: "bb", amount: 6 },
          { round: 0, type: "call", token: "mp", amount: 6 },
        ]),
        METAS
      );
      assert.isFalse(decision.ok, JSON.stringify(decision));
      if (!decision.ok) assert.equal(decision.reason, "preflop-line-unsupported");
    });

    it("does not let the borrow smuggle a spot past the depth gate", () => {
      // The line borrow relaxes which preflop routes are accepted, nothing
      // else. A squeeze pot at the wrong SPR is still the wrong game.
      process.env.GTO_ALLOW_LINE_BORROW = "1";
      const shallow = squeezeRequest();
      ["bb", "mp"].forEach((token) => {
        shallow.players[token] = { ...shallow.players[token], stack: 120 };
      });
      const decision = matchScenario(shallow, METAS);
      assert.isFalse(decision.ok, JSON.stringify(decision));
      if (!decision.ok) {
        // Any of the depth gate's three labels: the squeeze pot carries the
        // folded opener's chips, so the pot is off as well as the stack, and
        // which one gets blamed is an attribution detail, not the point here.
        assert.oneOf(decision.reason, [
          "stack-out-of-tolerance",
          "spr-out-of-tolerance",
          "pot-off-solved-line",
        ]);
      }
    });

    it("still publishes advice when the library has no strategy op", async () => {
      // 范围行动表是加分项，不是建议成立的条件。老版本的库不认识这个 op，
      // 那必须退化成「没有这张表」，而不是「没有建议」。
      process.env.GTO_ALLOW_LINE_BORROW = "1";
      const provider = new LibraryStrategyProvider(
        stubClient({ strategy: undefined })
      );
      const advice = await provider.adviceFor!(squeezeRequest());
      assert.isNotNull(advice);
      assert.equal(advice!.trust, "solved-approx");
      assert.isUndefined(advice!.solvedRangeStrategy);
    });

    it("attaches the range table, with solver sizes converted to table chips", async () => {
      process.env.GTO_ALLOW_LINE_BORROW = "1";
      const provider = new LibraryStrategyProvider(
        stubClient({
          async strategy() {
            return {
              player: "OOP" as const,
              actions: ["Check", "Bet(132)"],
              cells: [{ hand: "AKs", combos: 4, weight: 3.2, freqs: [0.55, 0.45] }],
            };
          },
        })
      );
      const advice = await provider.adviceFor!(squeezeRequest());
      const grid = advice!.solvedRangeStrategy;
      assert.isDefined(grid);
      assert.equal(grid!.player, "OOP");
      assert.deepEqual(
        grid!.actionLabels.map((a) => a.action),
        ["check", "bet"]
      );
      // Bet(132) 是 S2 那个 400 筹码底池的三分之一，而这个 squeeze 底池实际是
      // 23.5bb —— 菜单报的是**底池比例**，所以换算要按底池比例走：23.5bb 的
      // 三分之一 = 7.76bb = 15.5 筹码，取整 16。按 bb 直接换会得到 13（= 解算
      // 底池 20bb 的三分之一），在这张桌子上偏小 17%。
      assert.equal(grid!.actionLabels[1].sizeChips, 16);
      assert.deepEqual(grid!.cells, [{ hand: "AKs", combos: 4, freqs: [0.55, 0.45] }]);
    });

    it("drops a range table that answers for the other seat", async () => {
      // 表上写的是「你的范围」，把对手的策略画进去比不画更糟。
      process.env.GTO_ALLOW_LINE_BORROW = "1";
      const provider = new LibraryStrategyProvider(
        stubClient({
          async strategy() {
            return {
              player: "IP" as const,
              actions: ["Check"],
              cells: [{ hand: "AKs", combos: 4, weight: 1, freqs: [1] }],
            };
          },
        })
      );
      const advice = await provider.adviceFor!(squeezeRequest());
      assert.isNotNull(advice);
      assert.isUndefined(advice!.solvedRangeStrategy);
    });

    it("publishes a line-borrowed hit as solved-approx, never as solved", async () => {
      process.env.GTO_ALLOW_LINE_BORROW = "1";
      const provider = new LibraryStrategyProvider(stubClient({ strategy: undefined }));
      const advice = await provider.adviceFor!(squeezeRequest());
      assert.isNotNull(advice, "the borrow should have served this spot");
      assert.equal(advice!.trust, "solved-approx");
      assert.include(advice!.dataSource, "borrowed: line");
      // Both approximations apply here — a squeeze pot at a six-max table —
      // and review has to be told about each of them.
      assert.isTrue(
        advice!.limitations.some((l) => l.includes("squeeze")),
        JSON.stringify(advice!.limitations)
      );
      assert.isTrue(
        advice!.limitations.some((l) => l.includes("六人桌")),
        JSON.stringify(advice!.limitations)
      );
    });
  });

  describe("the six new trees (local library with all nine scenarios)", () => {
    /** What the USB library carries since 2026-09-05. */
    const FULL: ScenarioMetas = {
      ...METAS,
      S1H: { chips_per_bb: 20, starting_pot_bb: 5, effective_stack_bb: 97.5, preflop_line: "SB open 2.5x, BB call", faces: 1755 },
      S2H: { chips_per_bb: 20, starting_pot_bb: 20, effective_stack_bb: 90, preflop_line: "SB open 2.5x, BB 3-bet 10bb, SB call", faces: 1755 },
      S3H: { chips_per_bb: 20, starting_pot_bb: 44, effective_stack_bb: 78, preflop_line: "4-bet", faces: 1755 },
      S1P: { chips_per_bb: 20, starting_pot_bb: 6, effective_stack_bb: 97, preflop_line: "SB open 3bb, BB call", faces: 1755 },
      S2P: { chips_per_bb: 20, starting_pot_bb: 17.5, effective_stack_bb: 92, preflop_line: "CO open 2.5bb, BTN 3-bet 8bb, CO call", faces: 1755 },
      S2CC: { chips_per_bb: 20, starting_pot_bb: 22.5, effective_stack_bb: 90, preflop_line: "BTN open, SB 3-bet 10bb, BB cold-call", faces: 1755 },
    };

    /** Six-max seats [SB, BB, UTG, MP, CO, BTN] with explicit preflop totals per seat (chips). */
    function table(totals: Record<string, number>, live: string[], history: BotStrategyRequest["actionHistory"], acting: string) {
      const tokens = ["sb", "bb", "utg", "mp", "co", "btn"];
      const players: BotStrategyRequest["players"] = {};
      tokens.forEach((token) => {
        players[token] = {
          bet: 0,
          totalBets: totals[token] || 0,
          stack: 200,
          isFolded: !live.includes(token),
          isAllIn: false,
          hands: cards("Ah2h"),
        };
      });
      return srpRequest({ sortedUsers: tokens, players, actionHistory: history, actingToken: acting });
    }

    it("prefers the heads-up re-solve over the old tree at a two-handed table, as an exact solve", () => {
      const decision = matchScenario(srpRequest(), FULL);
      assert.isTrue(decision.ok, JSON.stringify(decision));
      if (!decision.ok) return;
      assert.equal(decision.scenario, "S1H");
      assert.isFalse(decision.borrowed);
      // and still falls back to S1 where only the old trees exist
      const legacy = matchScenario(srpRequest(), METAS);
      if (legacy.ok) assert.equal(legacy.scenario, "S1");
    });

    it("serves the six-max blind war from S1P: SB opens 3bb, BB calls, SB leads", () => {
      const decision = matchScenario(
        table({ sb: 6, bb: 6 }, ["sb", "bb"], [
          { round: 0, type: "raise", token: "sb", amount: 6 },
          { round: 0, type: "call", token: "bb", amount: 6 },
        ], "sb"),
        FULL
      );
      assert.isTrue(decision.ok, JSON.stringify(decision));
      if (!decision.ok) return;
      assert.equal(decision.scenario, "S1P");
      assert.equal(decision.expectedPlayer, "OOP");
      assert.isFalse(decision.borrowed, "SB/BB are the seats S1P was solved for");
      assert.closeTo(decision.observed.potBb, 6, 0.01);
      assert.closeTo(decision.observed.effectiveStackBb, 97, 0.01);
    });

    it("labels S1P as approximate when other seats hold the same roles", () => {
      // UTG opens, BTN calls: opener out of position, but not the SB/BB ranges.
      const decision = matchScenario(
        table({ sb: 1, bb: 2, utg: 6, btn: 6 }, ["utg", "btn"], [
          { round: 0, type: "raise", token: "utg", amount: 6 },
          { round: 0, type: "call", token: "btn", amount: 6 },
        ], "utg"),
        FULL
      );
      assert.isTrue(decision.ok, JSON.stringify(decision));
      if (decision.ok) {
        assert.equal(decision.scenario, "S1P");
        assert.isTrue(decision.borrowed);
      }
    });

    it("serves the in-position three-bettor from S2P: CO opens 2.5bb, BTN 3-bets 8bb, CO calls", () => {
      const decision = matchScenario(
        table({ sb: 1, bb: 2, co: 16, btn: 16 }, ["co", "btn"], [
          { round: 0, type: "raise", token: "co", amount: 5 },
          { round: 0, type: "raise", token: "btn", amount: 16 },
          { round: 0, type: "call", token: "co", amount: 16 },
        ], "co"),
        FULL
      );
      assert.isTrue(decision.ok, JSON.stringify(decision));
      if (!decision.ok) return;
      assert.equal(decision.scenario, "S2P");
      assert.equal(decision.expectedPlayer, "OOP");
      assert.isFalse(decision.borrowed);
      // 8 + 8 + the two folded blinds = 17.5bb, the pot the tree was solved with
      assert.closeTo(decision.observed.potBb, 17.5, 0.01);
      assert.closeTo(decision.observed.effectiveStackBb, 92, 0.01);
    });

    it("serves the cold-call squeeze from S2CC with the folded opener's chips in the pot", () => {
      // BTN opens 2.5bb, SB 3-bets to 10bb, BB cold-calls, BTN folds.
      const decision = matchScenario(
        table({ sb: 20, bb: 20, btn: 5 }, ["sb", "bb"], [
          { round: 0, type: "raise", token: "btn", amount: 5 },
          { round: 0, type: "raise", token: "sb", amount: 20 },
          { round: 0, type: "call", token: "bb", amount: 20 },
          { round: 0, type: "fold", token: "btn" },
        ], "sb"),
        FULL
      );
      assert.isTrue(decision.ok, JSON.stringify(decision));
      if (!decision.ok) return;
      assert.equal(decision.scenario, "S2CC");
      assert.equal(decision.expectedPlayer, "OOP");
      assert.isFalse(decision.borrowed);
      assert.isFalse(decision.lineBorrowed);
      assert.closeTo(decision.observed.potBb, 22.5, 0.01);
      assert.closeTo(decision.observed.effectiveStackBb, 90, 0.01);
    });

    it("keeps the MP cold-call-then-call route as a borrowed S2CC, no flag needed", () => {
      const tokens = ["sb", "bb", "utg", "mp", "co", "btn"];
      const players: BotStrategyRequest["players"] = {};
      tokens.forEach((token) => {
        const live = token === "bb" || token === "mp";
        players[token] = { bet: 0, totalBets: live ? 20 : token === "utg" ? 6 : token === "sb" ? 1 : 0, stack: live ? 220 : 100, isFolded: !live, isAllIn: false, hands: cards("Ah2h") };
      });
      const decision = matchScenario(
        srpRequest({
          sortedUsers: tokens, players, actingToken: "bb",
          actionHistory: [
            { round: 0, type: "raise", token: "utg", amount: 6 },
            { round: 0, type: "call", token: "mp", amount: 6 },
            { round: 0, type: "raise", token: "bb", amount: 20 },
            { round: 0, type: "call", token: "mp", amount: 20 },
          ],
        }),
        FULL
      );
      // The route differs from the solved one (MP entered before the 3-bet), so
      // it stays behind the line-borrow switch even with S2CC available.
      assert.isFalse(decision.ok);
      process.env.GTO_ALLOW_LINE_BORROW = "1";
      const borrowed = matchScenario(
        srpRequest({
          sortedUsers: tokens, players, actingToken: "bb",
          actionHistory: [
            { round: 0, type: "raise", token: "utg", amount: 6 },
            { round: 0, type: "call", token: "mp", amount: 6 },
            { round: 0, type: "raise", token: "bb", amount: 20 },
            { round: 0, type: "call", token: "mp", amount: 20 },
          ],
        }),
        FULL
      );
      delete process.env.GTO_ALLOW_LINE_BORROW;
      assert.isTrue(borrowed.ok, JSON.stringify(borrowed));
      if (borrowed.ok) {
        assert.equal(borrowed.scenario, "S2CC");
        assert.isTrue(borrowed.lineBorrowed);
        assert.isTrue(borrowed.borrowed);
      }
    });
  });

  it("rejects a pot whose stack-to-pot ratio drifted, even at the right depth", () => {
    // Button versus big blind, but two players limped and folded. Both live
    // stacks are still the solved 97.5bb, yet the dead money doubles the pot
    // and halves SPR — a different game on the same nominal depth.
    const tokens = ["sb", "bb", "utg", "mp", "co", "btn"];
    const players: BotStrategyRequest["players"] = {};
    const dead: Record<string, number> = { sb: 1, utg: 5, mp: 5, co: 0 };
    tokens.forEach((token) => {
      const live = token === "bb" || token === "btn";
      players[token] = {
        bet: 0,
        totalBets: live ? 5 : dead[token],
        stack: 200,
        isFolded: !live,
        isAllIn: false,
        hands: cards("Ah2h"),
      };
    });
    const heavy = srpRequest({
      sortedUsers: tokens,
      players,
      actingToken: "bb",
      actionHistory: [
        { round: 0, type: "raise", token: "btn", amount: 5 },
        { round: 0, type: "call", token: "bb", amount: 5 },
      ],
    });
    process.env.GTO_ALLOW_POSITIONAL_BORROW = "1";
    const decision = matchScenario(heavy, METAS);
    delete process.env.GTO_ALLOW_POSITIONAL_BORROW;
    assert.isFalse(decision.ok);
    // Both live stacks are still the solved depth, so what is wrong is the pot —
    // the dead money, not drift. The label has to say which.
    if (!decision.ok) assert.equal(decision.reason, "pot-off-solved-line");
  });

  it("measures the pot as it stood on the flop, not as it stands now", () => {
    // On the turn the pot has grown, but the scenario is defined by the pot
    // the flop was dealt into.
    const turn = srpRequest({
      round: 2,
      boardCards: cards("KhQh4h9s"),
      actionHistory: [
        { round: 0, type: "raise", token: "sb", amount: 5 },
        { round: 0, type: "call", token: "bb", amount: 5 },
        { round: 1, type: "check", token: "bb", amount: 0 },
        { round: 1, type: "bet", token: "sb", amount: 3 },
        { round: 1, type: "call", token: "bb", amount: 3 },
      ],
    });
    turn.players.sb.totalBets = 8;
    turn.players.bb.totalBets = 8;
    const decision = matchScenario(turn, METAS);
    assert.isTrue(decision.ok, JSON.stringify(decision));
    if (!decision.ok) return;
    assert.closeTo(decision.observed.potBb, 5, 0.01);
    assert.closeTo(decision.observed.effectiveStackBb, 97.5, 0.01);
  });
});

describe("gto-library history conversion", () => {
  it("quotes street totals in solver chips and inserts the turn card", () => {
    const request = srpRequest({
      round: 2,
      boardCards: cards("KhQh4h9s"),
      actionHistory: [
        { round: 0, type: "raise", token: "sb", amount: 5 },
        { round: 0, type: "call", token: "bb", amount: 5 },
        { round: 1, type: "check", token: "bb" },
        { round: 1, type: "bet", token: "sb", amount: 3.3 },
        { round: 1, type: "call", token: "bb", amount: 3.3 },
      ],
    });
    const history = buildPostflopHistory(request, CHIPS_PER_BB);
    assert.deepEqual(history, [
      { action: "Check" },
      // 3.3 game chips = 1.65bb = 33 solver chips, a third of the 100 chip pot.
      { action: "Bet(33)" },
      { action: "Call" },
      { card: "9s" },
    ]);
  });
});

describe("gto-library action mapping", () => {
  it("converts solver chip sizes back to table chips", () => {
    const bet = toBotChoice("Bet(33)", 0.2, BB_CHIPS, CHIPS_PER_BB);
    assert.equal(bet.action, "bet");
    assert.equal(bet.sizeChips, 3); // 33/20 bb = 1.65bb = 3.3 chips, rounded
    assert.equal(toBotChoice("Check", 1, BB_CHIPS, CHIPS_PER_BB).action, "check");
    assert.equal(toBotChoice("Fold", 1, BB_CHIPS, CHIPS_PER_BB).action, "fold");
    assert.equal(toBotChoice("Call", 1, BB_CHIPS, CHIPS_PER_BB).action, "call");
    assert.equal(toBotChoice("Raise(188)", 1, BB_CHIPS, CHIPS_PER_BB).action, "raise");
    assert.equal(toBotChoice("AllIn(1560)", 1, BB_CHIPS, CHIPS_PER_BB).action, "allin");
  });

  /**
   * A menu entry is a fraction of the pot, not an amount in big blinds. Reading
   * it back through the bb ratio alone is only correct while the live pot
   * equals the solved one — which is what the ±10% SPR band enforces today and
   * what any widening of that band would break.
   */
  it("scales sizes by the pot ratio, not by bb, when the pot differs", () => {
    const s2Pot = 20; // S2 is solved at a 20bb starting pot
    // Bet(132) is a third of S2's 400-chip pot.
    const exact = toBotChoice("Bet(132)", 1, BB_CHIPS, CHIPS_PER_BB, 1);
    assert.equal(exact.sizeChips, 13); // 6.6bb = a third of 20bb

    // The same node, reached in a 24bb pot: a third of it is 7.92bb = 16 chips.
    const scaled = toBotChoice("Bet(132)", 1, BB_CHIPS, CHIPS_PER_BB, s2Pot / 24);
    assert.equal(scaled.sizeChips, 16);

    // And a shallower pot pulls it the other way.
    const smaller = toBotChoice("Bet(132)", 1, BB_CHIPS, CHIPS_PER_BB, s2Pot / 18);
    assert.equal(smaller.sizeChips, 12); // a third of 18bb = 5.94bb

    // A missing or nonsensical scale must not zero the size.
    assert.equal(toBotChoice("Bet(132)", 1, BB_CHIPS, CHIPS_PER_BB, 0).sizeChips, 13);
    assert.equal(toBotChoice("Bet(132)", 1, BB_CHIPS, CHIPS_PER_BB, NaN).sizeChips, 13);
  });

  it("maps a real bet onto the menu by pot fraction on the way in", () => {
    const request = srpRequest({
      round: 1,
      boardCards: cards("KhQh4h"),
      actionHistory: [
        { round: 0, type: "raise", token: "sb", amount: 5 },
        { round: 0, type: "call", token: "bb", amount: 5 },
        // A third of a 24bb pot is 7.92bb = 15.84 game chips.
        { round: 1, type: "bet", token: "bb", amount: 15.84 },
      ],
    });
    // Unscaled this is 158 solver chips — between the 132 and 264 menu entries
    // and no longer obviously the third-pot bet it actually was.
    assert.deepEqual(buildPostflopHistory(request, CHIPS_PER_BB), [
      { action: "Bet(158)" },
    ]);
    assert.deepEqual(buildPostflopHistory(request, CHIPS_PER_BB, 20 / 24), [
      { action: "Bet(132)" },
    ]);
  });
});

/**
 * These talk to the real library on the external volume. They are the only
 * check that the suit permutation is applied to the hero hand, which is a
 * silent-corruption bug rather than a crash: an unpermuted lookup returns a
 * perfectly plausible strategy for the wrong hand.
 */
describe("gto-library sidecar (requires the mounted library)", function (this: Mocha.Suite) {
  this.timeout(20000);
  const client = new GtoLibraryClient();
  let available = false;

  before(async () => {
    const meta = await client.meta("S1");
    available = meta !== null;
    if (!available) {
      console.warn("library volume not mounted; skipping sidecar tests");
    }
  });

  after(() => client.shutdown());

  it("reports the solved configuration of each scenario", async function (this: Mocha.Context) {
    if (!available) return this.skip();
    const s1 = await client.meta("S1");
    assert.equal(s1!.chips_per_bb, 20);
    assert.equal(s1!.starting_pot_bb, 5);
    assert.equal(s1!.effective_stack_bb, 97.5);
    assert.equal(s1!.faces, 1755);
  });

  it("applies the suit permutation to the hero hand", async function (this: Mocha.Context) {
    if (!available) return this.skip();
    // KhQh4h canonicalises to KcQc4c under the permutation h->c.
    // Ah2h is the nut flush draw and must be queried as Ac2c.
    const real = await client.query({
      flop: "KhQh4h",
      scenario: "S1",
      hand: "Ah2h",
      history: [],
    });
    const canonical = await client.query({
      flop: "KcQc4c",
      scenario: "S1",
      hand: "Ac2c",
      history: [],
    });
    assert.isTrue(real.ok, real.error);
    assert.equal(real.canon_flop, "KcQc4c");
    assert.equal(real.query_hand, "Ac2c");
    assert.deepEqual(real.freqs, canonical.freqs);

    // The unpermuted lookup is the bug being guarded against: it succeeds and
    // returns a different strategy, because Ah2h on KcQc4c is a real but
    // completely different hand (no flush draw).
    const unpermuted = await client.query({
      flop: "KcQc4c",
      scenario: "S1",
      hand: "Ah2h",
      history: [],
    });
    assert.isTrue(unpermuted.ok);
    assert.notDeepEqual(unpermuted.freqs, real.freqs);
  });

  it("permutes dealt turn cards too, so the tree keeps following the hand", async function (this: Mocha.Context) {
    if (!available) return this.skip();
    const response = await client.query({
      flop: "KhQh4h",
      scenario: "S1",
      hand: "Ah2h",
      history: [
        { action: "Check" },
        { action: "Bet(33)" },
        { action: "Call" },
        { card: "9h" }, // a fourth heart: must arrive as a fourth club
      ],
    });
    assert.isTrue(response.ok, response.error);
    assert.equal(response.player, "OOP");
    assert.isAbove(response.actions!.length, 0);
  });

  it("returns exact faces for every scenario, since all 1755 classes are solved", async function (this: Mocha.Context) {
    if (!available) return this.skip();
    for (const scenario of ["S1", "S2", "S3"] as const) {
      const response = await client.query({
        flop: "9d4s2h",
        scenario,
        hand: scenario === "S3" ? "JdJc" : "AsKs",
        history: [],
      });
      if (response.ok) assert.isTrue(response.exact_face, `${scenario} used a cluster proxy`);
    }
  });

  it("tracks the range that actually reached a node, filtered by each player's own actions", async function (this: Mocha.Context) {
    if (!available) return this.skip();
    const root = await client.weights("3c2c2d", "S1", []);
    assert.ok(root);
    const nonZero = (w: number[]) => w.filter((x) => x > 0).length;
    // At the root every combo of each solved range is live.
    assert.equal(nonZero(root!.oop), 651);
    assert.equal(nonZero(root!.ip), 830);

    const afterCheck = await client.weights("3c2c2d", "S1", [{ action: "Check" }]);
    assert.ok(afterCheck);
    const sum = (w: number[]) => w.reduce((a, b) => a + b, 0);
    // Checking filters the checker and leaves the opponent untouched: the
    // opponent's reach is their own doing, not ours.
    assert.isBelow(sum(afterCheck!.oop), 651);
    assert.closeTo(sum(afterCheck!.ip), 830, 0.01);

    const afterBet = await client.weights("3c2c2d", "S1", [
      { action: "Check" },
      { action: "Bet(33)" },
    ]);
    assert.ok(afterBet);
    assert.closeTo(sum(afterBet!.oop), sum(afterCheck!.oop), 0.01);
    assert.isBelow(sum(afterBet!.ip), 830);
  });

  it("reports out-of-range hands instead of inventing a strategy", async function (this: Mocha.Context) {
    if (!available) return this.skip();
    // 72o never reaches a 4-bet pot: BB holds only ten combos there.
    const response = await client.query({
      flop: "9d4s2h",
      scenario: "S3",
      hand: "7c2d",
      history: [],
    });
    assert.isFalse(response.ok);
    assert.match(response.error || "", /范围/);
  });
});

/**
 * The two ways SPR can be wrong need different fixes, and reporting one as the
 * other costs an afternoon: a bot opening 3bb into a 2.5bb solve is a betting-
 * line mismatch, while a session that ran the winner up to 140bb is drift. Both
 * are refused; only the labels differ.
 */
describe("gto-library SPR rejection is attributed", () => {
  const RANKS = "__23456789TJQKA";
  const card = (c: string) => ({ num: RANKS.indexOf(c[0]), suit: c[1] });

  function srp(openBb: number, stackBb: number, options: { forHumanAdvice?: boolean } = {}) {
    const chips = openBb * 20;
    const stack = stackBb * 20;
    const players: any = {
      sb: { bet: 0, totalBets: chips, stack, isFolded: false, isAllIn: false, hands: [card("Ks"), card("Js")] },
      bb: { bet: 0, totalBets: chips, stack, isFolded: false, isAllIn: false, hands: [card("Ah"), card("2h")] },
    };
    return matchScenario(
      {
        round: 1, sortedUsers: ["sb", "bb"], players,
        boardCards: [card("Kh"), card("Qh"), card("4h")],
        bbChips: 20, actingToken: "bb", raiseCount: 1, minimumRaiseTo: 20,
        actionHistory: [
          { round: 0, type: "raise", token: "sb", amount: chips },
          { round: 0, type: "call", token: "bb", amount: chips },
        ],
        heroPositionLabel: "BB", style: "standard",
      } as any,
      METAS,
      options
    );
  }

  it("serves every open size the measured S1 band covers, 3bb included", () => {
    // A 3bb open makes a 6bb pot: SPR 16.2 against the solved 19.5, 0.83× —
    // measured at ≤0.07% of the pot in EV loss, so it is served, not refused.
    // 4bb (pot 8bb, 0.62×) is the widest open still inside the band.
    [2.3, 2.5, 2.75, 3.0, 4.0].forEach((open) => {
      const decision = srp(open, 100);
      assert.isTrue(decision.ok, `${open}bb open should be served: ${JSON.stringify(decision)}`);
      if (decision.ok) assert.closeTo(decision.potScale, 5 / (2 * open), 1e-9);
    });
  });

  it("blames the betting line when the pot alone breaks the band", () => {
    // 100bb behind but a 5bb open: the pot is 10bb, twice the solved one, and
    // 5bb is past what counts as an open at all.
    const decision = srp(5.0, 100);
    assert.isFalse(decision.ok);
    if (!decision.ok) assert.equal(decision.reason, "preflop-line-unsupported");
  });

  it("blames drift when the stack itself has run away", () => {
    // A 2.5bb open keeps the pot right; the stack is what moved. 200bb behind
    // is 2× the solved SPR — outside the band for a bot, and outside the
    // depth band for a human, each with its own label.
    const decision = srp(2.5, 200);
    assert.isFalse(decision.ok);
    if (!decision.ok) assert.equal(decision.reason, "spr-out-of-tolerance");
    const advice = srp(2.5, 200, { forHumanAdvice: true });
    assert.isFalse(advice.ok);
    if (!advice.ok) assert.equal(advice.reason, "stack-out-of-tolerance");
  });
});
