// Score the current engine's policies (net-policies.json) against the solver EV tables.
const H = require("./harness.js");
const fs = require("fs");
const path = require("path");
const policies = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const TABLES = path.join(__dirname, "tables");

function mapDist(p, table) {
  // p.dist: percentages over fold/check/call/bet/raise/allin
  const pi = table.actions.map(() => 0);
  let total = 0;
  const nearest = (label, pct) => {
    let best = -1, bd = Infinity;
    table.actions.forEach((a, j) => {
      if (a.label !== label) return;
      const d = pct === undefined || a.pct === null ? 0 : Math.abs(a.pct - pct);
      if (d < bd) { bd = d; best = j; }
    });
    return best;
  };
  for (const [act, pctProb] of Object.entries(p.dist)) {
    const prob = (pctProb || 0) / 100;
    if (prob <= 0) continue;
    let j = -1;
    if (act === "bet") j = nearest("bet", p.sizePct);
    else if (act === "raise") j = nearest("raise", p.raiseToPct);
    else if (act === "allin") { j = nearest("allin"); if (j < 0) j = nearest("raise"); if (j < 0) j = nearest("bet", 1e9); }
    else j = nearest(act);
    if (j < 0) return null; // illegal for this node -> skip combo
    pi[j] += prob; total += prob;
  }
  if (total <= 0) return null;
  return pi.map((x) => x / total);
}
function mapArgmax(p, table) {
  const pi = table.actions.map(() => 0);
  const d = {}; d[p.argmax] = 100;
  return mapDist({ ...p, dist: d }, table);
}

const rows = [];
const byNode = {};
for (const [key, nodes] of Object.entries(policies)) {
  for (const [nodeName, data] of Object.entries(nodes)) {
    const tp = path.join(TABLES, `${key}__${nodeName}.json`);
    if (!fs.existsSync(tp)) continue;
    const table = JSON.parse(fs.readFileSync(tp, "utf8"));
    // policies are keyed high-card-first ("AhKh"); solver combos are low-card-first ("KhAh")
    const pol = {};
    for (const [hand, p] of Object.entries(data.policies)) { pol[hand] = p; pol[hand.slice(2) + hand.slice(0, 2)] = p; }
    const mix = H.evLoss(table, (row) => (pol[row.cards] ? mapDist(pol[row.cards], table) : null), table.pot);
    const arg = H.evLoss(table, (row) => (pol[row.cards] ? mapArgmax(pol[row.cards], table) : null), table.pot);
    // passive baseline: always check / call
    const passive = H.evLoss(table, () => { const pi = table.actions.map((a) => (a.label === "check" || a.label === "call" ? 1 : 0)); return pi.some((x) => x) ? pi : null; }, table.pot);
    // trust breakdown of the mix loss
    const trust = {};
    for (const r of table.rows) {
      const p = pol[r.cards]; if (!p || !(r.w > 0)) continue;
      const pi = mapDist(p, table); if (!pi) continue;
      const evPi = r.ev.reduce((s, e, a) => s + e * pi[a], 0);
      const evBest = Math.max(...r.ev);
      const t = (trust[p.trust || "?"] = trust[p.trust || "?"] || { w: 0, loss: 0, n: 0 });
      t.w += r.w; t.loss += r.w * (evBest - evPi); t.n++;
    }
    for (const t of Object.values(trust)) { t.pct = +((100 * t.loss) / t.w / table.pot).toFixed(3); t.share = +(t.w / mix.weight).toFixed(3); delete t.loss; delete t.w; }
    const row = { spot: key, node: nodeName, actions: table.actions.map((a) => a.text), aggSolver: mix.aggSigma.map((x) => +x.toFixed(3)), aggNet: mix.aggPi.map((x) => +x.toFixed(3)), lossMixPct: +mix.lossVsBestPct.toFixed(3), lossArgmaxPct: +arg.lossVsBestPct.toFixed(3), lossPassivePct: +passive.lossVsBestPct.toFixed(3), solverFloorPct: +mix.sigmaVsBestPct.toFixed(3), skipped: mix.skipped, trust };
    rows.push(row);
    console.log(JSON.stringify(row));
    const b = (byNode[nodeName] = byNode[nodeName] || { n: 0, mix: 0, arg: 0, pas: 0, floor: 0, maxMix: 0 });
    b.n++; b.mix += row.lossMixPct; b.arg += row.lossArgmaxPct; b.pas += row.lossPassivePct; b.floor += row.solverFloorPct; b.maxMix = Math.max(b.maxMix, row.lossMixPct);
  }
}
console.log("\nnode | spots | mean loss mix %pot | mean loss argmax | mean loss always-passive | solver floor | max mix");
for (const [n, b] of Object.entries(byNode)) console.log([n, b.n, (b.mix / b.n).toFixed(3), (b.arg / b.n).toFixed(3), (b.pas / b.n).toFixed(3), (b.floor / b.n).toFixed(3), b.maxMix.toFixed(3)].join(" | "));
fs.writeFileSync(path.join(__dirname, "net-score.json"), JSON.stringify(rows, null, 1));
