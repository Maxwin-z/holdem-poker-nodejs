/**
 * Headless bot-versus-bot validation for the V1 library integration.
 *
 * Two parts, because a 6-max table alone cannot prove the library works:
 *   Part A  forced-line heads-up hands, scripted into S1/S2/S3, which is where
 *           the library is supposed to answer — this measures correctness.
 *   Part B  an organic 6-max table, which measures how often those scenarios
 *           actually occur and that the fallback carries everything else.
 *
 * Run: npx ts-node src/server/tests/gto-library-sim.ts [hands]
 */
import {
  addBot,
  createRoom,
  createUser,
  roomMap,
  startGame,
  userMap,
} from "../service";
import type { Game } from "../service/Room";
import { getGtoLibraryClient, resetGtoLibraryClient } from "../gto-library/client";
import { LibraryStrategyProvider } from "../gto-library/provider";
import { setBotStrategyProvider } from "../bot/strategy-registry";
import { getLibraryTelemetry, resetLibraryTelemetry } from "../gto-library/telemetry";

const HANDS = Number(process.argv[2] || 200);
const SMALL_BLIND = 1;
const BUY_IN = 200; // 100bb

interface HandOutcome {
  hand: number;
  reachedStreet: number;
  potChips: number;
  chipsInPlay: number;
}

/**
 * The table drives itself with real timers (bot thinking, street transitions,
 * a six second wait between hands). Compressing them keeps the simulation
 * honest — every code path still runs — while making 200 hands take seconds.
 * The sidecar client captured the native timer at load, so its query deadline
 * is unaffected.
 */
function compressGameTimers(factor = 0.002) {
  const original = global.setTimeout;
  (global as any).setTimeout = (fn: (...args: any[]) => void, delay?: number, ...args: any[]) =>
    original(fn, Math.max(0, Math.floor((delay || 0) * factor)), ...args);
  return () => {
    (global as any).setTimeout = original;
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function actingToken(game: Game): string | undefined {
  return game.sortedUsers.find((token) => userMap[token]?.isActing);
}

function chipsInPlay(room: ReturnType<typeof createRoom>): number {
  return room.users.reduce((total, token) => total + (userMap[token]?.stack || 0), 0);
}

/**
 * Advance the table until `hands` hands have been dealt. Bot actions are
 * invoked directly instead of waiting on the thinking timer, so the loop never
 * races the scheduler.
 */
async function playHands(
  room: ReturnType<typeof createRoom>,
  hands: number,
  onHand?: (game: Game, index: number) => void
): Promise<HandOutcome[]> {
  const outcomes: HandOutcome[] = [];
  let completed = 0;
  let deadlockGuard = 0;
  let deepestStreet = 0;

  while (completed < hands && deadlockGuard < hands * 4000) {
    deadlockGuard += 1;
    const game = room.game;
    if (!game) break;

    deepestStreet = Math.max(deepestStreet, game.round);
    const token = actingToken(game);

    if (token && userMap[token].isBot && !game.isSettling) {
      clearTimeout(game.botActionTimer);
      try {
        await game.performBotAction(token);
      } catch (error) {
        console.warn("bot action threw", error);
        break;
      }
      continue;
    }

    // Nothing to act on: let the compressed transition timers fire.
    const before = completed;
    await tick();
    if (game.isSettling && game.nextGameTime > 0) {
      const potChips = game.sortedUsers.reduce(
        (total, t) => total + (userMap[t]?.totalBets || 0),
        0
      );
      if (potChips > 0) {
        completed += 1;
        outcomes.push({
          hand: completed,
          reachedStreet: deepestStreet,
          potChips,
          chipsInPlay: chipsInPlay(room),
        });
        onHand?.(game, completed);
        deepestStreet = 0;
        // Wait out the (compressed) inter-hand pause so the next deal starts.
        while (room.game === game && game.isSettling && completed === before + 1) {
          await tick();
          if (!game.isSettling) break;
        }
      }
    }
  }
  return outcomes;
}

function resetWorld() {
  Object.keys(userMap).forEach((key) => delete userMap[key]);
  Object.keys(roomMap).forEach((key) => delete roomMap[key]);
}

/** Part B: an ordinary 6-max table of bots. */
async function runSixMax(hands: number) {
  resetWorld();
  const owner = createUser("sim-owner", "SimOwner", "");
  const room = createRoom(owner.token, SMALL_BLIND, BUY_IN);
  owner.isBot = true;
  owner.isReady = true;
  for (let i = 0; i < 5; i += 1) addBot(owner.token, "standard");
  const startingChips = chipsInPlay(room);
  startGame(owner.token);
  const outcomes = await playHands(room, hands);
  return { outcomes, startingChips, endingChips: chipsInPlay(room), room };
}

/** Part A: a heads-up table, which is exactly the library's blind-vs-blind spot. */
async function runHeadsUp(hands: number) {
  resetWorld();
  const owner = createUser("hu-owner", "HuOwner", "");
  const room = createRoom(owner.token, SMALL_BLIND, BUY_IN);
  owner.isBot = true;
  owner.isReady = true;
  addBot(owner.token, "standard");
  const startingChips = chipsInPlay(room);
  startGame(owner.token);
  const outcomes = await playHands(room, hands);
  return { outcomes, startingChips, endingChips: chipsInPlay(room), room };
}

function summarise(label: string, telemetry: ReturnType<typeof getLibraryTelemetry>) {
  const hits = telemetry.totalHits;
  const misses = telemetry.totalMisses;
  const failures = telemetry.totalQueryFailures;
  const decisions = hits + misses + failures;
  const pct = (n: number) => (decisions ? ((n / decisions) * 100).toFixed(1) : "0.0");

  console.log(`\n===== ${label} =====`);
  console.log(`postflop-eligible decision points: ${decisions}`);
  console.log(`  library served : ${hits} (${pct(hits)}%)`);
  console.log(`  gated out      : ${misses} (${pct(misses)}%)`);
  console.log(`  query failed   : ${failures} (${pct(failures)}%)`);
  console.log(`  by scenario    : ${JSON.stringify(telemetry.hitsByScenario)}`);
  console.log(`  gate reasons   : ${JSON.stringify(telemetry.missesByReason)}`);
  if (failures) console.log(`  failure kinds  : ${JSON.stringify(telemetry.queryFailures)}`);
  console.log(
    `  exact faces    : ${telemetry.exactFace} exact / ${telemetry.approximateFace} cluster proxy`
  );
  console.log(`  translated bets: ${telemetry.translatedActions}`);
  console.log(`  player desync  : ${telemetry.playerMismatches}`);
  if (telemetry.latenciesMs.length) {
    console.log(
      `  query latency  : p50 ${telemetry.percentile(50).toFixed(2)}ms  ` +
        `p95 ${telemetry.percentile(95).toFixed(2)}ms  max ${Math.max(
          ...telemetry.latenciesMs
        ).toFixed(2)}ms`
    );
  }
  if (telemetry.observedPots.length) {
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    console.log(
      `  matched pots   : avg ${avg(telemetry.observedPots).toFixed(2)}bb  ` +
        `stacks avg ${avg(telemetry.observedStacks).toFixed(2)}bb`
    );
  }
}

function reportComparisons(telemetry: ReturnType<typeof getLibraryTelemetry>, limit = 12) {
  if (telemetry.comparisons.length === 0) return;
  console.log(`\n----- library vs heuristic at matched points (first ${limit}) -----`);
  telemetry.comparisons.slice(0, limit).forEach((c) => {
    const lib = c.libraryActions
      .map((a, i) => `${a} ${(c.libraryFreqs[i] * 100).toFixed(0)}%`)
      .join(", ");
    const heur = c.heuristicFreqs
      ? Object.keys(c.heuristicFreqs)
          .filter((k) => c.heuristicFreqs![k] > 0.005)
          .map((k) => `${k} ${(c.heuristicFreqs![k] * 100).toFixed(0)}%`)
          .join(", ")
      : "n/a";
    console.log(
      `${c.scenario} ${c.flop}->${c.canonFlop} ${c.hand} ${c.player} street${c.street}\n` +
        `    library  : ${lib}\n` +
        `    heuristic: ${heur}`
    );
  });
}

async function main() {
  process.env.NODE_ENV = "test"; // keeps the persistence layer out of the loop
  const client = getGtoLibraryClient();
  const meta = await client.meta("S1");
  if (!meta) {
    console.error("library unavailable; nothing to validate");
    process.exit(1);
  }
  console.log(
    `library ready: ${meta.faces} faces per scenario, ` +
      `S1 pot ${meta.starting_pot_bb}bb / eff ${meta.effective_stack_bb}bb`
  );

  setBotStrategyProvider(new LibraryStrategyProvider(client, undefined, true));
  const restoreTimers = compressGameTimers();

  try {
    resetLibraryTelemetry();
    const hu = await runHeadsUp(HANDS);
    const huTelemetry = getLibraryTelemetry();
    summarise(`PART A — heads-up (blind vs blind), ${hu.outcomes.length} hands`, huTelemetry);
    reportComparisons(huTelemetry);
    console.log(
      `  chip conservation: ${hu.startingChips} -> ${hu.endingChips} ` +
        `(${hu.startingChips === hu.endingChips ? "OK" : "MISMATCH"})`
    );

    resetLibraryTelemetry();
    const six = await runSixMax(HANDS);
    const sixTelemetry = getLibraryTelemetry();
    summarise(`PART B — organic 6-max, ${six.outcomes.length} hands`, sixTelemetry);
    console.log(
      `  chip conservation: ${six.startingChips} -> ${six.endingChips} ` +
        `(${six.startingChips === six.endingChips ? "OK" : "MISMATCH"})`
    );
    const streets = six.outcomes.reduce((acc: Record<number, number>, o) => {
      acc[o.reachedStreet] = (acc[o.reachedStreet] || 0) + 1;
      return acc;
    }, {});
    console.log(`  deepest street reached (0=preflop,1=flop,2=turn,3=river): ${JSON.stringify(streets)}`);
  } finally {
    restoreTimers();
    resetGtoLibraryClient();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
