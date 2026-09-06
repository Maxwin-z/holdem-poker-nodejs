// Convert a flop ev_table dump into the per-node table files score-net.js reads:
//   tables/<key>__root.json, __ipCheck, __oopFacing33, __oopFacing75
//   node flop-tables.js flop-out/<key>_thin_m1.json <key>
const fs = require("fs");
const path = require("path");
const [src, key] = process.argv.slice(2);
const d = JSON.parse(fs.readFileSync(src, "utf8"));
const NAMES = { "": "root", check: "ipCheck", "check,bet:33": "oopFacing33", "check,bet:75": "oopFacing75" };
const TABLES = path.join(__dirname, "tables");
for (const n of d.nodes) {
  const name = NAMES[n.line];
  if (!name) continue;
  const rows = n.combos.map((cards, i) => ({ cards, reach: n.reach[i], w: n.w[i], ev: n.actions.map((_, a) => (n.ev[a][i] === null ? NaN : n.ev[a][i])), sigma: n.actions.map((_, a) => n.sigma[a][i]) }));
  const table = { id: n.id, player: n.player, pot: n.pot, stacks: n.stacks, street: n.street, board: n.board, actions: n.actions, rows };
  fs.writeFileSync(path.join(TABLES, `${key}__${name}.json`), JSON.stringify(table));
  console.log(`${key}__${name}: ${rows.length} combos, pot ${n.pot}`);
}
