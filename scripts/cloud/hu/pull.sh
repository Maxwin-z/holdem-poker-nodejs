#!/usr/bin/env bash
# 每 10 分钟把两台云机的 S2H/S3H 产物拉回本机（只拉完整文件：runner 写盘是临时文件 + 原子改名）。
set -u
KEY="$HOME/.ssh/autodl_ed25519"
DEST="${1:-$HOME/workspace/gto-library-hu}"
mkdir -p "$DEST"
while true; do
  for H in "51061 connect.westc.seetacloud.com" "51598 connect.bjb1.seetacloud.com"; do
    set -- $H
    rsync -az --ignore-existing --include='*_S[123]H.gtof' --include='*_S[123]H.json' --exclude='*' \
      -e "ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p $1" \
      "root@$2:/root/autodl-tmp/out-hu/" "$DEST/" 2>/dev/null
  done
  echo "$(date '+%H:%M') pulled: S3H $(ls "$DEST" | grep -c '_S3H.gtof') S2H $(ls "$DEST" | grep -c '_S2H.gtof') ($(du -sh "$DEST" | cut -f1))"
  sleep 600
done
