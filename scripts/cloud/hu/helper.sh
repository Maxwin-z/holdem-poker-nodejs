#!/usr/bin/env bash
# B 机帮 A 机收尾：对给定 manifest 起 8 个分片（每片 4 线程），产物写进本机 out-hu；
# 中继会把 A 已解的面同步过来，runner 逐项检查产物存在就跳过。
set -u
MF="${1:?manifest}"
cd /root/autodl-tmp/gto-trainer/pipeline || exit 1
export PATH="$HOME/.cargo/bin:$PATH"
for i in $(seq 0 7); do
  setsid -f bash -c "exec python3 scripts/runner.py run --binary ./target/release/gto-pipeline --manifest $MF --out-dir /root/autodl-tmp/out-hu --shard $i/8 --threads 4 --slow-factor 3 --emit-tree turn --scenario-file /root/autodl-tmp/hu100-scenarios.json >> /root/autodl-tmp/helper-shard$i.log 2>&1 < /dev/null"
  sleep 3
done
sleep 5
echo "helper shards: $(pgrep -f 'runner.py run' | wc -l) solvers: $(pgrep -c gto-pipeline)"
