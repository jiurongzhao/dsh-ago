#!/usr/bin/env bash
# 安全启动推理：cgroup 内存上限 + nice + 必带 -c（防 DSH 被拖死）
# 用法: llm-safe.sh <模型文件> <端口> [额外参数...]
set -u
MODEL="$1"; PORT="$2"; shift 2
CG=/dev/memcg/llm
LIMIT=${LLM_MEM_LIMIT:-5368709120}   # 5GB
tsu -c "mkdir -p $CG 2>/dev/null; echo $LIMIT > $CG/memory.limit_in_bytes 2>/dev/null; echo $CG > /tmp/llm_cg_path; echo cgroup_ready=\$(cat $CG/memory.limit_in_bytes)"
tsu -c "cd /data/local/tmp/llama && (unset LD_PRELOAD; setsid nohup nice -n 5 ./llama-server -m models/$MODEL -t 6 -c 2048 -np 1 -lm dio \"\$@\" --port $PORT --host 127.0.0.1 > /data/local/tmp/llama/safe-$PORT.log 2>&1 &) ; sleep 2; PID=\$(pgrep -f 'llama-server.*--port $PORT' | head -1); if [ -n \"\$PID\" ]; then echo \$PID > $CG/tasks 2>/dev/null && echo \"pid=\$PID cgrouped\"; else echo 'pid not found'; fi" 
