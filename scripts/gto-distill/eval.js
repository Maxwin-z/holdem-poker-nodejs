// EV loss of a distilled policy (train.py JSON) on held-out solver EV tables, using the
// same harness as the research report (scripts/gto-research/harness.js evLoss).
//
//   node scripts/gto-distill/eval.js out/model.json <tables dir with __root/__ipCheck/__oopFacing*.json> [flop-out dir]
//
// Slots map back to the table's actions: fold/check/call by label, bets by pot fraction
// (nearest of the node's bet sizes to the slot's representative fraction), raise/allin by label.
const fs = require("fs");
const path = require("path");
const H = require("../gto-research/harness.js");
// The encoder is TypeScript (it must be the live engine's own encoder); load it through
// ts-node so train and eval never drift from each other.
require("ts-node/register/transpile-only");
const { encodeRow } = require("./encode");

const [modelPath, tablesDir, flopDir] = process.argv.slice(2);
const model = JSON.parse(fs.readFileSync(modelPath, "utf8"));
const SLOT_FRAC = { bet_small: 0.33, bet_mid: 0.66, bet_big: 1.1, bet_over: 1.6 };

function forward(x) {
  let h = x.map((v, i) => (v - model.mean[i]) / model.std[i]);
  model.layers.forEach((L, li) => {
    const out = new Array(L.b.length).fill(0);
    for (let j = 0; j < L.b.length; j++) {
      let s = L.b[j];
      for (let i = 0; i < h.length; i++) s += h[i] * L.W[i][j];
      out[j] = li < model.layers.length - 1 ? Math.max(0, s) : s;
    }
    h = out;
  });
  return h; // logits
}

function tableRows(table, street, scenario, line) {
  // Rebuild dataset rows from a harness table so the encoder sees exactly what it saw in training.
  const facing = table.actions.some((a) => a.label === "fold");
  const m = /bet:(\d+)/.exec(line || "");
  const pct = m ? Number(m[1]) / 100 : 0.75;
  const toCall = facing ? table.pot - table.pot / (1 + pct) : 0;
  const board = (Array.isArray(table.board) ? table.board.join("") : table.board).replace(/ /g, "");
  return table.rows.map((r) => ({
    board, street, hero: table.player === 0 ? "OOP" : "IP", hand: r.cards, pot: table.pot,
    stack: Array.isArray(table.stacks) ? Math.min(...table.stacks) : table.stacks, to_call: toCall,
    bet_count: (line || "").split(",").filter((s) => /bet|raise/.test(s)).length, aggressor: false, scenario,
    actions: table.actions.map((a) => (a.label === "bet" ? `Bet(${Math.round(a.amountTo ?? a.amount_to ?? 0)})` : a.label === "raise" ? `Raise(${Math.round(a.amountTo ?? a.amount_to ?? 0)})` : a.label === "allin" ? "AllIn(0)" : a.label[0].toUpperCase() + a.label.slice(1))),
    target: r.sigma, weight: r.reach, group: board.slice(0, 6),
  }));
}

function policyFor(table, street, scenario, line) {
  const rows = tableRows(table, street, scenario, line);
  const byCards = new Map(rows.map((r) => [r.cards || r.hand, r]));
  return (row) => {
    const r = byCards.get(row.cards);
    if (!r) return null;
    const { x, mask } = encodeRow(r);
    const logits = forward(Array.from(x));
    const probs = model.slots.map((_, i) => (mask[i] ? Math.exp(logits[i] - Math.max(...logits.filter((_, j) => mask[j]))) : 0));
    const z = probs.reduce((a, b) => a + b, 0);
    // slots -> table actions
    const pi = table.actions.map(() => 0);
    const potBefore = Math.max(1, table.pot - r.to_call);
    model.slots.forEach((slot, si) => {
      const p = probs[si] / z;
      if (!(p > 0)) return;
      let j = -1;
      if (slot === "fold" || slot === "check" || slot === "call" || slot === "raise" || slot === "allin") {
        j = table.actions.findIndex((a) => a.label === slot);
        if (j < 0 && slot === "allin") j = table.actions.findIndex((a) => a.label === "raise" || a.label === "bet");
      } else {
        let bd = Infinity;
        table.actions.forEach((a, k) => {
          if (a.label !== "bet") return;
          const frac = (a.amountTo ?? a.amount_to ?? 0) / potBefore;
          const d = Math.abs(frac - SLOT_FRAC[slot]);
          if (d < bd) { bd = d; j = k; }
        });
      }
      if (j >= 0) pi[j] += p;
    });
    const s = pi.reduce((a, b) => a + b, 0);
    return s > 0 ? pi.map((v) => v / s) : null;
  };
}

const results = [];
const holdout = new Set(model.holdout || []);
function scoreTable(table, name, street, scenario, line) {
  const board = (Array.isArray(table.board) ? table.board.join("") : table.board).replace(/ /g, "");
  const held = holdout.has(board.slice(0, 6));
  const loss = H.evLoss(table, policyFor(table, street, scenario, line), table.pot);
  results.push({ name, held, lossPct: +loss.lossVsBestPct.toFixed(3), floorPct: +loss.sigmaVsBestPct.toFixed(3), skipped: loss.skipped });
}

for (const f of fs.readdirSync(tablesDir).filter((f) => f.endsWith(".json"))) {
  const t = JSON.parse(fs.readFileSync(path.join(tablesDir, f), "utf8"));
  const line = f.includes("oopFacing33") ? "check,bet:33" : f.includes("oopFacing") ? "check,bet:75" : f.includes("ipCheck") ? "check" : "";
  scoreTable(t, f, t.street === 1 || t.street === "Flop" || f.includes("_S1_root__") ? "flop" : "turn", "S1", line);
}
if (flopDir) {
  for (const f of fs.readdirSync(flopDir).filter((f) => f.endsWith("_m1.json"))) {
    const d = JSON.parse(fs.readFileSync(path.join(flopDir, f), "utf8"));
    for (const n of d.nodes) {
      const rows = n.combos.map((cards, i) => ({ cards, reach: n.reach[i], w: n.w[i], ev: n.actions.map((_, a) => (n.ev[a][i] === null ? NaN : n.ev[a][i])), sigma: n.actions.map((_, a) => n.sigma[a][i]) }));
      const actions = n.actions.map((a) => ({ label: a.label, amountTo: Number((/to ([\d.]+)/.exec(a.text) || [])[1] || 0), pct: a.pct }));
      scoreTable({ id: n.id, player: n.player, pot: n.pot, stacks: n.stacks, street: "flop", board: n.board, actions, rows }, `${f}:${n.line || "root"}`, "flop", f.includes("_S2_") ? "S2" : f.includes("squeeze") ? "squeeze" : "S1", n.line);
    }
  }
}
const agg = (rows) => ({ n: rows.length, mean: +(rows.reduce((s, r) => s + r.lossPct, 0) / rows.length).toFixed(3), max: +Math.max(...rows.map((r) => r.lossPct)).toFixed(3), floor: +(rows.reduce((s, r) => s + r.floorPct, 0) / rows.length).toFixed(3) });
console.log("held-out boards:", JSON.stringify(agg(results.filter((r) => r.held))));
console.log("training boards:", JSON.stringify(agg(results.filter((r) => !r.held))));
for (const r of results.filter((r) => r.held)) console.log("  ", r.name, r.lossPct, "(floor", r.floorPct + ")");
fs.writeFileSync(path.join(path.dirname(modelPath), "eval.json"), JSON.stringify(results, null, 1));
