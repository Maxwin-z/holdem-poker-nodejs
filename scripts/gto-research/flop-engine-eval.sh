#!/bin/zsh
# Engine EV loss on flop decision points across every board with an S1 flop solve.
# Runs from the repo root (ts-node needs its tsconfig). Usage: zsh flop-engine-eval.sh
set -e
S=/private/tmp/claude-501/-Users-maxwin-workspace-holdem-poker-nodejs/33a18d86-e0c7-4a7a-886e-1739b0d8b106/scratchpad
cd /Users/maxwin/workspace/holdem-poker-nodejs
export TS_NODE_TRANSPILE_ONLY=1
SPOTS=()
for f in $S/flop-out/*_S1_root_thin_m1.json; do
  key=$(basename $f _thin_m1.json)
  node $S/flop-tables.js $f $key > /dev/null
  SPOTS+=($S/spots-flop/$key.json)
done
echo "boards: ${#SPOTS[@]}"
GTO_ANTIPUNT_MARGIN=0.02 GTO_SOUNDNESS_CALL=on npx ts-node $S/net-eval-flop.ts $S/flop-policies-old.json $SPOTS 2>&1 | grep -v Warning | tail -1
npx ts-node $S/net-eval-flop.ts $S/flop-policies-new.json $SPOTS 2>&1 | grep -v Warning | tail -1
cd $S
node score-net.js flop-policies-old.json > /dev/null 2>&1; cp net-score.json flop-score-old.json
node score-net.js flop-policies-new.json > /dev/null 2>&1; cp net-score.json flop-score-new.json
node -e '
const s=(f,node)=>{const rows=require("./"+f).filter(r=>r.node===node); if(!rows.length) return "n/a"; const m=(k)=>(rows.reduce((a,r)=>a+r[k],0)/rows.length).toFixed(2); const L=rows.map(r=>r.lossMixPct).sort((a,b)=>a-b); const k=rows[0].aggSolver.length; const sv=Array(k).fill(0), agg=Array(k).fill(0); for (const r of rows) for (let i=0;i<k;i++){ sv[i]+=r.aggSolver[i]/rows.length; agg[i]+=r.aggNet[i]/rows.length; } return `n=${rows.length} mix ${m("lossMixPct")} median ${L[Math.floor(L.length/2)].toFixed(2)} max ${L[L.length-1].toFixed(2)} argmax ${m("lossArgmaxPct")} passive ${m("lossPassivePct")} floor ${m("solverFloorPct")} solver ${sv.map(x=>(100*x).toFixed(0)).join("/")} engine ${agg.map(x=>(100*x).toFixed(0)).join("/")}`;};
for (const node of ["root","ipCheck","oopFacing33","oopFacing75"]) { console.log("FLOP",node,"old guards:", s("flop-score-old.json",node)); console.log("FLOP",node,"shipped   :", s("flop-score-new.json",node)); }'
