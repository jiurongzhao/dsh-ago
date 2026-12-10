#!/usr/bin/env bash
#
# build-host-glibc.sh — 在本机（aarch64/glibc 容器）编译 fuse_guard，
# 用于「同内核、同 arch」的编译/静态自检（策略判定，不 mount；容器 CapEff=0 mount 必 EPERM）。
# 产物：build/fuse-guard
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CC="${CC:-gcc}"
OUT="${OUT:-$HERE/build/fuse-guard}"
CFLAGS="${CFLAGS:--O2 -Wall -Wextra -std=gnu11}"

mkdir -p "$(dirname "$OUT")"

echo "== host glibc build =="
echo "  cc:     $($CC --version | head -1)"
echo "  target: $(uname -m) glibc"
"$CC" $CFLAGS "$HERE/src/fuse_guard.c" -o "$OUT"
echo "  -> $OUT ($(stat -c%s "$OUT") bytes)"

echo "== 纯策略自检（不 mount） =="
"$OUT" --selftest --backing "$HERE" || { echo "  (自检未通过，见上)"; exit 1; }
echo "完成。"
