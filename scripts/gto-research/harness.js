// EV-loss harness around ucsandman/postflop.
//
//   (board, reach ranges, pot, stack, menu) -> solve -> per-action per-combo EV table
//   -> score any policy: EV loss in chips and % pot.
//
// Solving runs either in-process (wasm, single thread) or through the native CLI
// (multi-thread); the solution JSON round-trips into the wasm SolutionHandle, which
// is what computes strategies, reach weights and per-combo EVs.
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

const POSTFLOP = "/Users/maxwin/workspace/poker-research/postflop";
const wasm = require(path.join(POSTFLOP, "wasm/pkg-node/solver_wasm.js"));
const CLI = path.join(POSTFLOP, "target/release/solver");
const TMP = path.join(__dirname, "tmp");
fs.mkdirSync(TMP, { recursive: true });

const RANKS = "23456789TJQKA";
const SUITS = "cdhs";
const cardStr = (c) => RANKS[c >> 2] + SUITS[c & 3];
const rowStart = (lo) => lo * 51 - (lo * lo - lo) / 2;
function comboCards(idx) {
  let lo = 0;
  while (rowStart(lo + 1) <= idx) lo++;
  return [lo, idx - rowStart(lo) + lo + 1];
}

/** 1326 weights (library / solver canonical index) -> explicit range string. */
function rangeString(weights) {
  const max = Math.max(...weights);
  const toks = [];
  for (let i = 0; i < 1326; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    const [a, b] = comboCards(i);
    const v = Math.min(1, w / max);
    toks.push(`${cardStr(b)}${cardStr(a)}:${v.toFixed(4)}`);
  }
  return toks.join(",");
}

/**
 * menu: { flop:{bet:[..], raise:[..]}, turn:{...}, river:{..., allin:true} }
 * percents; missing street tables are omitted (action not offered).
 */
function buildToml({ board, oop, ip, pot, stack, menu, raiseCap = 3, allinThreshold = 67, maxIter = 1000, target = 0.5, floor = false }) {
  let t = `board = "${board}"\noop_range = "${oop}"\nip_range = "${ip}"\n`;
  t += `effective_stack = ${stack}\nstarting_pot = ${pot}\nraise_cap = ${raiseCap}\nallin_threshold = ${allinThreshold}\n`;
  t += `max_iterations = ${maxIter}\ntarget_exploitability = ${target}\nregret_floor = ${floor ? "true" : "false"}\n`;
  for (const street of ["flop", "turn", "river"]) {
    const m = menu[street];
    if (!m) continue;
    for (const who of ["oop", "ip"]) {
      const bet = (m.bet || []).map((x) => x.toFixed(1)).join(", ");
      const raise = (m.raise || []).map((x) => x.toFixed(1)).join(", ");
      const allin = m.allin ? "true" : "false";
      t += `[sizings.${who}.${street}]\n`;
      if (m.bet && m.bet.length) t += `bet = { percents = [${bet}], allin = ${allin} }\n`;
      if (m.raise && m.raise.length) t += `raise = { percents = [${raise}], allin = ${allin} }\n`;
    }
  }
  return t;
}

const LIB_MENU = {
  flop: { bet: [33, 75], raise: [50] },
  turn: { bet: [75, 125], raise: [50] },
  river: { bet: [75, 150], raise: [50], allin: true },
};
const LIGHT_MENU = {
  turn: { bet: [75], raise: [50] },
  river: { bet: [75], raise: [50], allin: true },
};

function treeStats(toml) {
  return JSON.parse(wasm.tree_stats(toml));
}

/** Native multi-thread solve; returns { handle, wall, iterations, expl }. */
function solveNative(toml, { threads = 8, maxIter = 1000, target = 0.5, reportEvery = 25, tag = "s" } = {}) {
  const cfgPath = path.join(TMP, `${tag}.toml`);
  const outPath = path.join(TMP, `${tag}.json`);
  fs.writeFileSync(cfgPath, toml);
  const t0 = performance.now();
  const out = execFileSync(
    CLI,
    ["solve", "--config", cfgPath, "--threads", String(threads), "--max-iterations", String(maxIter), "--target-exploitability", String(target), "--report-every", String(reportEvery), "--out", outPath],
    { encoding: "utf8", maxBuffer: 1 << 28 }
  );
  const wall = performance.now() - t0;
  const iters = Number((out.match(/iterations:\s+(\d+)/) || [])[1]);
  const expl = Number((out.match(/exploitability: [\d.]+ chips\s+([\d.]+)%/) || [])[1]);
  const solverWall = Number((out.match(/wall time:\s+([\d.]+) s/) || [])[1]);
  const handle = wasm.load_solution(fs.readFileSync(outPath, "utf8"));
  return { handle, wall, solverWall: solverWall * 1000, iterations: iters, expl, stdout: out };
}

/** In-process wasm solve (single thread). */
function solveWasm(toml, { maxIter = 1000, target = 0.5, reportEvery = 25 } = {}) {
  const t0 = performance.now();
  const handle = wasm.solve_spot(toml, maxIter, target, reportEvery, () => {});
  const wall = performance.now() - t0;
  const meta = JSON.parse(handle.meta());
  return { handle, wall, iterations: meta.iterations, expl: meta.exploitability_pct_of_pot };
}

/**
 * Walk a line of action labels from the root: each step is {label, pct?} where label in
 * fold/check/call/bet/raise/allin and pct matches percent_of_pot (nearest). Returns node id.
 */
function walk(handle, steps) {
  let id = 0;
  for (const step of steps) {
    const n = JSON.parse(handle.node(id));
    if (n.kind !== "decision") throw new Error(`node ${id} is ${n.kind}, cannot take ${step.label}`);
    let best = null;
    for (const a of n.actions) {
      if (a.label !== step.label) continue;
      if (step.pct === undefined || a.percent_of_pot === null) { best = a; break; }
      const d = Math.abs(a.percent_of_pot - step.pct);
      if (!best || d < best.d) best = { ...a, d };
    }
    if (!best) throw new Error(`node ${id}: no action ${JSON.stringify(step)} among ${n.actions.map((a) => a.text).join("|")}`);
    id = best.child;
  }
  return id;
}

/**
 * Per-combo EV table at a decision node: for every combo the EV (chips, zero-sum
 * convention) of each action, the solved strategy, and the aggregation weight.
 */
function evTable(handle, id) {
  const n = JSON.parse(handle.node(id));
  if (n.kind !== "decision") throw new Error(`node ${id} is not a decision node`);
  const p = n.player;
  const combos = JSON.parse(handle.combos(id, p));
  const k = combos.length;
  const strat = handle.strategy(id); // action-major
  const w = handle.combo_ev_weights(id, p);
  const evHere = handle.combo_evs(id, p);
  const evs = n.actions.map((a) => Array.from(handle.combo_evs(a.child, p)));
  const rows = [];
  for (let i = 0; i < k; i++) {
    rows.push({
      cards: combos[i].cards,
      index: combos[i].index,
      reach: combos[i].weight,
      w: w[i],
      ev: evs.map((e) => e[i]),
      evNode: evHere[i],
      sigma: n.actions.map((_, a) => strat[a * k + i]),
    });
  }
  return { id, player: p, pot: n.pot, stacks: n.stacks, street: n.street, board: n.board, actions: n.actions.map((a) => ({ label: a.label, text: a.text, pct: a.percent_of_pot, amountTo: a.amount_to })), rows };
}

/** Self-consistency: sum_a sigma*EV_child should equal EV at the node. */
function consistency(table) {
  let maxErr = 0;
  let n = 0;
  for (const r of table.rows) {
    if (!(r.w > 0) || r.ev.some((x) => Number.isNaN(x)) || Number.isNaN(r.evNode)) continue;
    const mix = r.ev.reduce((s, e, a) => s + e * r.sigma[a], 0);
    maxErr = Math.max(maxErr, Math.abs(mix - r.evNode));
    n++;
  }
  return { maxErr, checked: n };
}

/**
 * Score a policy at a table. policy(row, actions) -> array of probabilities over
 * table.actions (same order) or null to skip the combo. Returns losses vs the solved
 * strategy and vs the node-local best action, in chips and % of the ROOT pot.
 */
function evLoss(table, policy, rootPot) {
  let W = 0, lossSigma = 0, lossBest = 0, sigmaVsBest = 0, skipped = 0;
  const agg = { sigma: table.actions.map(() => 0), pi: table.actions.map(() => 0) };
  for (const r of table.rows) {
    if (!(r.w > 0) || r.ev.some((x) => Number.isNaN(x))) continue;
    const pi = policy(r, table.actions);
    if (!pi) { skipped++; continue; }
    const evSigma = r.ev.reduce((s, e, a) => s + e * r.sigma[a], 0);
    const evPi = r.ev.reduce((s, e, a) => s + e * pi[a], 0);
    const evBest = Math.max(...r.ev);
    W += r.w;
    lossSigma += r.w * (evSigma - evPi);
    lossBest += r.w * (evBest - evPi);
    sigmaVsBest += r.w * (evBest - evSigma);
    for (let a = 0; a < pi.length; a++) { agg.sigma[a] += r.w * r.sigma[a]; agg.pi[a] += r.w * pi[a]; }
  }
  const pot = rootPot ?? table.pot;
  return {
    weight: W, skipped,
    lossVsSigmaChips: lossSigma / W, lossVsSigmaPct: (100 * lossSigma) / W / pot,
    lossVsBestChips: lossBest / W, lossVsBestPct: (100 * lossBest) / W / pot,
    sigmaVsBestPct: (100 * sigmaVsBest) / W / pot,
    aggSigma: agg.sigma.map((x) => x / W), aggPi: agg.pi.map((x) => x / W),
  };
}

/** Match another table's actions onto this one by (label, nearest pct). */
function actionMap(fromActions, toActions) {
  return fromActions.map((fa) => {
    let best = -1, bd = Infinity;
    toActions.forEach((ta, j) => {
      if (ta.label !== fa.label) return;
      const d = fa.pct === null || ta.pct === null ? 0 : Math.abs(fa.pct - ta.pct);
      if (d < bd) { bd = d; best = j; }
    });
    return best;
  });
}

/** Policy from another solve's table (same combos), mapping actions by label/pct. */
function policyFromTable(src, dst) {
  const byCards = new Map(src.rows.map((r) => [r.cards, r]));
  const map = actionMap(src.actions, dst.actions);
  return (row) => {
    const s = byCards.get(row.cards);
    if (!s) return null;
    const pi = dst.actions.map(() => 0);
    for (let a = 0; a < s.sigma.length; a++) {
      if (map[a] < 0) return null;
      pi[map[a]] += s.sigma[a];
    }
    return pi;
  };
}

const handName = (cards) => {
  const r1 = RANKS.indexOf(cards[0]), r2 = RANKS.indexOf(cards[2]);
  const hi = Math.max(r1, r2), lo = Math.min(r1, r2);
  if (r1 === r2) return RANKS[hi] + RANKS[lo];
  return RANKS[hi] + RANKS[lo] + (cards[1] === cards[3] ? "s" : "o");
};

/** Aggregate a table's strategy per 169 class (weighted by reach) and overall. */
function aggregate(table) {
  const cls = {};
  const all = table.actions.map(() => 0);
  let W = 0;
  for (const r of table.rows) {
    if (!(r.reach > 0)) continue;
    const h = handName(r.cards);
    const e = (cls[h] = cls[h] || { w: 0, f: table.actions.map(() => 0) });
    e.w += r.reach;
    W += r.reach;
    for (let a = 0; a < r.sigma.length; a++) { e.f[a] += r.reach * r.sigma[a]; all[a] += r.reach * r.sigma[a]; }
  }
  for (const e of Object.values(cls)) e.f = e.f.map((x) => x / e.w);
  return { classes: cls, overall: all.map((x) => x / W) };
}

module.exports = { wasm, rangeString, buildToml, LIB_MENU, LIGHT_MENU, treeStats, solveNative, solveWasm, walk, evTable, consistency, evLoss, actionMap, policyFromTable, aggregate, handName, cardStr, comboCards, TMP };
