/**
 * Does the borrowed library actually beat the incumbent net in a six-max
 * button-versus-blind pot?
 *
 * The question is relative, not absolute: the library's ranges are wrong for
 * six-max (a two-handed button opens far wider), but the incumbent is a
 * distilled net, not an oracle. So play them against each other.
 *
 * Two design choices make a few thousand hands enough to answer it:
 *
 *  - **Only the pot in question is played.** Every hand is scripted to
 *    BTN opens 2.5x / BB calls, everyone else folds. Free play would spend
 *    two thirds of the hands before the flop, where both sides share the same
 *    preflop chart and contribute nothing but variance.
 *  - **Duplicate dealing.** Each deal is played twice with the engines swapped
 *    between the seats, from the same seeded deck. Whatever the cards did, they
 *    did to both engines, so the pair difference isolates the strategies.
 *
 * Run: npx ts-node src/server/tests/gto-library-duplicate-match.ts [pairs]
 */
import { addBot, createRoom, createUser, roomMap, startGame, userMap } from "../service";
import type { Game } from "../service/Room";
import { CurrentGtoStrategyProvider } from "../bot/gto-strategy-provider";
import { setBotStrategyProvider } from "../bot/strategy-registry";
import type { BotStrategyProvider, BotStrategyRequest, BotStrategyResult } from "../bot/types";
import { getGtoLibraryClient, resetGtoLibraryClient } from "../gto-library/client";
import { LibraryStrategyProvider } from "../gto-library/provider";
import { getLibraryTelemetry, resetLibraryTelemetry } from "../gto-library/telemetry";

const PAIRS = Number(process.argv[2] || 400);
/** Shift this to draw an independent block of deals and replicate a result. */
const SEED_BASE = Number(process.env.MATCH_SEED_BASE || 1_000_003);
const SMALL_BLIND = 10;
const BB = SMALL_BLIND * 2;
const BUY_IN = SMALL_BLIND * 200; // 100bb

// ---------------------------------------------------------------- seeded RNG

/**
 * Deterministic RNG so a deal can be replayed exactly. Seeding Math.random
 * fixes both the shuffle and the engines' action sampling, so the two runs of
 * a pair stay identical until the strategies themselves disagree.
 */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Nothing may fire on a timer while a deal is being stepped by hand.
 *
 * The table schedules real work behind timers — bot thinking, street changes,
 * and the 650ms all-bot runout pick. Library queries cost real wall-clock time
 * (a cold tree is ~40ms), so those timers can fire in the orientation that
 * queried and not in the other, and the pair stops being a pair. Making them
 * inert is what keeps the control group at exactly zero.
 */
function freezeTimers() {
  const originalSet = global.setTimeout;
  const originalClear = global.clearTimeout;
  let handle = 0;
  (global as any).setTimeout = () => ({ id: ++handle, unref() {}, ref() {} });
  (global as any).clearTimeout = () => {};
  return () => {
    (global as any).setTimeout = originalSet;
    (global as any).clearTimeout = originalClear;
  };
}

const realRandom = Math.random;
function seedRandom(seed: number) {
  (Math as any).random = mulberry32(seed);
}
function restoreRandom() {
  (Math as any).random = realRandom;
}



/**
 * The table narrates every action, board and bot decision to stdout. Over
 * thousands of hands that dominates the run: the 9000-pair match wrote 247MB
 * of it, while the library's own cold tree loads accounted for about 6% of the
 * wall clock. Silence it during play and keep a handle for the summary.
 */
const say = console.log.bind(console);
function silenceTable() {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const noop = () => {};
  console.log = noop;
  console.warn = noop;
  console.error = noop;
  return () => {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  };
}

// ------------------------------------------------------------ seat routing

/** Sends each seat's decisions to whichever engine that seat is playing. */
class SeatRoutingProvider implements BotStrategyProvider {
  readonly id = "seat-routing";
  constructor(
    private readonly byToken: Record<string, BotStrategyProvider>,
    private readonly fallback: BotStrategyProvider
  ) {}
  decide(request: BotStrategyRequest): Promise<BotStrategyResult | null> | BotStrategyResult | null {
    const provider = this.byToken[request.actingToken] || this.fallback;
    return provider.decide(request);
  }
}


/**
 * Advance the hand when nobody has an action pending.
 *
 * Timers are frozen, so the table cannot deal its own turn and river: those
 * transitions are scheduled behind setTimeout. Driving them by hand is what
 * makes this a full hand rather than flop betting followed by an immediate
 * three-card showdown.
 */
function advanceStreet(game: Game): boolean {
  if (game.isSettling) return false;
  // An all-in runout asks the table how many times to deal. Nobody is left to
  // answer with timers frozen, so answer once on everyone's behalf.
  game.sortedUsers.forEach((token) => {
    if (userMap[token] && !userMap[token].settleTimes) userMap[token].settleTimes = 1;
  });
  try {
    game.nextRound();
  } catch {
    return false;
  }
  return true;
}

// ------------------------------------------------------------------- match

interface HandResult {
  /** Both seats' results in big blinds, so a pair can cancel exactly. */
  btnBb: number;
  bbBb: number;
  servedByLibrary: boolean;
}

async function playOneHand(
  seats: string[],
  room: ReturnType<typeof createRoom>,
  game: Game
): Promise<HandResult | null> {
  const [sb, bb, utg, mp, co, btn] = seats;

  // Everyone starts the hand at the solved depth, so the depth gate is
  // measuring the strategy rather than accumulated stack drift.
  seats.forEach((token) => {
    userMap[token].stack = BUY_IN;
  });

  const before = getLibraryTelemetry().totalHits;

  // Script the pot: folds around to the button, button opens 2.5x, BB calls.
  // The small blind's post stays in as the dead money a six-max pot really has.
  const script: Array<[string, "fold" | number]> = [
    [utg, "fold"],
    [mp, "fold"],
    [co, "fold"],
    [btn, Math.round(2.5 * BB)],
    [sb, "fold"],
    [bb, Math.round(2.5 * BB)],
  ];
  for (const [token, action] of script) {
    clearTimeout(game.botActionTimer);
    clearTimeout(game.actingUserTimer);
    if (!userMap[token].isActing) return null; // engine disagreed about order
    try {
      if (action === "fold") game.fold(token);
      else game.bet(token, action);
    } catch {
      return null;
    }
  }
  clearTimeout(game.botActionTimer);
  clearTimeout(game.actingUserTimer);
  if (game.round === 0) game.nextRound();

  // Postflop: let the two engines play flop, turn and river out.
  for (let guard = 0; guard < 200 && !game.isSettling; guard += 1) {
    const acting = game.sortedUsers.find((t) => userMap[t].isActing);
    if (acting) {
      try {
        await game.performBotAction(acting);
      } catch {
        break;
      }
      continue;
    }
    if (!advanceStreet(game)) break;
  }
  if (!game.isSettling) game.settle();

  return {
    btnBb: (userMap[btn].stack - BUY_IN) / BB,
    bbBb: (userMap[bb].stack - BUY_IN) / BB,
    servedByLibrary: getLibraryTelemetry().totalHits > before,
  };
}

function resetWorld() {
  Object.keys(userMap).forEach((key) => delete userMap[key]);
  Object.keys(roomMap).forEach((key) => delete roomMap[key]);
}

/**
 * Play one deal with the library on a nominated seat. Returns that seat's
 * result so the caller can pair the two orientations of the same deal.
 */
async function playDeal(
  seed: number,
  libraryOnButton: boolean,
  library: BotStrategyProvider,
  incumbent: BotStrategyProvider
): Promise<HandResult | null> {
  resetWorld();
  seedRandom(seed);

  const owner = createUser("m-owner", "Owner", "");
  const room = createRoom(owner.token, SMALL_BLIND, BUY_IN);
  owner.isBot = true;
  owner.isReady = true;
  for (let i = 0; i < 5; i += 1) addBot(owner.token, "standard");
  startGame(owner.token);

  const game = room.game;
  clearTimeout(game.botActionTimer);
  clearTimeout(game.actingUserTimer);
  const seats = game.sortedUsers; // [SB, BB, UTG, MP, CO, BTN]
  if (seats.length !== 6) return null;

  const btnSeat = seats[5];
  const bbSeat = seats[1];
  const libraryToken = libraryOnButton ? btnSeat : bbSeat;
  const incumbentToken = libraryOnButton ? bbSeat : btnSeat;

  setBotStrategyProvider(
    new SeatRoutingProvider(
      { [libraryToken]: library, [incumbentToken]: incumbent },
      incumbent
    )
  );

  return playOneHand(seats, room, game);
}

// ------------------------------------------------------------- statistics

function summarise(label: string, diffs: number[]) {
  if (diffs.length === 0) {
    say(`  ${label}: 无样本`);
    return;
  }
  const n = diffs.length;
  const mean = diffs.reduce((a, b) => a + b, 0) / n;
  const variance =
    n > 1 ? diffs.reduce((s, d) => s + (d - mean) ** 2, 0) / (n - 1) : 0;
  const se = Math.sqrt(variance / n);
  // Per 100 hands, which is how poker win rates are always quoted.
  const per100 = mean * 100;
  const ci = 1.96 * se * 100;
  const verdict =
    ci === 0 ? "" : per100 - ci > 0 ? "  ← 显著为正" : per100 + ci < 0 ? "  ← 显著为负" : "  ← 跨 0，不显著";
  say(
    `  ${label.padEnd(22)} n=${String(n).padStart(5)}  ` +
      `${per100 >= 0 ? "+" : ""}${per100.toFixed(2)} bb/100  ` +
      `95% CI [${(per100 - ci).toFixed(2)}, ${(per100 + ci).toFixed(2)}]${verdict}`
  );
}

async function main() {
  (process.env as Record<string, string>).NODE_ENV = "test";
  process.env.GTO_ALLOW_POSITIONAL_BORROW = "1";

  const client = getGtoLibraryClient();
  if (!(await client.meta("S1"))) {
    console.error("策略库不可用");
    process.exit(1);
  }

  const incumbent = new CurrentGtoStrategyProvider();
  const library = new LibraryStrategyProvider(client, incumbent, false);
  const thawTimers = freezeTimers();
  const unsilence = silenceTable();

  say(
    `\n重复对局：六人桌 BTN 开池 2.5bb / BB 跟注，翻后 库 vs 现网模型\n` +
      `每副牌打两遍（引擎换座），共 ${PAIRS} 对\n`
  );

  const paired: number[] = [];
  const pairedServed: number[] = [];
  const pairedUnserved: number[] = [];
  // Split by seat: the library reaches the button far more often than the
  // blind (S1's in-position range is 830 combos against the blind's 651), so
  // the two seats can genuinely differ in whether borrowing pays.
  const buttonEdges: number[] = [];
  const blindEdges: number[] = [];
  let served = 0;
  let discarded = 0;

  for (let i = 0; i < PAIRS; i += 1) {
    const seed = SEED_BASE + i * 7919;
    resetLibraryTelemetry();
    const onButton = await playDeal(seed, true, library, incumbent);
    const servedA = onButton?.servedByLibrary ?? false;
    resetLibraryTelemetry();
    const onBlind = await playDeal(seed, false, library, incumbent);
    const servedB = onBlind?.servedByLibrary ?? false;

    if (!onButton || !onBlind) {
      discarded += 1;
      continue;
    }
    // Each orientation reports the library seat's own result, so their sum is
    // the library's edge over the incumbent on this deal, with the cards'
    // contribution cancelled out.
    // The library's edge on each seat, then averaged: on the button it is
    // (library there) minus (incumbent there), and likewise in the big blind.
    // With identical engines both terms vanish, so the control is exactly zero
    // rather than merely small.
    const edgeOnButton = onButton.btnBb - onBlind.btnBb;
    const edgeInBlind = onBlind.bbBb - onButton.bbBb;
    const diff = (edgeOnButton + edgeInBlind) / 2;
    paired.push(diff);
    if (servedA) buttonEdges.push(edgeOnButton);
    if (servedB) blindEdges.push(edgeInBlind);
    if (servedA || servedB) {
      pairedServed.push(diff);
      served += 1;
    } else {
      pairedUnserved.push(diff);
    }
    if ((i + 1) % 100 === 0) {
      process.stdout.write(`    ...${i + 1}/${PAIRS} 对\n`);
    }
  }

  unsilence();
  thawTimers();
  restoreRandom();

  say("\n结果（正数 = 库赢现网模型）:\n");
  summarise("全部牌对", paired);
  summarise("库实际接管的牌对", pairedServed);
  summarise("库未出手（对照组）", pairedUnserved);
  say("");
  summarise("库在按钮位（有位置）", buttonEdges);
  summarise("库在大盲位（无位置）", blindEdges);
  say(
    `\n  库实际出手的牌对: ${served}/${paired.length} ` +
      `(${paired.length ? ((served / paired.length) * 100).toFixed(1) : "0"}%)  ` +
      `丢弃 ${discarded} 对（发牌顺序不符）`
  );
  const controlOk = pairedUnserved.every((d) => Math.abs(d) < 1e-9);
  say(
    `  对照组（两边都是现网模型）应当**恒等于 0**：${controlOk ? "✅ 通过" : "❌ 不为 0，配对没抵消牌运"}\n`
  );

  resetGtoLibraryClient();
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
