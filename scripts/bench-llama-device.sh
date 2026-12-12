#!/usr/bin/env bash
# 在云手机上跑 llama.cpp 参数矩阵（需先 adb/root 把二进制放到 $DIR）
# 用法: DEVICE_DIR=/data/local/tmp/llama bash scripts/bench-llama-device.sh <model.gguf 绝对路径>
set -euo pipefail
DIR="${DEVICE_DIR:-/data/local/tmp/llama}"
MODEL="${1:?需要模型路径}"
run() { echo "== $*"; tsu -c "cd $DIR && sh -c 'unset LD_PRELOAD; ./llama-bench -m $MODEL $* -r 2 2>/dev/null' | grep -E 'pp|tg'"; }
for t in 4 6 8; do run "-p 128 -n 64 -t $t"; done
for lm in auto dio none mlock; do run "-p 128 -n 64 -t 6 -lm $lm"; done
for ub in 128 256 512; do run "-p 128 -n 64 -t 6 -lm dio -ub $ub"; done
for pr in 0 1 2 3; do run "-p 128 -n 64 -t 6 -lm dio --prio $pr"; done
