#!/usr/bin/env bash
#
# build-host-glibc.sh — 在本机（aarch64/glibc 容器）编译 ptrace_supervisor，
# 用于「同内核、同 arch」的可行性验证与自检。产物：build/ptrace-supervisor
#
# 也顺带把 test/ 下的取证目标编成**静态**可执行文件（-static）：
# 静态目标被拒绝时，证据来自目标自己那次 open 的 EACCES，而不是动态加载器
# 被拦导致的启动失败，证据更干净。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CC="${CC:-gcc}"
OUT="${OUT:-$HERE/build/ptrace-supervisor}"
TEST_OUT="${TEST_OUT:-$HERE/test}"
CFLAGS="${CFLAGS:--O2 -Wall -Wextra -std=gnu11}"

mkdir -p "$(dirname "$OUT")" "$TEST_OUT"

echo "== host glibc build =="
echo "  cc:     $($CC --version | head -1)"
echo "  target: $(uname -m) glibc"
"$CC" $CFLAGS "$HERE/src/ptrace_supervisor.c" -o "$OUT"
echo "  -> $OUT ($(stat -c%s "$OUT") bytes)"

echo "== 取证目标（静态） =="
for t in target-openat target-openat2 target-connect; do
  "$CC" -O1 -static -Wall -o "$TEST_OUT/$t" "$HERE/test/$t.c"
  echo "  -> $TEST_OUT/$t"
done
"$CC" -O1 -static -pthread -Wall -o "$TEST_OUT/target-threads" "$HERE/test/target-threads.c"
echo "  -> $TEST_OUT/target-threads"

echo "== 自检 =="
"$OUT" --selftest || echo "  (自检未通过：本环境 ptrace 不可用或路径不可写)"
echo "完成。"
