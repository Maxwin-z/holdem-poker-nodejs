#!/usr/bin/env bash
# S2H 收尾阶段的中继：A 正序、B 倒序解同一批剩余面，经本机每 90 秒互通产物，两边按产物存在跳过。
set -u
KEY="$HOME/.ssh/autodl_ed25519"
A="root@connect.westc.seetacloud.com"; PA=51061
B="root@connect.bjb1.seetacloud.com"; PB=51598
R=/root/autodl-tmp/out-hu/
L="$HOME/workspace/gto-library-hu"
sshA="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p $PA"
sshB="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p $PB"
INC=(--include='*_S2H.gtof' --include='*_S2H.json' --exclude='*')
while true; do
  rsync -az --ignore-existing "${INC[@]}" -e "$sshA" "$A:$R" "$L/" 2>/dev/null
  rsync -az --ignore-existing "${INC[@]}" -e "$sshB" "$B:$R" "$L/" 2>/dev/null
  rsync -az --ignore-existing "${INC[@]}" -e "$sshA" "$L/" "$A:$R" 2>/dev/null
  rsync -az --ignore-existing "${INC[@]}" -e "$sshB" "$L/" "$B:$R" 2>/dev/null
  n=$(ls "$L" | grep -c '_S2H.gtof')
  echo "$(date '+%H:%M:%S') S2H local $n"
  [ "$n" -ge 1755 ] && break
  sleep 90
done
