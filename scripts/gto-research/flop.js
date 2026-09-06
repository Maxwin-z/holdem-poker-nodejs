// Flop-level SPR sensitivity with the native ev_table example (no solution JSON round trip).
//   node flop.js <rootSpot.json> <multipliers csv> <threads> <storage> <target> [menu lib|light|one]
// Solves the full flop->river tree from the library's S1 root reach ranges at each stack
// multiplier, dumps EV tables at four flop decision points, and scores the base (m=1)
// strategy in each other game.
const H = require("./harness.js");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const [spotFile, mults, threadsArg, storage, targetArg, menuName = "lib"] = process.argv.slice(2);
const MULTS = mults.split(",").map(Number);
const TARGET = Number(targetArg);
const EV_TABLE = "/Users/maxwin/workspace/poker-research/postflop/target/release/examples/ev_table";
const MENUS = {
  lib: { flop: { bet: [33, 75], raise: [50] }, turn: { bet: [75, 125], raise: [50] }, river: { bet: [75, 150], raise: [50], allin: true } },
  light: { flop: { bet: [33, 75], raise: [50] }, turn: { bet: [75], raise: [50] }, river: { bet: [75], raise: [50], allin: true } },
  one: { flop: { bet: [50], raise: [50] }, turn: { bet: [75], raise: [50] }, river: { bet: [75], raise: [50], allin: true } },
  // flop menu identical to the library (33/75 + raise), later streets thinned to one bet size and no raises
  thin: { flop: { bet: [33, 75], raise: [50] }, turn: { bet: [75] }, river: { bet: [75], allin: true } },
};
const RAISE_CAP = { lib: 3, light: 2, one: 1, thin: 1 }[menuName];
const LINES = ["", "check", "check,bet:33", "check,bet:75"];
const OUT = path.join(__dirname, "flop-out");
fs.mkdirSync(OUT, { recursive: true });

const spot = JSON.parse(fs.readFileSync(spotFile, "utf8"));
const key = path.basename(spotFile, ".json");
const board = spot.weights.canonFlop.match(/.{2}/g).join(" ");

/** ev_table JSON -> { line: table } in the harness row format. */
function loadTables(p) {
  const d = JSON.parse(fs.readFileSync(p, "utf8"));
  const tables = {};
  for (const n of d.nodes) {
    const rows = n.combos.map((cards, i) => ({ cards, reach: n.reach[i], w: n.w[i], ev: n.actions.map((_, a) => (n.ev[a][i] === null ? NaN : n.ev[a][i])), evNode: n.evNode[i] === null ? NaN : n.evNode[i], sigma: n.actions.map((_, a) => n.sigma[a][i]) }));
    tables[n.line] = { id: n.id, player: n.player, pot: n.pot, stacks: n.stacks, street: n.street, board: n.board, actions: n.actions, rows };
  }
  return { meta: d.meta, tables };
}

const results = {};
for (const m of MULTS) {
  const POT = Number(process.env.POT || 100);
  const stack = +(Number(process.env.STACK || 1950) * m).toFixed(2);
  const toml = H.buildToml({ board, oop: H.rangeString(spot.weights.oop), ip: H.rangeString(spot.weights.ip), pot: POT, stack, menu: MENUS[menuName], raiseCap: RAISE_CAP, maxIter: 1500, target: TARGET, floor: true });
  const cfgPath = path.join(OUT, `${key}_${menuName}_m${m}.toml`);
  const outPath = path.join(OUT, `${key}_${menuName}_m${m}.json`);
  fs.writeFileSync(cfgPath, toml);
  if (!fs.existsSync(outPath)) {
    console.log(`solving ${key} ${menuName} m=${m} stack=${stack} ...`);
    const t0 = performance.now();
    execFileSync(EV_TABLE, [cfgPath, threadsArg, storage, "25", outPath, ...LINES], { stdio: ["ignore", "inherit", "inherit"] });
    console.log(`  done in ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  }
  results[m] = loadTables(outPath);
  const meta = results[m].meta;
  console.log(JSON.stringify({ m, spr: +(stack / POT).toFixed(2), iterations: meta.iterations, expl: meta.exploitability_pct_of_pot, wall_s: +meta.wall_seconds.toFixed(0), nodes: meta.tree_nodes }));
}
const base = results[1];
const rows = [];
for (const m of MULTS) {
  for (const line of LINES) {
    const tb = base.tables[line], tm = results[m].tables[line];
    if (!tb || !tm) continue;
    const fwd = H.evLoss(tm, H.policyFromTable(tb, tm), tm.pot);
    const rev = H.evLoss(tb, H.policyFromTable(tm, tb), tb.pot);
    const row = { spot: key, line: line || "(root)", m, potAtNode: tm.pot, lossFwdPct: +fwd.lossVsBestPct.toFixed(4), floorFwdPct: +fwd.sigmaVsBestPct.toFixed(4), lossRevPct: +rev.lossVsBestPct.toFixed(4), floorRevPct: +rev.sigmaVsBestPct.toFixed(4), aggBase: H.aggregate(tb).overall.map((x) => +x.toFixed(3)), aggM: H.aggregate(tm).overall.map((x) => +x.toFixed(3)), actions: tm.actions.map((a) => a.text) };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
}
fs.writeFileSync(path.join(OUT, `${key}_${menuName}_scores.json`), JSON.stringify(rows, null, 1));
