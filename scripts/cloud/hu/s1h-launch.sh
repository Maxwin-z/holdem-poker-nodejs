#!/usr/bin/env bash
# 在一台云机上启动 S1H 全量重解（1755 面，导出转牌树）。
#   bash s1h-launch.sh <rotation> [workers=4] [threads=8]
# rotation 是任务表的起点偏移（0..1），每台机器给不同的偏移：A 0、B 0.5、C 0.25、D 0.75 …
# 各机按自己的顺序解同一张表，产物经本机中继互通（对方已解的面以占位文件标记），runner 逐项跳过。
set -u
ROT="${1:?rotation 0..1}"; WORKERS="${2:-4}"; THREADS="${3:-8}"
cd /root/autodl-tmp/gto-trainer/pipeline || exit 1
export PATH="$HOME/.cargo/bin:$PATH"
SF=/root/autodl-tmp/hu100-scenarios.json
OUT=/root/autodl-tmp/out-hu; mkdir -p "$OUT"
MF=/root/autodl-tmp/m-s1h.manifest
if [ ! -f "$MF" ]; then
  python3 scripts/runner.py gen-manifest --binary ./target/release/gto-pipeline --flops-file flops-all-1755.txt \
      --scenarios S1H --scenario-file "$SF" --out "$MF.base" || exit 1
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
for i in $(seq 0 $((WORKERS - 1))); do
  setsid -f bash -c "exec python3 scripts/runner.py run --binary ./target/release/gto-pipeline --manifest $MF --out-dir $OUT --shard $i/$WORKERS --threads $THREADS --slow-factor 3 --emit-tree turn --scenario-file $SF >> /root/autodl-tmp/s1h-shard$i.log 2>&1 < /dev/null"
  sleep 20
done
sleep 5
echo "$(hostname): S1H workers $(pgrep -f 'runner.py run' | wc -l) solvers $(pgrep -c gto-pipeline)"
