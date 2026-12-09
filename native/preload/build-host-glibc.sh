#!/usr/bin/env bash
#
# build-host-glibc.sh — 在本机容器（aarch64 glibc）编译 LD_PRELOAD 库，
# 用于「同架构、同内核」的本机验证。产物：build/libdshago_preload.so
#
# 可选环境变量:
#   CC       编译器（默认 gcc）
#   OUT      产物路径（默认 native/preload/build/libdshago_preload.so）
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CC="${CC:-gcc}"
OUT="${OUT:-$HERE/build/libdshago_preload.so}"

say() { printf '\033[1;36m== %s\033[0m\n' "$*"; }

say "0. 工具链检查"
command -v "$CC" >/dev/null || { echo "缺少 $CC" >&2; exit 1; }
"$CC" --version | head -1 | sed 's/^/  /'
echo "  target: $(uname -m) $(ldd --version 2>/dev/null | head -1 || echo glibc)"

say "1. 编译 $OUT"
mkdir -p "$(dirname "$OUT")"
"$CC" -O2 -Wall -Wextra -std=gnu11 -shared -fPIC -pthread \
  -fno-strict-aliasing -Wno-format-truncation -Wno-stringop-truncation \
  "$HERE/src/dshago_preload.c" \
  -o "$OUT" -ldl
echo "  产物: $OUT ($(stat -c%s "$OUT") 字节)"

say "2. 产物校验"
file "$OUT" | sed 's/^/  /'
echo "  --- 拦截点导出符号（default 可见性）---"
for s in open open64 openat openat64 creat connect execve; do
  if readelf --dyn-syms -W "$OUT" | grep -qE "FUNC +GLOBAL +DEFAULT +[0-9]+ +$s\$"; then
    echo "  OK   $s"
  else
    echo "  !!   缺少导出符号: $s" >&2
    exit 1
  fi
done
echo "  --- NEEDED ---"
readelf -d "$OUT" | grep NEEDED | sed 's/^/  /' || true
echo "  --- NEEDED 结束 ---"

say "3. 编译测试探针"
for src in probe_libc probe_raw probe_bench; do
  "$CC" -O2 -Wall -Wextra -std=gnu11 -Wno-format-truncation -Wno-stringop-truncation "$HERE/test/$src.c" -o "$HERE/build/$src"
  printf '  %-28s %s 字节\n' "build/$src" "$(stat -c%s "$HERE/build/$src")"
done
"$CC" -O2 -Wall -Wextra -std=gnu11 -Wno-format-truncation -Wno-stringop-truncation -static "$HERE/test/probe_raw.c" -o "$HERE/build/probe_raw.static"
echo "  build/probe_raw.static       $(stat -c%s "$HERE/build/probe_raw.static") 字节 ($(file -b "$HERE/build/probe_raw.static" | cut -d, -f1-2))"
echo "完成。"
