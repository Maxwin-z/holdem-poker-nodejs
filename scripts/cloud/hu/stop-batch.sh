#!/usr/bin/env bash
# 停掉云机上的跑批：先杀守护再杀 runner，最后杀求解器（自身命令行只有 "bash stop-batch.sh"）
set -u
pkill -f supervise.sh; sleep 1
pkill -f 'runner.py run'; sleep 2
pkill -f 'gto-pipeline solve'; sleep 2
pkill -9 -f 'gto-pipeline solve' 2>/dev/null
echo "$(hostname): supervisors $(pgrep -f supervise.sh | wc -l) runners $(pgrep -f 'runner.py run' | wc -l) solvers $(pgrep -c gto-pipeline)"
