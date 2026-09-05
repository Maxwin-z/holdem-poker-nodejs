#!/usr/bin/env bash
# 收尾专用：本机 /root/autodl-tmp/missing-<SCEN>.txt 里列出的面，起一个 runner 一个面地解（线程按面数均分）。
#   bash assign-remote.sh <SCEN>
# 用于最后几个面时避免 8 台机器一起啃同一个面（占位文件只在解完后才出现，没法阻止同时开工）。
set -u
SCEN="${1:?scenario}"
case "$SCEN" in S1H|S2H|S3H) SF=/root/autodl-tmp/hu100-scenarios.json ;; *) SF=/root/autodl-tmp/scenarios-6max.json ;; esac
LIST=/root/autodl-tmp/missing-$SCEN.txt
n=$(grep -c . "$LIST")
[ "$n" -gt 0 ] || { echo "$(hostname): nothing assigned"; exit 0; }
cd /root/autodl-tmp/gto-trainer/pipeline || exit 1
export PATH="$HOME/.cargo/bin:$PATH"
for f in $(cat "$LIST"); do rm -f "/root/autodl-tmp/out-hu/${f}_$SCEN.failed"; done
MF=/root/autodl-tmp/m-assign-$SCEN.manifest
python3 scripts/runner.py gen-manifest --binary ./target/release/gto-pipeline --flops-file "$LIST" --scenarios "$SCEN" --scenario-file "$SF" --out "$MF" || exit 1
threads=$((30 / n)); [ "$threads" -ge 4 ] || threads=4
for i in $(seq 0 $((n - 1))); do
  setsid -f bash -c "exec python3 scripts/runner.py run --binary ./target/release/gto-pipeline --manifest $MF --out-dir /root/autodl-tmp/out-hu --shard $i/$n --threads $threads --slow-factor 4 --emit-tree turn --scenario-file $SF >> /root/autodl-tmp/assign-$SCEN-shard$i.log 2>&1 < /dev/null"
  sleep 5
done
sleep 20
echo "$(hostname | cut -c17-26): solvers $(pgrep -c gto-pipeline) on $(for p in $(pgrep -x gto-pipeline); do tr '\0' ' ' < /proc/$p/cmdline | grep -oE -- '--flop [A-Za-z0-9]+' | cut -d' ' -f2; done | tr '\n' ' ')"
