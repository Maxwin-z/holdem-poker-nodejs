#!/usr/bin/env bash
# 优雅停机：不再开始新的面，让正在跑的求解跑完（求解器自己写产物，杀掉 runner 不影响它）。
# 先杀接力脚本（否则它会在 worker 退出后拉起下一条线），再杀 runner，求解器留着。
set -u
pkill -f 'bash /root/autodl-tmp/next-batch.sh' 2>/dev/null
sleep 1
pkill -f 'runner.py run' 2>/dev/null
sleep 2
echo "$(hostname): chain $(pgrep -f 'bash /root/autodl-tmp/next-batch.sh' | wc -l) runners $(pgrep -f 'runner.py run' | grep -vc grep) solvers still running $(pgrep -c gto-pipeline)"
for p in $(pgrep -x gto-pipeline); do
  echo "  pid $p elapsed $(ps -o etime= -p $p | tr -d ' ') : $(tr '\0' ' ' < /proc/$p/cmdline | grep -oE -- '--flop [A-Za-z0-9]+ --scenario [A-Za-z0-9]+')"
done
