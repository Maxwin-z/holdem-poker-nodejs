#!/usr/bin/env bash
# 一屏看全：本机循环、各线进度、每台机器的求解进程 / 产物数 / 失败 / 磁盘 / 接力状态 / 负载。
set -u
KEY="$HOME/.ssh/autodl_ed25519"
L="$HOME/workspace/gto-library-hu/.logs"
MACHINES="${1:-$HOME/workspace/holdem-poker-nodejs/docs/gto-research-data/hu-preflop/machines.txt}"
echo "== $(date '+%m-%d %H:%M')  loops: relay3 $(pgrep -f relay3.sh | wc -l | tr -d ' ') usb-sync $(pgrep -f usb-sync.sh | wc -l | tr -d ' ')"
for f in relay3-s1h relay3-S2CC relay3-S2P relay3-S1P; do [ -f "$L/$f.log" ] && grep -v unminimize "$L/$f.log" | tail -1; done
[ -f "$L/usb-sync.log" ] && tail -1 "$L/usb-sync.log"
while read -r port host; do
  [ -n "${port:-}" ] || continue
  r=$(ssh -n -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 -p "$port" "root@$host" \
    'echo "RUN $(hostname | cut -c17-26) load $(cut -d" " -f1 /proc/loadavg) solvers $(pgrep -c gto-pipeline) S1H $(find /root/autodl-tmp/out-hu -name "*_S1H.gtof" -size +0 | wc -l) S2CC $(find /root/autodl-tmp/out-hu -name "*_S2CC.gtof" -size +0 | wc -l) S2P $(find /root/autodl-tmp/out-hu -name "*_S2P.gtof" -size +0 | wc -l) S1P $(find /root/autodl-tmp/out-hu -name "*_S1P.gtof" -size +0 | wc -l) fails $(ls /root/autodl-tmp/out-hu/*.fail* 2>/dev/null | wc -l) disk $(df -h /root/autodl-tmp | tail -1 | awk "{print \$4}") chain $(ps -eo args | grep -c "^bash /root/autodl-tmp/next-batch.sh"): $(tail -1 /root/autodl-tmp/next-batch.log 2>/dev/null | cut -c1-45)"' 2>&1 | grep '^RUN' | sed 's/^RUN //')
  echo "$port ${r:-NO ANSWER}"
done < "$MACHINES"
