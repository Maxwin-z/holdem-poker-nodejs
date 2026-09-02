/**
 * Emit the preflop reach ranges for the six-max scenarios the cloud batch will
 * solve, straight from the chart the bots actually play (src/gto/preflop), as a
 * JSON file the gto-trainer pipeline can load (`--scenario-file`).
 *
 *   TS_NODE_TRANSPILE_ONLY=1 npx ts-node scripts/cloud/gen-scenarios.ts docs/cloud/scenarios-6max.json
 *
 * Range strings use postflop-solver notation ("AKs, 99, T9o"); a reach range is
 * the chart's action set for that node (a caller's range already excludes the
 * hands it would have raised, because the chart lists the raise set separately).
 * When the preflop table is recomputed (work plan 3.0), rerun this script — the
 * scenarios pick up the new ranges without touching the pipeline.
 */
import * as fs from "fs";
import * as path from "path";
import { getPreflopAdvice } from "../../src/gto/preflop/advice";

type Ranges = Partial<Record<string, string[]>>;

function advice(hero: string, scenario: string, villain?: string, openSizeBB = 2.5, stack = 100): Ranges {
  const a: any = getPreflopAdvice({
    playerCount: 6,
    heroPosition: hero,
    heroPositionLabel: hero,
    effectiveStackBB: stack,
    scenario,
    villainPosition: villain,
    openSizeBB,
    heroHand: "AKs",
  } as any);
  return a.ranges || {};
}

const CHIPS_PER_BB = 20;
const toRange = (classes: string[] | undefined) => (classes || []).join(", ");

interface ScenarioSpec {
  id: string;
  description: string;
  preflop_line: string;
  pot_bb: number;
  eff_bb: number;
  /** OOP acts first postflop. */
  oop_role: string;
  ip_role: string;
  oop_range: string;
  ip_range: string;
  oop_classes: number;
  ip_classes: number;
  flop_sizes: [string, string];
  turn_sizes: [string, string];
  river_sizes: [string, string];
  /** What the live gate has to match: roles, then the sizes below. */
  gate: Record<string, unknown>;
  priority: number;
  share_of_unsupported_lines: string;
}

function main() {
  const out = process.argv[2] || "docs/cloud/scenarios-6max.json";
  const srp = { flop: ["33%, 75%", "2.5x"] as [string, string], turn: ["75%, 125%", "2.5x"] as [string, string], river: ["75%, 150%", "2.5x"] as [string, string] };
  const threeBet = { flop: ["33%, 66%", "2.5x"] as [string, string], turn: ["66%", "2.5x"] as [string, string], river: ["66%", "2.5x"] as [string, string] };

  // S1P — opener out of position: SB opens 3bb, BB calls (also stands in for
  // UTG/MP/CO opens called by a later seat, whose ranges are narrower; range
  // borrowing measured at <=0.1% pot on unpaired boards, 0.4-0.6% on paired ones).
  const sbRfi = advice("SB", "unopened", undefined, 3);
  const bbVsSb = advice("BB", "vs-open", "SB", 3);
  // S2P — three-bettor in position: CO opens 2.5bb, BTN 3-bets 8bb, CO calls.
  const btnVsCo = advice("BTN", "vs-open", "CO", 2.5);
  const coVs3bet = advice("CO", "vs-3bet", "BTN", 2.5);
  // S2CC — out-of-position three-bettor, in-position cold-caller: BTN opens 2.5bb,
  // SB 3-bets 10bb, BB cold-calls, BTN folds.
  const sbVsBtn = advice("SB", "vs-open", "BTN", 2.5);
  const bbVs3bet = advice("BB", "vs-3bet", "SB", 2.5);
  // S3P — four-bettor out of position: CO opens, BTN 3-bets 8bb, CO 4-bets 22bb, BTN calls.
  const btnVs4bet = advice("BTN", "vs-4bet", "CO", 2.5);

  const scenarios: ScenarioSpec[] = [
    {
      id: "S1P",
      description: "单加注池，开池方无位置（盲对盲 / 前位开池后位跟）",
      preflop_line: "SB open 3bb, BB call",
      pot_bb: 6,
      eff_bb: 97,
      oop_role: "opener (SB)",
      ip_role: "caller (BB)",
      oop_range: toRange(sbRfi.raise),
      ip_range: toRange(bbVsSb.call),
      oop_classes: (sbRfi.raise || []).length,
      ip_classes: (bbVsSb.call || []).length,
      flop_sizes: srp.flop,
      turn_sizes: srp.turn,
      river_sizes: srp.river,
      gate: { roles: "single raise by OOP, IP calls", open_bb: [2, 4], spr_band: "measure after solving (S1 was 0.55x-1.25x)" },
      priority: 1,
      share_of_unsupported_lines: "36%",
    },
    {
      id: "S2P",
      description: "3-bet 池，3-bet 方有位置",
      preflop_line: "CO open 2.5bb, BTN 3-bet 8bb, CO call",
      pot_bb: 17.5,
      eff_bb: 92,
      oop_role: "opener who called the 3-bet (CO)",
      ip_role: "three-bettor (BTN)",
      oop_range: toRange(coVs3bet.call),
      ip_range: toRange(btnVsCo.raise),
      oop_classes: (coVs3bet.call || []).length,
      ip_classes: (btnVsCo.raise || []).length,
      flop_sizes: threeBet.flop,
      turn_sizes: threeBet.turn,
      river_sizes: threeBet.river,
      gate: { roles: "OOP opened, IP 3-bet, OOP called", open_bb: [2, 4], three_bet_bb: [7, 12], spr_band: "measure (S2 was 0.7x-1.25x)" },
      priority: 2,
      share_of_unsupported_lines: "27%",
    },
    {
      id: "S2CC",
      description: "3-bet 池，OOP 3-bet、IP 冷跟 3-bet（开池方弃牌）",
      preflop_line: "BTN open 2.5bb, SB 3-bet 10bb, BB cold-call, BTN fold",
      pot_bb: 22.5,
      eff_bb: 90,
      oop_role: "three-bettor (SB)",
      ip_role: "cold-caller (BB)",
      oop_range: toRange(sbVsBtn.raise),
      ip_range: toRange(bbVs3bet.call),
      oop_classes: (sbVsBtn.raise || []).length,
      ip_classes: (bbVs3bet.call || []).length,
      flop_sizes: threeBet.flop,
      turn_sizes: threeBet.turn,
      river_sizes: threeBet.river,
      gate: { roles: "single raise by OOP into the 3-bet band, IP calls with no earlier action", three_bet_bb: [8, 12], spr_band: "measure (S2 borrow measured at 1.6-4.9% pot: not borrowable)" },
      priority: 3,
      share_of_unsupported_lines: "22%",
    },
    {
      id: "S4",
      description: "跛入池",
      preflop_line: "SB limp, BB check",
      pot_bb: 2,
      eff_bb: 99,
      oop_role: "limper (SB)",
      ip_role: "checker (BB)",
      oop_range: "(pipeline SB_LIMP_SEED — the chart has no limp range; iterate per LIBRARY_V1 §7)",
      ip_range: "(full range minus the BB's raise set vs a limp — define with the recomputed preflop table)",
      oop_classes: 0,
      ip_classes: 0,
      flop_sizes: srp.flop,
      turn_sizes: srp.turn,
      river_sizes: srp.river,
      gate: { roles: "no preflop raise", spr_band: "measure" },
      priority: 4,
      share_of_unsupported_lines: "human-only line; 0% with bots",
    },
    {
      id: "S3P",
      description: "4-bet 池，4-bet 方无位置",
      preflop_line: "CO open 2.5bb, BTN 3-bet 8bb, CO 4-bet 22bb, BTN call",
      pot_bb: 45.5,
      eff_bb: 78,
      oop_role: "four-bettor (CO)",
      ip_role: "caller (BTN)",
      oop_range: toRange(coVs3bet.raise),
      ip_range: toRange(btnVs4bet.call),
      oop_classes: (coVs3bet.raise || []).length,
      ip_classes: (btnVs4bet.call || []).length,
      flop_sizes: threeBet.flop,
      turn_sizes: threeBet.turn,
      river_sizes: threeBet.river,
      gate: { roles: "OOP opened, IP 3-bet, OOP 4-bet, IP called", four_bet_bb: [18, 26], spr_band: "measure (S3 keeps +-10%)" },
      priority: 5,
      share_of_unsupported_lines: "1%",
    },
  ];

  const doc = {
    generated: new Date().toISOString().slice(0, 10),
    source: "src/gto/preflop (GreenCharts2024 六人桌表) via getPreflopAdvice; rerun after the preflop table is recomputed (work plan 3.0)",
    chips_per_bb: CHIPS_PER_BB,
    tree: { add_allin_threshold: 1.5, force_allin_threshold: 0.15, merging_threshold: 0.1, raise_cap: 3, target_exploitability_pct_pot: 0.5, max_iter: 1000 },
    flops: "pipeline/flops-all-1755.txt (all 1755 canonical classes — cluster representatives measured not borrowable, docs/GTO_RESEARCH_2026-09.md §3.9)",
    scenarios,
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(doc, null, 2));
  for (const s of scenarios) console.log(`${s.id}: OOP ${s.oop_classes} classes, IP ${s.ip_classes} classes — pot ${s.pot_bb}bb / eff ${s.eff_bb}bb — ${s.preflop_line}`);
  console.log(`wrote ${out}`);
}

main();
