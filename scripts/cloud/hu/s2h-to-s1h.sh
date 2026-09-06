#!/usr/bin/env bash
# 看着 S2H 收尾，一台机器上 S2H 的 runner 一退出就在它上面启动 S1H（A 偏移 0，B 偏移 0.5）。
# 用 bash 3.2 也能跑（macOS 默认 bash 没有关联数组）。
set -u
KEY="$HOME/.ssh/autodl_ed25519"
S="$(cd "$(dirname "$0")" && pwd)"
STATE=/tmp/s2h-to-s1h.done
touch "$STATE"
rot_of() { case "$1" in connect.westc.seetacloud.com) echo 0 ;; connect.bjb1.seetacloud.com) echo 0.5 ;; *) echo 0.25 ;; esac; }
# -n：脚本里的 ssh 不能去读脚本的 stdin，否则会挂住
sshto() { ssh -n -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p "$1" "root@$2"; }
while true; do
  pending=0
  for H in "51061 connect.westc.seetacloud.com" "51598 connect.bjb1.seetacloud.com"; do
    set -- $H; port=$1; host=$2
    grep -q "^$host$" "$STATE" && continue
    pending=1
    # 云机的 ssh 会先打一段欢迎横幅，只取最后一行
    st=$(sshto "$port" "$host" "echo \"RUN \$(pgrep -f 'runner.py run' | grep -vc grep) \$(ls /root/autodl-tmp/out-hu | grep -c _S2H.gtof)\"" 2>/dev/null | grep -E '^RUN [0-9]+ [0-9]+$' | tail -1 | cut -d' ' -f2-)
    runners=${st%% *}; s2h=${st##* }
    echo "$(date '+%H:%M') $host runners=${runners:-?} S2H=${s2h:-?}"
    if [ "${runners:-1}" = "0" ]; then
      rot=$(rot_of "$host")
      echo "$(date '+%H:%M') $host: S2H runners gone → 停守护、启动 S1H（偏移 $rot）"
      scp -q -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -P "$port" "$S/stop-batch.sh" "$S/s1h-launch.sh" "root@$host:/root/autodl-tmp/"
      sshto "$port" "$host" "bash /root/autodl-tmp/stop-batch.sh; bash /root/autodl-tmp/s1h-launch.sh $rot 4 8"
      echo "$host" >> "$STATE"
    fi
  done
  [ "$pending" = 0 ] && break
  sleep 120
done
echo "both machines on S1H"
