import { assert } from "chai";
import { addBot, createRoom, createUser, roomMap, startGame, userMap } from "../service";
import { setBotStrategyProvider, getBotStrategyProvider } from "../bot/strategy-registry";
import type { BotStrategyProvider } from "../bot/types";

function clean() {
  Object.keys(userMap).forEach((key) => delete userMap[key]);
  Object.keys(roomMap).forEach((key) => delete roomMap[key]);
}

/** Always checks or calls, so a hand walks to the flop without branching. */
const passiveProvider: BotStrategyProvider = {
  id: "passive",
  decide: () => ({
    choices: [{ action: "call", probability: 1 }],
    fallbackAction: "call",
    source: "test",
  }),
};

describe("postflop action order", () => {
  let previous: BotStrategyProvider;

  beforeEach(() => {
    clean();
    previous = getBotStrategyProvider();
    setBotStrategyProvider(passiveProvider);
  });

  afterEach(() => setBotStrategyProvider(previous));

  async function firstPostflopActor(seats: number): Promise<number> {
    const owner = createUser(`owner-${seats}`, "Owner", "");
    const room = createRoom(owner.token, 1, 200);
    owner.isBot = true;
    owner.isReady = true;
    for (let i = 1; i < seats; i += 1) addBot(owner.token, "standard");
    startGame(owner.token);
    const game = room.game;

    // Walk the preflop street by hand; the timers are irrelevant here.
    for (let guard = 0; guard < 40 && game.round === 0; guard += 1) {
      const token = game.sortedUsers.find((t) => userMap[t].isActing);
      if (!token) break;
      clearTimeout(game.botActionTimer);
      clearTimeout(game.actingUserTimer);
      const user = userMap[token];
      const maxBet = Math.max(...game.sortedUsers.map((t) => userMap[t].bets[0]));
      game.bet(token, Math.min(maxBet, user.stack));
    }
    clearTimeout(game.botActionTimer);
    clearTimeout(game.actingUserTimer);

    // nextRound is scheduled behind a timer; run it directly instead.
    if (game.round === 0) game.nextRound();
    clearTimeout(game.botActionTimer);
    clearTimeout(game.actingUserTimer);

    const actor = game.sortedUsers.find((t) => userMap[t].isActing);
    clearTimeout(game.actingUserTimer);
    return game.sortedUsers.indexOf(actor || "");
  }

  it("gives the big blind the lead after the flop when heads-up", async () => {
    // Two handed the small blind is the button: first in before the flop,
    // last to act after it.
    assert.equal(await firstPostflopActor(2), 1);
  });

  it("keeps the small blind leading after the flop with a real button seat", async () => {
    assert.equal(await firstPostflopActor(6), 0);
  });
});
