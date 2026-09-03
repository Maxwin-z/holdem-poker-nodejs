#!/usr/bin/env bash
# 每 5 分钟把拉回本机的 S1H/S2H/S3H 产物同步到 U 盘的库目录（只同步完整文件，跳过 rsync 临时文件）
set -u
SRC="$HOME/workspace/gto-library-hu"; DST="/Volumes/mxSSD/gto-library/v1"
while true; do
  if [ -d "$DST" ]; then
    rsync -a --ignore-existing --min-size=1 --exclude='.*' --include='*_S[123]H.gtof' --include='*_S[123]H.json' \
      --include='*_S[12]P.gtof' --include='*_S[12]P.json' --include='*_S2CC.gtof' --include='*_S2CC.json' --exclude='*' "$SRC/" "$DST/" 2>/dev/null
    echo "$(date '+%m-%d %H:%M') usb: S3H $(ls "$DST" | grep -c _S3H.gtof) S2H $(ls "$DST" | grep -c _S2H.gtof) S1H $(ls "$DST" | grep -c _S1H.gtof) S2CC $(ls "$DST" | grep -c _S2CC.gtof) S2P $(ls "$DST" | grep -c _S2P.gtof) S1P $(ls "$DST" | grep -c _S1P.gtof)"
  else
    echo "$(date '+%m-%d %H:%M') usb not mounted"
  fi
  sleep 300
done
