// Latency matrix: menu x target x regret_floor x threads (+ wasm) on a few library turn nodes.
const H = require("./harness.js");
const fs = require("fs");
const spots = process.argv.slice(2).map((p) => JSON.parse(fs.readFileSync(p, "utf8")));
const rows = [];
function cfg(spot, menu, floor, target) {
  const turn = spot.history.find((s) => s.card).card;
  const board = spot.weights.canonFlop.match(/.{2}/g).join(" ") + " " + turn;
  const cbc = spot.history.some((s) => s.action && s.action.startsWith("Bet"));
  const pot = cbc ? 166 : 100, stack = cbc ? 1917 : 1950;
  const toml = H.buildToml({ board, oop: H.rangeString(spot.weights.oop), ip: H.rangeString(spot.weights.ip), pot, stack, menu, maxIter: 2000, target, floor });
  return { toml, board, pot, stack };
}
for (const spot of spots) {
  const name = spot.flop + "+" + spot.history.map((s) => s.card || s.action).join(",");
  for (const [menuName, menu] of [["lib", H.LIB_MENU], ["light", H.LIGHT_MENU]]) {
    for (const floor of [false, true]) {
      for (const target of [1.0, 0.5]) {
        const c = cfg(spot, menu, floor, target);
        const st = H.treeStats(c.toml);
        for (const threads of [8, 1]) {
          if (threads === 1 && menuName === "lib") continue; // too slow to be interesting
          const r = H.solveNative(c.toml, { threads, target, reportEvery: 25, tag: "lat" });
          const row = { spot: name, menu: menuName, nodes: st.nodes.total, floor, target, threads, ms: Math.round(r.solverWall), iters: r.iterations, expl: r.expl };
          rows.push(row); console.log(JSON.stringify(row));
          r.handle.free();
        }
        if (menuName === "light") {
          const r = H.solveWasm(c.toml, { target, reportEvery: 25 });
          const row = { spot: name, menu: menuName, nodes: st.nodes.total, floor, target, threads: "wasm", ms: Math.round(r.wall), iters: r.iterations, expl: +r.expl.toFixed(3) };
          rows.push(row); console.log(JSON.stringify(row));
          r.handle.free();
        }
      }
    }
  }
}
fs.writeFileSync(__dirname + "/latency.json", JSON.stringify(rows, null, 1));
console.log("done");
