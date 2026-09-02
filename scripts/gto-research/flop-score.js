// Score one flop solve's strategy under another flop solve's EV table, matching combos by
// card string (blocked combos on either board are skipped). Used for:
//   - cluster-representative borrowing: rep's strategy scored on a member board's table
//   - range borrowing: the S1-range solution scored on the six-max-range table of the same board
//   node flop-score.js <policySource.json> <evTableTarget.json> [label]
const H = require("./harness.js");
const fs = require("fs");
const [srcPath, dstPath, label = ""] = process.argv.slice(2);
function loadTables(p) {
  const d = JSON.parse(fs.readFileSync(p, "utf8"));
  const tables = {};
  for (const n of d.nodes) {
    const rows = n.combos.map((cards, i) => ({ cards, reach: n.reach[i], w: n.w[i], ev: n.actions.map((_, a) => (n.ev[a][i] === null ? NaN : n.ev[a][i])), evNode: n.evNode[i] === null ? NaN : n.evNode[i], sigma: n.actions.map((_, a) => n.sigma[a][i]) }));
    tables[n.line] = { id: n.id, player: n.player, pot: n.pot, actions: n.actions, rows };
  }
  return { meta: d.meta, tables };
}
const src = loadTables(srcPath), dst = loadTables(dstPath);
const out = [];
for (const line of Object.keys(dst.tables)) {
  const ts = src.tables[line], td = dst.tables[line];
  if (!ts || !td) continue;
  const loss = H.evLoss(td, H.policyFromTable(ts, td), td.pot);
  const own = H.evLoss(td, (r) => r.sigma, td.pot); // target's own floor
  const row = { label, line: line || "(root)", pot: td.pot, lossPct: +loss.lossVsBestPct.toFixed(4), floorPct: +own.sigmaVsBestPct.toFixed(4), skipped: loss.skipped, weightCovered: +(loss.weight / td.rows.reduce((s, r) => s + (r.w > 0 && !r.ev.some(Number.isNaN) ? r.w : 0), 0)).toFixed(3), aggTarget: loss.aggSigma.map((x) => +x.toFixed(3)), aggPolicy: loss.aggPi.map((x) => +x.toFixed(3)), actions: td.actions.map((a) => a.text.replace(/ to [\d.]+/, "")) };
  out.push(row);
  console.log(JSON.stringify(row));
}
console.log(JSON.stringify({ label, srcExpl: +src.meta.exploitability_pct_of_pot.toFixed(3), dstExpl: +dst.meta.exploitability_pct_of_pot.toFixed(3) }));
