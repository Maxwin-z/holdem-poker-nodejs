#!/usr/bin/env bash
# S1H 多机协作中继（本机运行）。云机到本机只有 0.5–1 MB/s，所以「标记」和「回传」分开：
#   1) 每 3 分钟用 ls 收集每台机器上**真实**（非零字节）的 S1H 产物名，取并集；
#   2) 在每台机器上为它没有的名字放零字节占位文件（.json + .gtof），runner 逐项检查存在就跳过；
#   3) 顺带把真实产物慢慢拉回本机（--min-size=1 不拉占位文件）。
# 机器列表在 MACHINES 文件里，每行 "端口 主机"，加机器只要追加一行。
set -u
KEY="$HOME/.ssh/autodl_ed25519"
L="${1:-$HOME/workspace/gto-library-hu}"
MACHINES="${2:-$HOME/workspace/holdem-poker-nodejs/docs/gto-research-data/hu-preflop/machines.txt}"
SCEN="${3:-S1H}"
R=/root/autodl-tmp/out-hu
LIST="/tmp/$SCEN-real.txt"
mkdir -p "$L"
# 第三个参数是远端命令。之前漏传了它，ssh 就把 stdin（文件名清单）当脚本执行，占位文件一个也没建成。
sshto() { ssh -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p "$1" "root@$2" "$3"; }
sshn() { ssh -n -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p "$1" "root@$2" "$3"; }   # 不读 stdin
while true; do
  : > "$LIST"
  while read -r port host; do
    [ -n "${port:-}" ] || continue
    sshn "$port" "$host" "cd $R 2>/dev/null && find . -maxdepth 1 -name '*_$SCEN.*' -size +0 -printf '%f\n'" >> "$LIST" 2>/dev/null
  done < "$MACHINES"
  ls "$L" | grep "_$SCEN\.\(gtof\|json\)$" >> "$LIST"
  # 云机 ssh 的欢迎横幅也会混进来，只保留合法的产物名
  grep -E "^[2-9TJQKA][cdhs][2-9TJQKA][cdhs][2-9TJQKA][cdhs]_$SCEN\.(gtof|json)$" "$LIST" | sort -u > "$LIST.tmp" && mv "$LIST.tmp" "$LIST"
  while read -r port host; do
    [ -n "${port:-}" ] || continue
    sshto "$port" "$host" "mkdir -p $R && cd $R && while read -r f; do [ -e \"\$f\" ] || : > \"\$f\"; done" < "$LIST" 2>/dev/null
  done < "$MACHINES"
  n=$(grep -c "_$SCEN.gtof$" "$LIST")
  echo "$(date '+%m-%d %H:%M') $SCEN done $n / 1755, local $(ls "$L" | grep -c "_$SCEN.gtof$")"
  while read -r port host; do
    [ -n "${port:-}" ] || continue
    rsync -az --timeout=170 --ignore-existing --min-size=1 --include="*_$SCEN.gtof" --include="*_$SCEN.json" --exclude='*' \
      -e "ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p $port" \
      "root@$host:$R/" "$L/" 2>/dev/null
  done < "$MACHINES"
  [ "$n" -ge 1755 ] && [ "$(ls "$L" | grep -c "_$SCEN.gtof$")" -ge 1755 ] && break
  sleep 180
done
