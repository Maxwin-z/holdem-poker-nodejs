import { assert } from "chai";
import {
  addBot,
  createRoom,
  createUser,
  roomMap,
  startGame,
  userEnterRoom,
  userMap,
  userReady,
} from "../service";
import { AiReplayStore, setAiReplayStore, getAiReplayStore } from "../replay/ai-replay-store";
import { setBotStrategyProvider, getBotStrategyProvider } from "../bot/strategy-registry";
import { GtoLibraryClient } from "../gto-library/client";
import { LibraryStrategyProvider } from "../gto-library/provider";
import { getLibraryTelemetry, resetLibraryTelemetry } from "../gto-library/telemetry";
import type { BotStrategyProvider } from "../bot/types";
import type { Game } from "../service/Room";

const RANKS = "__23456789TJQKA";
const text = (card: { num: number; suit: string }) => `${RANKS[card.num]}${card.suit}`;
const parse = (combo: string) => ({ num: RANKS.indexOf(combo[0]), suit: combo[1] });

/** Nothing may fire on a timer while the test is stepping the hand by hand. */
function freeze(game: Game) {
  clearTimeout(game.botActionTimer);
  clearTimeout(game.actingUserTimer);
}

/**
 * Hand replay only records at a table with exactly one human and at least one
 * bot, so the bot-versus-bot simulation never exercises this path. This is the
 * check that a library-served decision reaches review carrying the solved
 * frequencies — the half of the integration a person opens and looks at.
 */
describe("gto-library hand replay (requires the mounted library)", function (this: Mocha.Suite) {
  this.timeout(30000);
  const client = new GtoLibraryClient();
  let available = false;
  let previousProvider: BotStrategyProvider;

  before(async () => {
    available = (await client.meta("S1")) !== null;
    setAiReplayStore(new AiReplayStore(":memory:"));
    previousProvider = getBotStrategyProvider();
    setBotStrategyProvider(new LibraryStrategyProvider(client));
  });

  after(() => {
    setBotStrategyProvider(previousProvider);
    client.shutdown();
  });

  beforeEach(() => {
    Object.keys(userMap).forEach((key) => delete userMap[key]);
    Object.keys(roomMap).forEach((key) => delete roomMap[key]);
    resetLibraryTelemetry();
  });

  it("records the solved frequencies on a library-served bot decision", async function (this: Mocha.Context) {
    if (!available) return this.skip();

    // One human and one bot: heads-up, which is the game the library solved.
    const human = createUser("hero", "Hero", "");
    const room = createRoom(human.token, 10, 2000); // 10/20 blinds, 100bb
    const bot = addBot(human.token, "standard");
    userEnterRoom(human.token, room.id);
    userReady(human.token);
    startGame(human.token);

    const game = room.game;
    freeze(game);
    assert.isNotEmpty(game.replayPublicId, "replay should record for one human plus one bot");

    // Script the S1 line by hand: small blind opens to 2.5bb, big blind calls.
    const [sb, bb] = game.sortedUsers;
    game.bet(sb, 50);
    freeze(game);
    game.bet(bb, 50);
    freeze(game);
    // The street change is scheduled behind a timer; run it directly instead.
    if (game.round === 0) game.nextRound();
    freeze(game);
    assert.equal(game.round, 1, "the flop should be out");

    // Deal the bot a hand that actually reaches this scenario. A random hand
    // falls outside the solved range about a third of the time, which would
    // make this assertion a coin toss rather than a test.
    const flop = game.boardCards.slice(0, 3).map(text).join("");
    const ranges = await client.combos(flop, "S1");
    assert.ok(ranges, "the solved range should be readable");
    const used = new Set([
      ...game.boardCards.map(text),
      ...userMap[human.token].hands.map(text),
    ]);
    const side = bb === bot.token ? ranges!.oop : ranges!.ip;
    const pick = side.find(
      (combo) => !used.has(combo.slice(0, 2)) && !used.has(combo.slice(2))
    );
    assert.ok(pick, "the range should offer a hand that does not clash with the board");
    userMap[bot.token].hands = [parse(pick!.slice(0, 2)), parse(pick!.slice(2))];

    // Step the flop until the bot has acted, checking for the human.
    for (let guard = 0; guard < 4 && getLibraryTelemetry().totalHits === 0; guard += 1) {
      const acting = game.sortedUsers.find((token) => userMap[token].isActing);
      if (!acting) break;
      freeze(game);
      if (userMap[acting].isBot) await game.performBotAction(acting);
      else game.bet(acting, Math.max(...game.sortedUsers.map((t) => userMap[t].bets[game.round])));
      freeze(game);
    }

    const telemetry = getLibraryTelemetry();
    assert.isAbove(
      telemetry.totalHits,
      0,
      `the library should have served a decision: ${JSON.stringify({
        hits: telemetry.hitsByScenario,
        misses: telemetry.missesByReason,
        failures: telemetry.queryFailures,
      })}`
    );

    // A replay row only becomes readable once the hand completes.
    const acting = game.sortedUsers.find((token) => userMap[token].isActing);
    if (acting && !userMap[acting].isBot) game.fold(acting);
    freeze(game);
    if (!getAiReplayStore().getPublic(game.replayPublicId)) game.settle();
    freeze(game);

    const hand = getAiReplayStore().getPublic(game.replayPublicId);
    assert.ok(hand, "the replay hand should be recorded");
    const served = hand!.decisions.find(
      (decision) => decision.actorType === "bot" && decision.advice?.kind === "postflop"
    );
    assert.ok(served, "a bot postflop decision should carry advice");

    const advice = served!.advice as any;
    assert.equal(advice.trust, "solved");
    assert.match(advice.dataSource, /^gto-library-v1 S[123]H?$/);
    assert.ok(
      advice.notes.some((note: string) => note.includes("求解器频率")),
      `per-size frequencies should survive into review: ${JSON.stringify(advice.notes)}`
    );
    const total = Object.keys(advice.actionDistribution).reduce(
      (sum, key) => sum + advice.actionDistribution[key],
      0
    );
    assert.closeTo(total, 100, 1, "the recorded distribution should be a percentage split");
  });

  it("serves the human's own advice from the library, so review can grade it as solved", async function (this: Mocha.Context) {
    if (!available) return this.skip();

    // Same table, same scenario — the difference is whose seat is asking. The
    // bot path has queried the library since it was wired in; the human's
    // advice did not, so the person being trained was graded against the
    // heuristic engine in spots where a solve existed.
    const human = createUser("hero", "Hero", "");
    const room = createRoom(human.token, 10, 2000); // 10/20 blinds, 100bb
    addBot(human.token, "standard");
    userEnterRoom(human.token, room.id);
    userReady(human.token);
    startGame(human.token);

    const game = room.game;
    freeze(game);
    const [sb, bb] = game.sortedUsers;
    game.bet(sb, 50); // open to 2.5bb
    freeze(game);
    game.bet(bb, 50); // call
    freeze(game);
    if (game.round === 0) game.nextRound();
    freeze(game);
    assert.equal(game.round, 1, "the flop should be out");

    // Pin the human into the solved range for the seat they hold: out of
    // position is the big blind two handed. A random hand misses the range
    // about a third of the time, which would make this a coin toss.
    const flop = game.boardCards.slice(0, 3).map(text).join("");
    const ranges = await client.combos(flop, "S1");
    assert.ok(ranges, "the solved range should be readable");
    const used = new Set(game.boardCards.map(text));
    const side = human.token === bb ? ranges!.oop : ranges!.ip;
    const pick = side.find(
      (combo) => !used.has(combo.slice(0, 2)) && !used.has(combo.slice(2))
    );
    assert.ok(pick, "the range should offer a hand that does not clash with the board");
    userMap[human.token].hands = [parse(pick!.slice(0, 2)), parse(pick!.slice(2))];

    // Let the bot act first if it has position on this street.
    for (let guard = 0; guard < 2; guard += 1) {
      const acting = game.sortedUsers.find((token) => userMap[token].isActing);
      if (!acting || !userMap[acting].isBot) break;
      freeze(game);
      await game.performBotAction(acting);
      freeze(game);
    }
    assert.isTrue(userMap[human.token].isActing, "the human should be to act on the flop");

    const sent = await game.publishGtoAdvice(human.token);
    assert.isTrue(sent, "advice should be published for the acting human");
    const published = game.latestAdviceByToken[human.token] as any;
    assert.equal(published.kind, "postflop");
    assert.equal(published.trust, "solved");
    assert.match(published.dataSource, /^gto-library-v1 S[123]H?$/);

    // Acting now attaches that advice to the decision review reads back.
    freeze(game);
    game.bet(
      human.token,
      Math.max(...game.sortedUsers.map((t) => userMap[t].bets[game.round]))
    );
    freeze(game);
    if (!getAiReplayStore().getPublic(game.replayPublicId)) game.settle();
    freeze(game);

    const hand = getAiReplayStore().getPublic(game.replayPublicId);
    assert.ok(hand, "the replay hand should be recorded");
    const own = hand!.decisions.find(
      (decision) => decision.actorType === "human" && decision.advice?.kind === "postflop"
    );
    assert.ok(own, "the human's postflop decision should carry advice");
    assert.equal((own!.advice as any).trust, "solved");
  });
});
