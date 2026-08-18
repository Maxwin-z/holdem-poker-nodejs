/**
 * How many six-max hands reach a heads-up flop, and are those pots the shape
 * the library solved?
 *
 * The tree's out-of-position seat holds a specific betting role: in S1 it is
 * the caller, in S2/S3 the last aggressor. A live pot is the same shape only
 * when the seat that acts first after the flop holds that same role. This
 * counts how often that holds at a six-max table.
 *
 * Run: npx ts-node src/server/tests/gto-library-6max-audit.ts [hands]
 */
import { addBot, createRoom, createUser, roomMap, startGame, userMap } from "../service";
import type { Game } from "../service/Room";

const HANDS = Number(process.argv[2] || 150);
const SMALL_BLIND = 10;
const BUY_IN = SMALL_BLIND * 200;

const POS = ["SB", "BB", "UTG", "MP", "CO", "BTN"];
const tick = () => new Promise((r) => setImmediate(r));

function compressTimers() {
  const original = global.setTimeout;
  (global as any).setTimeout = (fn: any, d?: number, ...a: any[]) =>
    original(fn, Math.max(0, Math.floor((d || 0) * 0.002)), ...a);
  return () => { (global as any).setTimeout = original; };
}

interface Row {
  oop: string;
  ip: string;
  aggressorIsIp: boolean | null;
  raises: number;
  scenario: string | null;
  shapeOk: boolean;
  potBb: number;
  effBb: number;
}

async function main() {
  (process.env as Record<string, string>).NODE_ENV = "test";
  Object.keys(userMap).forEach((k) => delete userMap[k]);
  Object.keys(roomMap).forEach((k) => delete roomMap[k]);

  const owner = createUser("audit", "Audit", "");
  const room = createRoom(owner.token, SMALL_BLIND, BUY_IN);
  owner.isBot = true;
  owner.isReady = true;
  for (let i = 0; i < 5; i += 1) addBot(owner.token, "standard");
  startGame(owner.token);

  const restore = compressTimers();
  const rows: Row[] = [];
  let multiwayFlops = 0;
  let hands = 0;
  let recorded = -1;
  let guard = 0;

  while (hands < HANDS && guard < HANDS * 5000) {
    guard += 1;
    const game: Game = room.game;
    if (!game) break;

    // Snapshot each hand the moment the flop is dealt.
    if (game.round === 1 && recorded !== hands) {
      recorded = hands;
      const live = game.sortedUsers.filter((t) => !userMap[t].isFolded);
      if (live.length > 2) multiwayFlops += 1;
      if (live.length === 2) {
        const preflop = game.actionHistory.filter((a) => a.round === 0);
        const raises = preflop.filter((a) => a.type === "raise" || a.type === "allin");
        const aggressor = raises.length ? raises[raises.length - 1].token : null;
        const oop = live[0];
        const ip = live[1];
        const contrib: Record<string, number> = {};
        preflop.forEach((a) => { if (typeof a.amount === "number") contrib[a.token] = a.amount; });
        const bb = SMALL_BLIND * 2;
        const potChips = game.sortedUsers.reduce(
          (sum, t) => sum + (contrib[t] ?? (t === game.sortedUsers[0] ? SMALL_BLIND : t === game.sortedUsers[1] ? bb : 0)),
          0
        );
        // Which seat the tree puts out of position flips with the raise count:
        // S1 has the caller there, S2 the three-bettor, S3 the caller again.
        const scenario = raises.length === 1 ? "S1"
          : raises.length === 2 ? "S2"
          : raises.length === 3 ? "S3" : null;
        const aggressorIsIp = aggressor ? aggressor === ip : null;
        const wantAggressorIp = scenario === "S2" ? false : true;
        rows.push({
          oop: POS[game.sortedUsers.indexOf(oop)],
          ip: POS[game.sortedUsers.indexOf(ip)],
          aggressorIsIp,
          raises: raises.length,
          scenario,
          shapeOk: scenario !== null && aggressorIsIp === wantAggressorIp,
          potBb: potChips / bb,
          effBb: Math.min(...live.map((t) => userMap[t].stack - (contrib[t] || 0))) / bb,
        });
      }
    }

    const acting = game.sortedUsers.find((t) => userMap[t].isActing);
    if (acting && userMap[acting].isBot && !game.isSettling) {
      clearTimeout(game.botActionTimer);
      try { await game.performBotAction(acting); } catch { break; }
      continue;
    }
    const before = hands;
    await tick();
    if (game.isSettling && game.nextGameTime > 0) {
      const pot = game.sortedUsers.reduce((s, t) => s + (userMap[t]?.totalBets || 0), 0);
      if (pot > 0) {
        hands += 1;
        while (room.game === game && game.isSettling && hands === before + 1) {
          await tick();
          if (!game.isSettling) break;
        }
      }
    }
  }
  restore();

  const blindWar = rows.filter((r) => r.oop === "SB" && r.ip === "BB");
  const shapeOk = rows.filter((r) => r.shapeOk);
  const inverted = rows.filter((r) => r.scenario !== null && !r.shapeOk);
  const noScenario = rows.filter((r) => r.scenario === null);
  const pct = (n: number) => rows.length ? `${((n / rows.length) * 100).toFixed(1)}%` : "-";
  const POT = { S1: 5, S2: 20, S3: 44 } as Record<string, number>;
  const EFF = { S1: 97.5, S2: 90, S3: 78 } as Record<string, number>;
  const depthOk = shapeOk.filter(
    (r) => Math.abs(r.potBb - POT[r.scenario!]) <= POT[r.scenario!] * 0.2
      && Math.abs(r.effBb - EFF[r.scenario!]) <= EFF[r.scenario!] * 0.15
  );

  const sawFlop = rows.length + multiwayFlops;
  const ofAll = (n: number) => hands ? `${((n / hands) * 100).toFixed(1)}%` : "-";
  console.log(`\n六人桌 ${hands} 手`);
  console.log(`  翻前就结束            : ${hands - sawFlop} (${ofAll(hands - sawFlop)})`);
  console.log(`  多人翻牌（3+ 人，永不可用）: ${multiwayFlops} (${ofAll(multiwayFlops)})`);
  console.log(`  单挑翻牌              : ${rows.length} (${ofAll(rows.length)})  ← 唯一可能可用的\n`);
  console.log(`  与库同形（翻后先手的角色对得上）: ${shapeOk.length} (${pct(shapeOk.length)})`);
  console.log(`  位置对调（角色反了，不可借用）  : ${inverted.length} (${pct(inverted.length)})`);
  console.log(`  无对应剧本（limp / 5bet+）      : ${noScenario.length} (${pct(noScenario.length)})`);
  console.log(`  其中盲对盲（SB vs BB）           : ${blindWar.length} (${pct(blindWar.length)}，全部对调)`);
  console.log(`\n  同形且底池+筹码也在容差内       : ${depthOk.length} (${pct(depthOk.length)})  ← 真正能直接用的`);
  const byScen: Record<string, number> = {};
  shapeOk.forEach((r) => { byScen[r.scenario!] = (byScen[r.scenario!] || 0) + 1; });
  console.log(`  同形的剧本分布                  : ${JSON.stringify(byScen)}`);

  const pairs: Record<string, number> = {};
  rows.forEach((r) => {
    const key = `${r.oop} vs ${r.ip} (${r.scenario || "无剧本"})${r.shapeOk ? "" : "  ← 对调"}`;
    pairs[key] = (pairs[key] || 0) + 1;
  });
  console.log("\n  位置组合（OOP vs IP）:");
  Object.keys(pairs).sort((a, b) => pairs[b] - pairs[a]).forEach((k) => {
    console.log(`    ${k.padEnd(26)} ${pairs[k]}`);
  });

  const srpOk = shapeOk.filter((r) => r.scenario === "S1");
  if (srpOk.length) {
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    console.log(
      `\n  同形单加注池的底池/有效筹码: 均值 ${avg(srpOk.map((r) => r.potBb)).toFixed(2)}bb / ` +
        `${avg(srpOk.map((r) => r.effBb)).toFixed(2)}bb   （S1 解算值 5.00bb / 97.50bb）`
    );
    console.log(`  底池区间: ${Math.min(...srpOk.map((r) => r.potBb)).toFixed(2)} – ${Math.max(...srpOk.map((r) => r.potBb)).toFixed(2)}bb`);
  }
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
