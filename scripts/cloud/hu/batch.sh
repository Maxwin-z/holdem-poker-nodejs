#!/usr/bin/env bash
# 云机上启动 S3H + S2H 全量重解（1755 面，导出转牌树），两台机器各认领一半分片。
#   bash batch.sh <SHARD_BASE>      A: 0   B: 8   （SHARD_TOTAL=16，每台 8 并发 × 4 线程）
set -u
BASE="${1:?SHARD_BASE}"
export SCENARIO_FILE=/root/autodl-tmp/hu100-scenarios.json
export OUT=/root/autodl-tmp/out-hu
export WORK=/root/autodl-tmp/gto-work
export SHARD_TOTAL=16 SHARD_BASE="$BASE" CONC_OVERRIDE=8
export SLOW_FACTOR=3            # 云机单核约为 M1 Max 的 0.4×，看门狗预算放大
export MIRROR=cn DETACH=1
export PATH="$HOME/.cargo/bin:$PATH"
mkdir -p "$OUT" "$WORK"
cd /root/autodl-tmp/gto-trainer/pipeline || exit 1
./target/release/gto-pipeline scenarios --scenario-file "$SCENARIO_FILE" | grep -E 'S[123]H' || { echo "scenario file not loadable"; exit 1; }
bash scripts/cloud-run.sh . "S3H,S2H" > /root/autodl-tmp/batch.log 2>&1 < /dev/null
echo "cloud-run exit $?"; tail -5 /root/autodl-tmp/batch.log
