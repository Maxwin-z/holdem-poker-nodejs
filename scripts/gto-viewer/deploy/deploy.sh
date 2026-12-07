#!/usr/bin/env bash
# 把速查更新到线上。只覆盖应用文件 + 装依赖 + 重启服务：不碰 Caddy、不碰策略库、
# 不碰旁边那两个库服务（:5310 给 codecrab.dev 的 Worker，:5311 给 notebook）。
# unit 文件和 billing.env 也不传（见 README「付费」一节的首次部署步骤）。
set -euo pipefail
HOST="${1:-ecs-ark}"
cd "$(dirname "$0")/.."
# 先查 billing.env 在不在：unit 里 EnvironmentFile 没有 `-` 前缀，文件不在服务就起不来
ssh "$HOST" 'test -f /opt/gto-viewer/billing.env' || {
  echo "✗ $HOST 上没有 /opt/gto-viewer/billing.env —— 先按 README「付费」一节建好再部署" >&2; exit 2; }
ssh "$HOST" 'mkdir -p /opt/gto-viewer/app/certs'
# 本地先严格检查一遍 AI 提示词配置（rollout.json / tools.json / prompts），不合法就别传
python3 ai_agent_registry.py ai_agent
scp server.py lib_backend.py handeval.py billing.py ai_proxy.py ai_archive.py ai_agent_registry.py ai_numcheck.py \
  index.html requirements.txt "$HOST:/opt/gto-viewer/app/"
# AI 教练的提示词、工具、灰度比例（服务端热加载；合约说明 CONTRACT.md 和 examples 一起传，不影响）
scp -r ai_agent "$HOST:/opt/gto-viewer/app/"
scp certs/AppleRootCA-G3.cer "$HOST:/opt/gto-viewer/app/certs/"
# 习题题库（/api/drill）：gto-trainer/pipeline/scripts/build_drill_bank.py 的产物，不进 git
if [ -f drill-bank.sqlite ]; then scp drill-bank.sqlite "$HOST:/opt/gto-viewer/app/"; fi
# venv 放在 app/ 外面，scp 覆盖应用文件不会动到它；依赖版本钉在 requirements.txt。
# 这台机器没装 python3-venv（没有 ensurepip），所以 venv 建成不带 pip 的，用系统的 pip3 往里装；
# 机器默认的 pip 镜像（mirrors.ivolces.com）停在旧版本、没有钉的那版，直接走 PyPI。
ssh "$HOST" 'set -e
  [ -x /opt/gto-viewer/venv/bin/python ] || python3 -m venv --without-pip /opt/gto-viewer/venv
  pip3 --python /opt/gto-viewer/venv/bin/python install -q --disable-pip-version-check \
    --root-user-action=ignore -i https://pypi.org/simple -r /opt/gto-viewer/app/requirements.txt
  # 装坏了就别重启：新 unit 用 venv 的 python，导入不了会一直崩溃重启
  cd /opt/gto-viewer/app && /opt/gto-viewer/venv/bin/python -c "import billing, appstoreserverlibrary.signed_data_verifier, ai_proxy, ai_archive, ai_agent_registry, ai_numcheck, pymysql"
  /opt/gto-viewer/venv/bin/python ai_agent_registry.py ai_agent
  grep -q "EnvironmentFile=/opt/gto-viewer/billing.env" /etc/systemd/system/gto-viewer.service ||
    echo "⚠️  线上的 unit 还是旧的（不带 billing.env）：付费没开。scp deploy/gto-viewer.service 过去再 daemon-reload"'
ssh "$HOST" 'systemctl restart gto-viewer && sleep 2 && systemctl is-active gto-viewer && journalctl -u gto-viewer -n 8 --no-pager'
