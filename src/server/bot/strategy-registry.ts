import { CurrentGtoStrategyProvider } from "./gto-strategy-provider";
import type { BotEngine, BotStrategyProvider } from "./types";

/**
 * One provider per engine, so a single table can seat both kinds of bot.
 *
 * Both start on the distilled model; `installGtoLibraryProvider` swaps the
 * `gto` slot for the solve-library provider when the library is reachable.
 * A bot whose engine is `gto` therefore degrades to exactly the `model`
 * behaviour rather than to nothing when the library is unavailable.
 */
const providers: Record<BotEngine, BotStrategyProvider> = {
  model: new CurrentGtoStrategyProvider(),
  gto: new CurrentGtoStrategyProvider(),
};

export function getBotStrategyProvider(engine: BotEngine = "model"): BotStrategyProvider {
  return providers[engine] || providers.model;
}

/**
 * Replace a provider. Omitting the engine replaces every engine, which keeps
 * the old whole-table override that tests and simulation harnesses rely on.
 */
export function setBotStrategyProvider(next: BotStrategyProvider, engine?: BotEngine) {
  if (engine) {
    providers[engine] = next;
    return;
  }
  providers.model = next;
  providers.gto = next;
}
