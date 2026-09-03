#!/usr/bin/env bash
# 云机上的接力脚本：等本机 S1H 的 worker 全部退出后，依次解六人桌新线 S2CC → S2P → S1P
# （scenarios-6max.json；S3P/S4 的范围还没定义，流水线会跳过）。每条线：生成带偏移的 manifest，
# 起 WORKERS 路 × THREADS 线程，等它们退出再下一条。多机之间的跳过靠本机 relay3.sh 放占位文件。
#   setsid -f bash -c 'bash /root/autodl-tmp/next-batch.sh <rotation> <workers> <threads> > /root/autodl-tmp/next-batch.log 2>&1 < /dev/null'
set -u
ROT="${1:?rotation 0..1}"; WORKERS="${2:-3}"; THREADS="${3:-10}"
cd /root/autodl-tmp/gto-trainer/pipeline || exit 1
export PATH="$HOME/.cargo/bin:$PATH"
SF=/root/autodl-tmp/scenarios-6max.json
OUT=/root/autodl-tmp/out-hu; mkdir -p "$OUT"
runners() { pgrep -f 'runner.py run' | grep -vc grep; }
echo "$(date '+%F %T') waiting for S1H workers to finish"
while [ "$(runners)" -gt 0 ]; do sleep 120; done
for SCEN in S2CC S2P S1P; do
  MF=/root/autodl-tmp/m-$SCEN.manifest
  if [ ! -f "$MF" ]; then
    python3 scripts/runner.py gen-manifest --binary ./target/release/gto-pipeline --flops-file flops-all-1755.txt \
        --scenarios "$SCEN" --scenario-file "$SF" --out "$MF.base" || { echo "gen-manifest $SCEN failed"; continue; }
    python3 - "$MF.base" "$MF" "$ROT" <<'EOF'
import sys
src, dst, rot = sys.argv[1], sys.argv[2], float(sys.argv[3])
lines = open(src).read().splitlines()
hdr = [l for l in lines if l.startswith("#") or not l.strip()]
items = [l for l in lines if l.strip() and not l.startswith("#")]
k = int(rot * len(items)) % len(items)
items = items[k:] + items[:k]
open(dst, "w").write("\n".join(hdr) + "\n" + "\n".join(items) + "\n")
print(f"manifest {dst}: {len(items)} items, start offset {k}")
EOF
  fi
  echo "$(date '+%F %T') launching $SCEN: $WORKERS workers x $THREADS threads"
  for i in $(seq 0 $((WORKERS - 1))); do
    setsid -f bash -c "exec python3 scripts/runner.py run --binary ./target/release/gto-pipeline --manifest $MF --out-dir $OUT --shard $i/$WORKERS --threads $THREADS --slow-factor 3 --emit-tree turn --scenario-file $SF >> /root/autodl-tmp/$SCEN-shard$i.log 2>&1 < /dev/null"
    sleep 15
  done
  sleep 60
  while [ "$(runners)" -gt 0 ]; do sleep 120; done
  echo "$(date '+%F %T') $SCEN workers finished: $(find $OUT -name "*_$SCEN.gtof" -size +0 | wc -l) real products here"
done
echo "$(date '+%F %T') all batches done on $(hostname)"
