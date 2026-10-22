#!/usr/bin/env bash
# 把速查更新到线上。只覆盖应用文件 + 重启服务：不碰 Caddy、不碰策略库、
# 不碰旁边那两个库服务（:5310 给 codecrab.dev 的 Worker，:5311 给 notebook）。
set -euo pipefail
HOST="${1:-ecs-ark}"
cd "$(dirname "$0")/.."
scp server.py lib_backend.py handeval.py index.html "$HOST:/opt/gto-viewer/app/"
# 习题题库（/api/drill）：gto-trainer/pipeline/scripts/build_drill_bank.py 的产物，不进 git
if [ -f drill-bank.sqlite ]; then scp drill-bank.sqlite "$HOST:/opt/gto-viewer/app/"; fi
ssh "$HOST" 'systemctl restart gto-viewer && sleep 2 && systemctl is-active gto-viewer && journalctl -u gto-viewer -n 4 --no-pager'
