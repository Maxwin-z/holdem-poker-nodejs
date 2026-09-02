// SPR sensitivity at the turn: solve each library turn node at several stack multipliers
// (pot fixed, so the pot-fraction menu is identical), then score the base (m=1) strategy
// under each other game's EV table at three decision points:
//   root      = OOP turn root
//   ipCheck   = IP after OOP checks
//   oopFacing = OOP facing IP's 75% bet
// Usage: node spr.js <multipliers csv> <menu lib|light> <target> <threads> spots...
const H = require("./harness.js");
const fs = require("fs");
const path = require("path");
const [mults, menuName, targetArg, threadsArg, ...files] = process.argv.slice(2);
const MULTS = mults.split(",").map(Number);
const MENU = menuName === "light" ? H.LIGHT_MENU : H.LIB_MENU;
const TARGET = Number(targetArg);
const THREADS = Number(threadsArg);
const TABLES = path.join(__dirname, "tables");
fs.mkdirSync(TABLES, { recursive: true });
const out = [];
const NODES = { root: [], ipCheck: [{ label: "check" }], oopFacing: [{ label: "check" }, { label: "bet", pct: 75 }] };

function spotCfg(spot, m) {
  const turn = spot.history.find((s) => s.card).card;
  const board = spot.weights.canonFlop.match(/.{2}/g).join(" ") + " " + turn;
  const cbc = spot.history.some((s) => s.action && s.action.startsWith("Bet"));
  const pot = cbc ? 166 : 100, stack = (cbc ? 1917 : 1950) * m;
  const toml = H.buildToml({ board, oop: H.rangeString(spot.weights.oop), ip: H.rangeString(spot.weights.ip), pot, stack: +stack.toFixed(2), menu: MENU, maxIter: 3000, target: TARGET, floor: process.env.FLOOR !== "0" });
  return { toml, board, pot, stack };
}

function strip(t) { return { ...t, rows: t.rows.map((r) => ({ cards: r.cards, reach: r.reach, w: r.w, ev: r.ev, sigma: r.sigma })) }; }

for (const f of files) {
  const spot = JSON.parse(fs.readFileSync(f, "utf8"));
  const key = path.basename(f, ".json");
  const tables = {};
  for (const m of MULTS) {
    const c = spotCfg(spot, m);
    const r = H.solveNative(c.toml, { threads: THREADS, target: TARGET, reportEvery: 25, tag: "spr" });
    tables[m] = {};
    for (const [nodeName, line] of Object.entries(NODES)) {
      let id;
      try { id = H.walk(r.handle, line); } catch (e) { console.log(`  ${key} m=${m} ${nodeName}: ${e.message}`); continue; }
      tables[m][nodeName] = H.evTable(r.handle, id);
    }
    console.log(JSON.stringify({ spot: key, m, spr: +(c.stack / c.pot).toFixed(2), ms: Math.round(r.solverWall), iters: r.iterations, expl: r.expl }));
    if (m === 1) for (const [nodeName, t] of Object.entries(tables[1])) fs.writeFileSync(path.join(TABLES, `${key}__${nodeName}.json`), JSON.stringify(strip(t)));
    r.handle.free();
  }
  const base = tables[1];
  for (const m of MULTS) {
    for (const nodeName of Object.keys(NODES)) {
      const tb = base[nodeName], tm = tables[m][nodeName];
      if (!tb || !tm) continue;
      const fwd = H.evLoss(tm, H.policyFromTable(tb, tm), tm.pot);   // base strategy played in the m-game
      const rev = H.evLoss(tb, H.policyFromTable(tm, tb), tb.pot);   // m strategy played in the base game
      const aggB = H.aggregate(tb).overall, aggM = H.aggregate(tm).overall;
      const row = { spot: key, node: nodeName, m, potAtNode: tm.pot, lossFwdPct: +fwd.lossVsBestPct.toFixed(4), lossFwdSigmaPct: +fwd.lossVsSigmaPct.toFixed(4), floorFwdPct: +fwd.sigmaVsBestPct.toFixed(4), lossRevPct: +rev.lossVsBestPct.toFixed(4), floorRevPct: +rev.sigmaVsBestPct.toFixed(4), aggBase: aggB.map((x) => +x.toFixed(3)), aggM: aggM.map((x) => +x.toFixed(3)), actions: tm.actions.map((a) => a.text) };
      out.push(row);
      console.log(JSON.stringify(row));
    }
  }
  fs.writeFileSync(path.join(__dirname, `spr-${menuName}.json`), JSON.stringify(out, null, 1));
}
console.log("done");
