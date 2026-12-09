#!/usr/bin/env bash
#
# build-android-arm64.sh — 用 NDK r27c 把 dshago_preload.c 交叉编译成 bionic/arm64 的 .so
# （Android 上就是 LD_PRELOAD 目标库；真机放 /data/local/tmp 或 app lib 目录）。
#
# 与 native/seccomp-shim/build-android-arm64.sh 同一套工具链假设（同一份 sysroot/builtins），
# 差别：本库是纯 C、不依赖 node 头，也不再需要 N-API 导出，但**必须**导出
# open/open64/openat/openat64/creat/connect/execve 这些拦截点（默认可见性）。
#
# 产物: build/android-arm64/libdshago_preload.so
#
# 可选环境变量:
#   SYSROOT   NDK sysroot（默认 /tmp/android-sysroot）
#   NDK_ZIP   NDK zip（默认 /tmp/android-ndk-r27c-linux.zip，缺失则从 zip 抽 sysroot）
#   API       Android API 级别（默认 28）
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SYSROOT="${SYSROOT:-/tmp/android-sysroot}"
NDK_ZIP="${NDK_ZIP:-/tmp/android-ndk-r27c-linux.zip}"
API="${API:-28}"
TARGET="aarch64-linux-android${API}"
OUT="${OUT:-$HERE/build/android-arm64/libdshago_preload.so}"

AARCH64_LIB="$SYSROOT/usr/lib/aarch64-linux-android"
NDK_BUILTINS="$SYSROOT/../ndk-builtins/libclang_rt.builtins-aarch64-android.a"

say() { printf '\033[1;36m== %s\033[0m\n' "$*"; }

say "0. 工具链检查"
command -v clang >/dev/null || { echo "缺少 clang" >&2; exit 1; }
command -v ld.lld >/dev/null || { echo "缺少 ld.lld" >&2; exit 1; }
clang --version | head -1 | sed 's/^/  /'

say "1. bionic sysroot"
if [ ! -f "$AARCH64_LIB/$API/crtbegin_so.o" ]; then
  [ -f "$NDK_ZIP" ] || { echo "NDK zip 缺失: $NDK_ZIP" >&2; exit 1; }
  python3 - "$NDK_ZIP" "$SYSROOT" <<'PYEOF'
import zipfile, os, sys
z = zipfile.ZipFile(sys.argv[1]); dest = sys.argv[2]
prefix = 'android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/sysroot/'
builtins_src = ('android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/lib/clang/18/'
                'lib/linux/libclang_rt.builtins-aarch64-android.a')
n = 0
for name in z.namelist():
    if name.startswith(prefix) and not name.endswith('/'):
        out = os.path.join(dest, name[len(prefix):])
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with z.open(name) as s, open(out, 'wb') as d: d.write(s.read())
        n += 1
bd = os.path.join(dest, '..', 'ndk-builtins')
os.makedirs(bd, exist_ok=True)
with z.open(builtins_src) as s, open(os.path.join(bd, 'libclang_rt.builtins-aarch64-android.a'), 'wb') as d:
    d.write(s.read())
print(f'  extracted {n} sysroot files + compiler-rt builtins -> {dest}')
PYEOF
fi
[ -f "$NDK_BUILTINS" ] || { echo "compiler-rt builtins 缺失: $NDK_BUILTINS" >&2; exit 1; }
echo "  sysroot:  $SYSROOT"
echo "  builtins: $NDK_BUILTINS"

say "2. 编译（clang --target=$TARGET）"
mkdir -p "$(dirname "$OUT")"
clang \
  --target="$TARGET" \
  --sysroot="$SYSROOT" \
  -fuse-ld=lld \
  -shared -fPIC -pthread \
  -std=gnu11 -O2 \
  -Wall -Wextra -Wno-format-truncation \
  -fno-strict-aliasing \
  "$HERE/src/dshago_preload.c" \
  -nostdlib \
  "$AARCH64_LIB/$API/crtbegin_so.o" \
  -L"$AARCH64_LIB/$API" -L"$AARCH64_LIB" \
  -lc -lm -ldl \
  "$NDK_BUILTINS" \
  "$AARCH64_LIB/$API/crtend_so.o" \
  -o "$OUT"
chmod 755 "$OUT"
echo "  产物: $OUT ($(stat -c%s "$OUT") 字节, $(stat -c%a "$OUT"))"

say "3. 产物校验"
file "$OUT" | sed 's/^/  /'
echo "  --- readelf -h ---"
readelf -h "$OUT" | grep -E 'Class|Data|Machine|Type' | sed 's/^/  /'
echo "  --- 拦截点导出符号 ---"
for s in open open64 openat openat64 creat connect execve; do
  if readelf --dyn-syms -W "$OUT" | grep -qE "FUNC +GLOBAL +DEFAULT +[0-9]+ +$s\$"; then
    echo "  OK   $s"
  else
    echo "  !!   缺少导出符号: $s" >&2
    exit 1
  fi
done
echo "  --- PT_INTERP（应为空）---"
if readelf -l "$OUT" | grep -qi interp; then
  echo "  !! 存在 PT_INTERP，产物错误" >&2; exit 1
else
  echo "  (无 PT_INTERP —— 通过)"
fi
echo "  --- NEEDED（应为 bionic 命名，不能有 libc.so.6）---"
readelf -d "$OUT" | grep NEEDED | sed 's/^/  /' || true
if readelf -d "$OUT" | grep -qE 'libc\.so\.6|libstdc\+\+\.so\.6|libgcc_s'; then
  echo "  !! 出现 glibc 库名，产物错误" >&2; exit 1
fi
echo "  (无 glibc 库名 —— 通过)"
echo "完成。"
