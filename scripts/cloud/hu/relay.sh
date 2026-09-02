#!/usr/bin/env bash
# 两台云机之间中继同步求解产物（经本机）：A 正序解、B 倒序解，谁先解完的面对方直接跳过。
# 只同步 out/solve/**.json，不覆盖已有文件（求解器写文件是原子改名，rsync 也是）。
set -u
KEY="$HOME/.ssh/autodl_ed25519"
A="root@connect.westc.seetacloud.com"; PA=51061
B="root@connect.bjb1.seetacloud.com"; PB=51598
REMOTE=/root/autodl-tmp/hu-preflop/out/solve/
LOCAL="${1:-$HOME/workspace/holdem-poker-nodejs/docs/gto-research-data/hu-preflop/solve-mirror}"
mkdir -p "$LOCAL"
sshA="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p $PA"
sshB="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p $PB"
while true; do
  # 拉：两边的新文件都汇到本机镜像
  rsync -az --ignore-existing --include='*/' --include='*.json' --exclude='*' -e "$sshA" "$A:$REMOTE" "$LOCAL/" 2>/dev/null
  rsync -az --ignore-existing --include='*/' --include='*.json' --exclude='*' -e "$sshB" "$B:$REMOTE" "$LOCAL/" 2>/dev/null
  # 推：镜像里对方没有的文件补过去
  rsync -az --ignore-existing --include='*/' --include='*.json' --exclude='*' -e "$sshA" "$LOCAL/" "$A:$REMOTE" 2>/dev/null
  rsync -az --ignore-existing --include='*/' --include='*.json' --exclude='*' -e "$sshB" "$LOCAL/" "$B:$REMOTE" 2>/dev/null
  echo "$(date '+%H:%M:%S') mirror: $(find "$LOCAL" -name '*.json' | wc -l | tr -d ' ') files"
  sleep 60
done
