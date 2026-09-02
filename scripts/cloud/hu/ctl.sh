#!/usr/bin/env bash
# 云机上的控制脚本（自身命令行只有 "bash ctl.sh …"，pkill 不会误杀自己）
#   ctl.sh stop            停掉驱动和求解器
#   ctl.sh clean-r1        删除第 1 轮产物和 round-0.json（让驱动重算第 0 轮均衡）
#   ctl.sh start [extra]   后台启动驱动（extra 例如 --reverse）
#   ctl.sh status
set -u
OUT=/root/autodl-tmp/hu-preflop/out
case "${1:-status}" in
  stop)
    pkill -f 'python3 hu-preflop.py' ; sleep 1
    pkill -f 'gto-pipeline solve' ; sleep 2
    pkill -9 -f 'gto-pipeline solve' 2>/dev/null
    echo "stopped: drivers $(pgrep -f 'python3 hu-preflop.py' | wc -l) solvers $(pgrep -c gto-pipeline)"
    ;;
  clean-r1)
    rm -rf "$OUT/solve/r1" "$OUT/scenarios-r1.json" "$OUT/round-0.json" "$OUT/round-1.json"
    echo "cleaned: $(ls $OUT)"
    ;;
  start)
    shift
    cd /root/autodl-tmp/hu-preflop || exit 1
    export GTO_PIPELINE=/root/autodl-tmp/gto-trainer/pipeline
    setsid -f bash -c "exec python3 hu-preflop.py --flops 20 --rounds 2 --seed 7 --jobs 4 --threads 8 $* --out $OUT --equity /root/autodl-tmp/hu-preflop/hu-preflop-equity.json > /root/autodl-tmp/hu-preflop/run.log 2>&1 < /dev/null"
    echo "launched with: $*"
    ;;
  status)
    echo "$(hostname): drivers $(pgrep -f 'python3 hu-preflop.py' | wc -l) solvers $(pgrep -c gto-pipeline) r0=$(ls $OUT/solve/r0 2>/dev/null | wc -l) r1=$(ls $OUT/solve/r1 2>/dev/null | wc -l) r2=$(ls $OUT/solve/r2 2>/dev/null | wc -l) rounds=$(ls $OUT/round-*.json 2>/dev/null | xargs -n1 basename 2>/dev/null | tr '\n' ' ')"
    grep -E 'terminal fit|equilibrium under|moved|sb_open|bb_vs|sb_vs|=== round|converged|Error|Traceback' /root/autodl-tmp/hu-preflop/run.log 2>/dev/null | tail -${2:-14} | cut -c1-150
    ;;
esac
