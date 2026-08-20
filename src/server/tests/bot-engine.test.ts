import { assert } from "chai";
import { addBot, createRoom, createUser, roomMap, userMap } from "../service";
import {
  getBotStrategyProvider,
  setBotStrategyProvider,
} from "../bot/strategy-registry";
import type { BotStrategyProvider } from "../bot/types";

function clean() {
  Object.keys(userMap).forEach((key) => delete userMap[key]);
  Object.keys(roomMap).forEach((key) => delete roomMap[key]);
}

function stub(id: string): BotStrategyProvider {
  return {
    id,
    decide: () => ({
      choices: [{ action: "check", probability: 1 }],
      fallbackAction: "check",
      source: id,
    }),
  };
}

describe("bot engines", () => {
  const original = {
    gto: getBotStrategyProvider("gto"),
    model: getBotStrategyProvider("model"),
  };

  beforeEach(clean);
  afterEach(() => {
    setBotStrategyProvider(original.gto, "gto");
    setBotStrategyProvider(original.model, "model");
  });

  it("defaults a bot to the legacy model", () => {
    const owner = createUser("owner", "Owner", "");
    createRoom(owner.token, 1, 200);
    assert.equal(addBot(owner.token, "standard").botEngine, "model");
  });

  it("seats both engines at one table and routes each to its own provider", () => {
    const owner = createUser("owner", "Owner", "");
    createRoom(owner.token, 1, 200);
    const solved = addBot(owner.token, "standard", "gto");
    const legacy = addBot(owner.token, "standard", "model");

    setBotStrategyProvider(stub("library"), "gto");
    setBotStrategyProvider(stub("distilled"), "model");

    // The routing the table performs: engine is a property of the bot, so two
    // bots in the same hand can be answered by different brains.
    assert.equal(getBotStrategyProvider(solved.botEngine).id, "library");
    assert.equal(getBotStrategyProvider(legacy.botEngine).id, "distilled");
  });

  it("keeps the whole-table override that harnesses rely on", () => {
    setBotStrategyProvider(stub("everything"));
    assert.equal(getBotStrategyProvider("gto").id, "everything");
    assert.equal(getBotStrategyProvider("model").id, "everything");
  });

  it("leaves a GTO bot playing the distilled model when the library is absent", () => {
    // Both slots start on the same provider, so an unreachable library
    // degrades a GTO bot to the legacy model rather than to nothing.
    assert.equal(original.gto.id, original.model.id);
  });
});
