#!/usr/bin/env bash
# 在云机上拉起 next-batch.sh（幂等）。单独成文件是因为 ssh 命令行里一旦出现
# "next-batch.sh" 字样，pgrep 就会匹配到发起它的那个 shell，守卫永远判定「已在跑」。
#   bash chain-start.sh <rotation> <workers> <threads>
set -u
if pgrep -f 'bash /root/autodl-tmp/next-batch.sh' >/dev/null; then
  echo "already running: $(pgrep -f 'bash /root/autodl-tmp/next-batch.sh' | tr '\n' ' ')"
  exit 0
fi
setsid -f bash -c "bash /root/autodl-tmp/next-batch.sh $1 $2 $3 > /root/autodl-tmp/next-batch.log 2>&1 < /dev/null"
sleep 3
echo "started: $(pgrep -f 'bash /root/autodl-tmp/next-batch.sh' | tr '\n' ' ') log: $(tail -1 /root/autodl-tmp/next-batch.log 2>/dev/null | cut -c1-70)"
