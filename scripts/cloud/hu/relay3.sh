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
# ServerAlive：宿主机偶尔失联时会话会挂死，没有它整个标记循环就停在那台机器上
SSHOPT=(-i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=10 -o ServerAliveCountMax=3)
sshto() { ssh "${SSHOPT[@]}" -p "$1" "root@$2" "$3"; }
sshn() { ssh -n "${SSHOPT[@]}" -p "$1" "root@$2" "$3"; }   # 不读 stdin
if [ -n "${PULL_ONLY:-}" ]; then
  # 只回传：每 5 分钟从各机拉一遍真实产物，直到本机齐 1755
  while true; do
    while read -r port host; do
      [ -n "${port:-}" ] || continue
      rsync -az --timeout=170 --ignore-existing --min-size=1 --include="*_$SCEN.gtof" --include="*_$SCEN.json" --exclude='*' \
        -e "ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -p $port" \
        "root@$host:$R/" "$L/" 2>/dev/null
    done < "$MACHINES"
    n=$(ls "$L" | grep -c "_$SCEN.gtof$")
    echo "$(date '+%m-%d %H:%M') $SCEN pulled $n / 1755"
    [ "$n" -ge 1755 ] && break
    sleep 300
  done
  exit 0
fi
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
  # 拉取很慢（0.5–1 MB/s），会把标记周期拖到十几分钟，快解的线（S2CC 每面 29 秒）因此大量重复。
  # NO_PULL=1 时本循环只做标记（每 60 秒一轮），回传交给另一个循环（PULL_ONLY=1）。
  if [ -z "${NO_PULL:-}" ]; then
    while read -r port host; do
      [ -n "${port:-}" ] || continue
      rsync -az --timeout=170 --ignore-existing --min-size=1 --include="*_$SCEN.gtof" --include="*_$SCEN.json" --exclude='*' \
        -e "ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -p $port" \
        "root@$host:$R/" "$L/" 2>/dev/null
    done < "$MACHINES"
  fi
  [ "$n" -ge 1755 ] && [ "$(ls "$L" | grep -c "_$SCEN.gtof$")" -ge 1755 ] && break
  # 之前写成 "${NO_PULL:+60}${NO_PULL:-180}"，NO_PULL=1 时拼成 "601" 秒，标记周期变成 10 分钟
  if [ -n "${NO_PULL:-}" ]; then sleep 60; else sleep 180; fi
done
