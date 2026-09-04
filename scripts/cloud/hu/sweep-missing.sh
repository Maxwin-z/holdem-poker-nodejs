#!/usr/bin/env bash
# 收尾：把某条线在所有机器上都没解出来的面（多半是 60GB 容器上被 OOM 杀掉的 A 高彩虹面）
# 汇成一份 manifest，交给一台内存大的机器少量并行地解。
#   bash sweep-missing.sh <SCEN> <port> <host> [workers=2] [threads=10]
# 依赖本机 relay3.sh 维护的 /tmp/<SCEN>-real.txt（所有机器真实产物的并集）。
set -u
SCEN="${1:?scenario}"; PORT="${2:?port}"; HOST="${3:?host}"; WORKERS="${4:-2}"; THREADS="${5:-10}"
KEY="$HOME/.ssh/autodl_ed25519"
SSH="ssh -n -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p $PORT root@$HOST"
PIPE=~/workspace/gto-trainer/pipeline
case "$SCEN" in S1H|S2H|S3H) SF=/root/autodl-tmp/hu100-scenarios.json ;; *) SF=/root/autodl-tmp/scenarios-6max.json ;; esac
grep -oE "^[2-9TJQKA][cdhs][2-9TJQKA][cdhs][2-9TJQKA][cdhs]" "/tmp/$SCEN-real.txt" | sort -u > /tmp/$SCEN-done-flops.txt
grep -v '^#' "$PIPE/flops-all-1755.txt" | grep -v '^$' | sort > /tmp/all-flops.txt
comm -23 /tmp/all-flops.txt /tmp/$SCEN-done-flops.txt > /tmp/$SCEN-missing.txt
n=$(wc -l < /tmp/$SCEN-missing.txt | tr -d ' ')
echo "$SCEN missing: $n flops: $(tr '\n' ' ' < /tmp/$SCEN-missing.txt)"
[ "$n" -gt 0 ] || exit 0
scp -q -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -P "$PORT" /tmp/$SCEN-missing.txt "root@$HOST:/root/autodl-tmp/missing-$SCEN.txt"
cat > /tmp/sweep-remote.sh <<EOF
set -u
cd /root/autodl-tmp/gto-trainer/pipeline || exit 1
export PATH="\$HOME/.cargo/bin:\$PATH"
# 失败标记会让 runner 跳过该项，收尾前先清掉
for f in \$(cat /root/autodl-tmp/missing-$SCEN.txt); do rm -f /root/autodl-tmp/out-hu/\${f}_$SCEN.failed /root/autodl-tmp/out-hu/\${f}_$SCEN.fail*; done
MF=/root/autodl-tmp/m-sweep-$SCEN.manifest
python3 scripts/runner.py gen-manifest --binary ./target/release/gto-pipeline --flops-file /root/autodl-tmp/missing-$SCEN.txt --scenarios $SCEN --scenario-file $SF --out \$MF || exit 1
for i in \$(seq 0 $((WORKERS - 1))); do
  setsid -f bash -c "exec python3 scripts/runner.py run --binary ./target/release/gto-pipeline --manifest \$MF --out-dir /root/autodl-tmp/out-hu --shard \$i/$WORKERS --threads $THREADS --slow-factor 4 --emit-tree turn --scenario-file $SF >> /root/autodl-tmp/sweep-$SCEN-shard\$i.log 2>&1 < /dev/null"
  sleep 10
done
echo "sweep launched: \$(pgrep -f 'runner.py run' | grep -vc grep) runners"
EOF
scp -q -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -P "$PORT" /tmp/sweep-remote.sh "root@$HOST:/root/autodl-tmp/sweep-remote.sh"
$SSH "bash /root/autodl-tmp/sweep-remote.sh" 2>&1 | grep -v unminimize | tail -3
