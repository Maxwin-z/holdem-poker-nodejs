/** Dump library reach weights + strategy + meta for one node to JSON. Usage: ts-node lib-fetch.ts <flop> <scenario> <history csv> <out.json> */
import * as fs from "fs";
import { HttpLibraryClient } from "/Users/maxwin/workspace/holdem-poker-nodejs/src/server/gto-library/http-client";
async function main() {
  const [flop, scenario, hist, out] = process.argv.slice(2);
  const history = hist ? hist.split(",").map((t) => (/^[2-9TJQKA][cdhs]$/.test(t) ? { card: t } : { action: t })) : [];
  const c = new HttpLibraryClient(process.env.GTO_LIBRARY_URL!, process.env.GTO_LIBRARY_SECRET!);
  const t0 = Date.now();
  const meta = await c.meta(scenario);
  const weights = await c.weights(flop, scenario, history);
  const strategy = await c.strategy(flop, scenario, history);
  const ms = Date.now() - t0;
  fs.writeFileSync(out, JSON.stringify({ flop, scenario, history, meta, weights, strategy }, null, 1));
  const nz = (a: number[]) => a.filter((x) => x > 0).length;
  console.log(`${flop} ${scenario} [${hist}] -> node ${weights?.node} canon ${weights?.canonFlop} oop nz ${weights ? nz(weights.oop) : "-"} ip nz ${weights ? nz(weights.ip) : "-"} max ${weights ? Math.max(...weights.oop).toFixed(3) : "-"} strat player ${strategy?.player} actions ${strategy?.actions} cells ${strategy?.cells.length} (${ms}ms)`);
}
main().catch((e) => { console.error(e); process.exit(1); });
