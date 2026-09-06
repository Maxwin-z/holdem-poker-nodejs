#!/usr/bin/env bash
# 把一台新租的 AutoDL 机器接进 S1H 批次（本机运行）。前提：用户已用
#   ssh-copy-id -i ~/.ssh/autodl_ed25519.pub -p <port> root@<host>
# 装好密钥。用法：bash add-machine.sh <port> <host> <rotation 0..1>
set -eu
PORT="$1"; HOST="$2"; ROT="$3"
WORKERS="${4:-3}"; THREADS="${5:-10}"     # 60GB 容器 3×10；120GB 容器可 5×6（每解 11–16GB）
KEY="$HOME/.ssh/autodl_ed25519"
S="$(cd "$(dirname "$0")" && pwd)"
SSH="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p $PORT root@$HOST"
REPO="$HOME/workspace/holdem-poker-nodejs"
echo "== $HOST: 同步源码"
rsync -az --exclude target --exclude 'out*' --exclude '.git' --exclude '__pycache__' \
  -e "ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -p $PORT" ~/workspace/gto-trainer/ "root@$HOST:/root/autodl-tmp/gto-trainer/"
$SSH 'mkdir -p /root/autodl-tmp/gto-trainer/vendor/postflop-solver/.git /root/autodl-tmp/out-hu'
echo "== $HOST: 系统依赖（apt）"
$SSH 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq >/tmp/apt.log 2>&1; apt-get install -y -qq build-essential python3 pkg-config >>/tmp/apt.log 2>&1; echo "apt exit $?"; python3 --version; cc --version | head -1'
echo "== $HOST: Rust + 编译（后台，约 5 分钟）"
scp -q -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -P "$PORT" "$S/cloud-setup.sh" "$S/s1h-launch.sh" "$S/stop-batch.sh" \
  "$REPO/docs/gto-research-data/hu-preflop/hu100-scenarios.json" "root@$HOST:/root/autodl-tmp/"
$SSH 'chmod +x /root/autodl-tmp/*.sh; nohup /root/autodl-tmp/cloud-setup.sh > /root/autodl-tmp/setup.log 2>&1 < /dev/null &'
for i in $(seq 1 60); do
  sleep 30
  if $SSH 'grep -q "=== done" /root/autodl-tmp/setup.log 2>/dev/null'; then break; fi
done
$SSH 'tail -2 /root/autodl-tmp/setup.log; ls -la /root/autodl-tmp/gto-trainer/pipeline/target/release/gto-pipeline'
if [ -n "${SKIP_S1H:-}" ]; then
  echo "== $HOST: 不起 S1H，直接装接力链（S2CC → S2P → S1P，偏移 $ROT）"
  scp -q -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -P "$PORT" "$S/next-batch.sh" "$S/chain-start.sh" \
    "$REPO/docs/cloud/scenarios-6max.json" "root@$HOST:/root/autodl-tmp/"
  # chain-start 会让这次 ssh 挂住（setsid 子进程持有会话），放后台并限时
  $SSH "bash /root/autodl-tmp/chain-start.sh $ROT $WORKERS $THREADS" > /tmp/chain-start-$PORT.log 2>&1 &
  sleep 20; kill $! 2>/dev/null
  $SSH 'echo "chain $(ps -eo args | grep -c "^bash /root/autodl-tmp/next-batch.sh") log: $(tail -1 /root/autodl-tmp/next-batch.log 2>/dev/null | cut -c1-70)"' 2>/dev/null | tail -1
else
  echo "== $HOST: 启动 S1H（偏移 $ROT）"
  $SSH "bash /root/autodl-tmp/s1h-launch.sh $ROT $WORKERS $THREADS"
fi
echo "$PORT $HOST" >> "$REPO/docs/gto-research-data/hu-preflop/machines.txt"
echo "已加入 machines.txt；中继 relay3.sh 下一轮会把它纳入同步"
