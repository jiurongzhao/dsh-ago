#!/usr/bin/env bash
#
# build-host-glibc.sh — 在本机容器（aarch64 glibc）编译 seccomp_shim.node，
# 用于「同架构、同内核」的本机验证。产物：build/seccomp_shim.node
#
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_INC="${NODE_INC:-/opt/node26/include/node}"
CC="${CC:-gcc}"
OUT="${OUT:-$HERE/build/seccomp_shim.node}"

[ -f "$NODE_INC/js_native_api.h" ] || { echo "缺少 node 头文件: $NODE_INC" >&2; exit 1; }
mkdir -p "$(dirname "$OUT")"

echo "== host glibc build =="
echo "  cc:        $($CC --version | head -1)"
echo "  node inc:  $NODE_INC"
echo "  target:    $(uname -m) glibc"

"$CC" -O2 -Wall -Wextra -std=gnu11 -shared -fPIC \
  -DBUILDING_NODE_EXTENSION \
  -I "$NODE_INC" \
  "$HERE/src/seccomp_shim.c" \
  -o "$OUT"

echo "  -> $OUT ($(stat -c%s "$OUT") bytes)"
echo "  --- NEEDED ---"
readelf -d "$OUT" | grep NEEDED | sed 's/^/  /' || true
file "$OUT" | sed 's/^/  /'
