// SPR sensitivity at the turn for the 3-bet (S2) and 4-bet (S3) scenarios — same
// method as spr.js, with each scenario's own pot/stack and bet menu.
//   node spr23.js <multipliers csv> <target> <threads> spots-s23/*.json
const H = require("./harness.js");
const fs = require("fs");
const path = require("path");
const [mults, targetArg, threadsArg, ...files] = process.argv.slice(2);
const MULTS = mults.split(",").map(Number);
const TARGET = Number(targetArg);
const THREADS = Number(threadsArg);
// Library menus (config-string): S2/S3 flop 33%/66%, turn 66%, river 66%, raise 2.5x (~50% post-call), all-in.
const MENU = { turn: { bet: [66], raise: [50] }, river: { bet: [66], raise: [50], allin: true } };
// Solver chips (20/bb) at the flop root and after a one-third-pot c-bet that gets called.
const ROOT = { S2: { pot: 400, stack: 1800, cbet: 132 }, S3: { pot: 880, stack: 1560, cbet: 290 } };
const NODES = { root: [], ipCheck: [{ label: "check" }], oopFacing: [{ label: "check" }, { label: "bet", pct: 66 }] };
const out = [];
for (const f of files) {
  const spot = JSON.parse(fs.readFileSync(f, "utf8"));
  const key = path.basename(f, ".json");
  const sc = spot.scenario;
  const turn = spot.history.find((s) => s.card).card;
  const board = spot.weights.canonFlop.match(/.{2}/g).join(" ") + " " + turn;
  const cbc = spot.history.some((s) => s.action && s.action.startsWith("Bet"));
  const pot = cbc ? ROOT[sc].pot + 2 * ROOT[sc].cbet : ROOT[sc].pot;
  const stack0 = cbc ? ROOT[sc].stack - ROOT[sc].cbet : ROOT[sc].stack;
  const tables = {};
  for (const m of MULTS) {
    const stack = +(stack0 * m).toFixed(2);
    const toml = H.buildToml({ board, oop: H.rangeString(spot.weights.oop), ip: H.rangeString(spot.weights.ip), pot, stack, menu: MENU, maxIter: 3000, target: TARGET });
    const r = H.solveNative(toml, { threads: THREADS, target: TARGET, reportEvery: 25, tag: "spr23" });
    tables[m] = {};
    for (const [nodeName, line] of Object.entries(NODES)) {
      try { tables[m][nodeName] = H.evTable(r.handle, H.walk(r.handle, line)); } catch (e) { console.log(`  ${key} m=${m} ${nodeName}: ${e.message}`); }
    }
    console.log(JSON.stringify({ spot: key, scenario: sc, m, spr: +(stack / pot).toFixed(2), ms: Math.round(r.solverWall), iters: r.iterations, expl: r.expl }));
    r.handle.free();
  }
  const base = tables[1];
  for (const m of MULTS) for (const nodeName of Object.keys(NODES)) {
    const tb = base[nodeName], tm = tables[m][nodeName];
    if (!tb || !tm) continue;
    const fwd = H.evLoss(tm, H.policyFromTable(tb, tm), tm.pot);
    const rev = H.evLoss(tb, H.policyFromTable(tm, tb), tb.pot);
    const aggB = H.aggregate(tb).overall, aggM = H.aggregate(tm).overall;
    const row = { spot: key, scenario: sc, node: nodeName, m, potAtNode: tm.pot, lossFwdPct: +fwd.lossVsBestPct.toFixed(4), floorFwdPct: +fwd.sigmaVsBestPct.toFixed(4), lossRevPct: +rev.lossVsBestPct.toFixed(4), floorRevPct: +rev.sigmaVsBestPct.toFixed(4), aggBase: aggB.map((x) => +x.toFixed(3)), aggM: aggM.map((x) => +x.toFixed(3)), actions: tm.actions.map((a) => a.text) };
    out.push(row);
    console.log(JSON.stringify(row));
  }
  fs.writeFileSync(path.join(__dirname, "spr-s23.json"), JSON.stringify(out, null, 1));
}
console.log("done");
