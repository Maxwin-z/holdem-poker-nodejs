// River re-solve latency: turn-root reach ranges (a superset of any river reach range),
// river card appended, two pot states (turn checked through / turn bet-called).
const H = require("./harness.js");
const fs = require("fs");
const spot = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const rivers = process.argv.slice(3);
const turn = spot.history.find((s) => s.card).card;
const flop = spot.weights.canonFlop.match(/.{2}/g).join(" ");
const oop = H.rangeString(spot.weights.oop), ip = H.rangeString(spot.weights.ip);
const MENUS = { lib: { river: { bet: [75, 150], raise: [50], allin: true } }, light: { river: { bet: [75], raise: [50], allin: true } } };
const rows = [];
for (const river of rivers) {
  const board = `${flop} ${turn} ${river}`;
  for (const [state, pot, stack] of [["turn-xx", 166, 1917], ["turn-b75-c", 415, 1792.5]]) {
    for (const [menuName, menu] of Object.entries(MENUS)) {
      for (const target of [1.0, 0.5]) {
        const toml = H.buildToml({ board, oop, ip, pot, stack, menu, maxIter: 3000, target });
        const st = H.treeStats(toml);
        const n8 = H.solveNative(toml, { threads: 8, target, reportEvery: 25, tag: "riv" }); n8.handle.free();
        const n1 = H.solveNative(toml, { threads: 1, target, reportEvery: 25, tag: "riv" }); n1.handle.free();
        const w = H.solveWasm(toml, { target, reportEvery: 25 }); w.handle.free();
        const row = { board, state, menu: menuName, nodes: st.nodes.total, combos: st.root_combos, target, ms8: Math.round(n8.solverWall), ms1: Math.round(n1.solverWall), msWasm: Math.round(w.wall), iters: w.iterations, expl: +w.expl.toFixed(3) };
        rows.push(row); console.log(JSON.stringify(row));
      }
    }
  }
}
fs.writeFileSync(__dirname + "/river-latency.json", JSON.stringify(rows, null, 1));
