import { assert } from "chai";
import type { Card } from "../../ApiType";
import type { BotStrategyRequest } from "../bot/types";
import { GtoLibraryClient } from "../gto-library/client";
import { buildPostflopHistory, matchScenario } from "../gto-library/scenario";
import type { ScenarioId } from "../gto-library/scenario";
import type { ScenarioMeta } from "../gto-library/client";
import { toBotChoice } from "../gto-library/provider";

const BB_CHIPS = 2; // small blind 1
const CHIPS_PER_BB = 20;

function card(text: string): Card {
  const ranks: Record<string, number> = { A: 14, K: 13, Q: 12, J: 11, T: 10 };
  return { num: ranks[text[0]] || Number(text[0]), suit: text[1] };
}

function cards(text: string): Card[] {
  return (text.match(/.{2}/g) || []).map(card);
}

const METAS: Record<ScenarioId, ScenarioMeta> = {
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

/** A 6-max table folded around to the blinds, SB opens 2.5x, BB calls. */
function srpRequest(overrides: Partial<BotStrategyRequest> = {}): BotStrategyRequest {
  const tokens = ["sb", "bb", "utg", "mp", "co", "btn"];
  const players: BotStrategyRequest["players"] = {};
  tokens.forEach((token) => {
    players[token] = {
      bet: 0,
      totalBets: 0,
      stack: 200, // 100bb
      isFolded: !["sb", "bb"].includes(token),
      isAllIn: false,
      hands: [],
    };
  });
  players.sb = { ...players.sb, totalBets: 5, hands: cards("AhKh") };
  players.bb = { ...players.bb, totalBets: 5, hands: cards("Ah2h") };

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
      { round: 0, type: "fold", token: "utg" },
      { round: 0, type: "fold", token: "mp" },
      { round: 0, type: "fold", token: "co" },
      { round: 0, type: "fold", token: "btn" },
      { round: 0, type: "raise", token: "sb", amount: 5 },
      { round: 0, type: "call", token: "bb", amount: 5 },
    ],
    heroPositionLabel: "BB",
    style: "standard",
    ...overrides,
  };
}

describe("gto-library scenario matcher", () => {
  it("matches a folded-around single raised pot as S1 with BB out of position", () => {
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

    // Three players still live: the library is heads-up only.
    const multiway = srpRequest();
    multiway.players.btn.isFolded = false;
    const multiwayDecision = matchScenario(multiway, METAS);
    assert.isFalse(multiwayDecision.ok);
    if (!multiwayDecision.ok) assert.equal(multiwayDecision.reason, "not-two-players");

    // Button versus big blind is a different preflop range, not an S1 pot.
    const btnVsBb = srpRequest();
    btnVsBb.players.sb.isFolded = true;
    btnVsBb.players.btn.isFolded = false;
    const btnDecision = matchScenario(btnVsBb, METAS);
    assert.isFalse(btnDecision.ok);
    if (!btnDecision.ok) assert.equal(btnDecision.reason, "not-blind-vs-blind");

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
    const decision = matchScenario(short, METAS);
    assert.isFalse(decision.ok);
    if (!decision.ok) assert.equal(decision.reason, "stack-out-of-tolerance");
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
