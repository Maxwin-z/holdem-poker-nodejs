const H = require("./harness.js");
const fs = require("fs");
const spot = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const turn = spot.history.find((s) => s.card).card;
const board = spot.weights.canonFlop.match(/.{2}/g).join(" ") + " " + turn;
// pot/stack at the node, in solver chips (20/bb)
const cbc = spot.history.some((s) => s.action && s.action.startsWith("Bet"));
const pot = cbc ? 166 : 100, stack = cbc ? 1917 : 1950;
const toml = H.buildToml({ board, oop: H.rangeString(spot.weights.oop), ip: H.rangeString(spot.weights.ip), pot, stack, menu: H.LIB_MENU, maxIter: 1000, target: 0.5 });
const st = H.treeStats(toml);
console.log("board", board, "pot", pot, "stack", stack, "SPR", (stack / pot).toFixed(2), "tree", JSON.stringify(st.nodes), "combos", st.root_combos, "MB", (st.total_bytes / 1e6).toFixed(1));
const r = H.solveNative(toml, { threads: 8, target: 0.5, reportEvery: 25, tag: "smoke" });
console.log(`native 8t: ${r.wall.toFixed(0)} ms wall (solver ${r.solverWall.toFixed(0)}), ${r.iterations} iters, expl ${r.expl}%`);
const t = H.evTable(r.handle, 0);
console.log("root actions", t.actions.map((a) => a.text + " (" + (a.pct === null ? "-" : a.pct.toFixed(0) + "%") + ")").join(" | "));
console.log("consistency", H.consistency(t));
const agg = H.aggregate(t);
console.log("solver overall", agg.overall.map((x) => (100 * x).toFixed(1) + "%").join(" / "));
// library cells: weighted aggregate
const lib = spot.strategy;
const libAll = lib.actions.map((_, a) => lib.cells.reduce((s, c) => s + c.weight * c.freqs[a], 0) / lib.cells.reduce((s, c) => s + c.weight, 0));
console.log("library overall", lib.actions.join(" / "), libAll.map((x) => (100 * x).toFixed(1) + "%").join(" / "));
// per-class TV
let tv = 0, W = 0, big = 0;
for (const c of lib.cells) {
  const e = agg.classes[c.hand];
  if (!e) continue;
  const d = c.freqs.reduce((s, f, a) => s + Math.abs(f - e.f[a]), 0) / 2;
  tv += c.weight * d; W += c.weight; if (d > 0.1) big++;
}
console.log(`per-class weighted TV vs library ${(100 * tv / W).toFixed(1)}pp, classes >10pp ${big}/${lib.cells.length}`);
// EV loss of the library's own (class-level) strategy under the solver's EV table
const byHand = Object.fromEntries(lib.cells.map((c) => [c.hand, c.freqs]));
const lossLib = H.evLoss(t, (row) => byHand[H.handName(row.cards)] || null);
console.log("EV loss of library class-strategy vs solver:", JSON.stringify({ ...lossLib, aggSigma: undefined, aggPi: undefined }));
console.log("solver sigma vs best (its own convergence gap at root): " + lossLib.sigmaVsBestPct.toFixed(3) + "% pot");
