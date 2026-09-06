#!/usr/bin/env bash
# 把 U 盘上的某几条线传到 VPS。库在线上是 `.gtof.gz`（明文 118 GB 放不下 59 GB 的盘），
# `.json` 边车保持明文（读取器要直接读它拿根节点 EV）。
#
#   ./upload-lines.sh S2P S2CC S1P
#
# 断了直接重跑：压缩和 rsync 都跳过已完成的文件。
set -euo pipefail

SRC="${GTO_SRC:-/Volumes/mxSSD/gto-library/v1}"
STAGE="${GTO_STAGE:-/Volumes/mxSSD/gto-library/upload}"
HOST="${GTO_HOST:-ecs-ark}"
DEST=/opt/gto-library/v1p
RSYNC="${RSYNC:-/opt/homebrew/bin/rsync}"   # 系统自带的是 openrsync，没有 --info

[ -d "$SRC" ] || { echo "✗ 找不到库：$SRC（U 盘没挂？）" >&2; exit 2; }
mkdir -p "$STAGE"
ssh "$HOST" "mkdir -p $DEST && chown www-data:www-data $DEST"

for S in "$@"; do
  echo "=== $S 压缩 $(date +%H:%M:%S)"
  cd "$SRC"
  # -6 是库里既有文件用的档位；-P 4 是 M1 Max 上压缩比上行带宽快得多，4 路够了。
  ls *_"$S".gtof | xargs -P 4 -I{} sh -c \
    '[ -s "'"$STAGE"'/$1.gz" ] || gzip -6 -c "$1" > "'"$STAGE"'/$1.gz"' _ {}
  cp -n *_"$S".json "$STAGE"/ 2>/dev/null || true
  du -sh "$STAGE"

  echo "=== $S 上传 $(date +%H:%M:%S)"
  "$RSYNC" -a --partial --info=progress2 \
    --include="*_${S}.gtof.gz" --include="*_${S}.json" --exclude="*" \
    "$STAGE"/ "$HOST:$DEST/"

  echo "=== $S 建软链进 v1all $(date +%H:%M:%S)"
  ssh "$HOST" "cd $DEST && ls *_${S}.gtof.gz *_${S}.json | \
    xargs -I{} ln -sfn $DEST/{} /opt/gto-library/v1all/{} && \
    chown -h www-data:www-data /opt/gto-library/v1all/*_${S}.* && \
    chown www-data:www-data $DEST/*_${S}.* && \
    df -h / | tail -1"
  echo "=== $S 完成 $(date +%H:%M:%S)"
done

echo "全部完成。线上剧本清单："
ssh "$HOST" 'ls /opt/gto-library/v1all | sed -E "s/^[^_]+_//; s/\..*$//" | sort | uniq -c'
