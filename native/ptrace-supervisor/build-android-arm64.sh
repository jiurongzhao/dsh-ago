#!/usr/bin/env bash
#
# build-android-arm64.sh — 用 NDK sysroot 把 ptrace_supervisor.c 交叉编译成
# bionic/arm64 的可执行文件（Android 设备上的 supervisor 本体）。
#
# 与 native/seccomp-shim/build-android-arm64.sh 同一套工具链（clang --target +
# bionic sysroot + compiler-rt builtins），差别只在于本产物是**可执行文件**：
#   - 动态 PIE 可执行文件：crtbegin_dynamic.o + crtend_android.o + bionic libc.so
#   - "-nostdlib" 是为了绕开 clang 驱动找 -lgcc（NDK 里叫 compiler-rt builtins）
# 纯 C、不依赖 node 头，所以不需要 NODE_INC。
#
# 产物: build/android-arm64/ptrace-supervisor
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
OUT="${OUT:-$HERE/build/android-arm64/ptrace-supervisor}"

AARCH64_LIB="$SYSROOT/usr/lib/aarch64-linux-android"
NDK_BUILTINS="$SYSROOT/../ndk-builtins/libclang_rt.builtins-aarch64-android.a"

say() { printf '\033[1;36m== %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m!! %s\033[0m\n' "$*" >&2; exit 1; }

say "0. 工具链检查"
command -v clang >/dev/null || die "缺少 clang"
command -v ld.lld >/dev/null || die "缺少 ld.lld"
clang --version | head -1 | sed 's/^/  /'

say "1. bionic sysroot"
if [ ! -f "$AARCH64_LIB/$API/crtbegin_dynamic.o" ]; then
  [ -f "$NDK_ZIP" ] || die "NDK zip 缺失: $NDK_ZIP"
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
[ -f "$AARCH64_LIB/$API/crtbegin_dynamic.o" ] || die "crtbegin_dynamic.o 缺失"
[ -f "$NDK_BUILTINS" ] || die "compiler-rt builtins 缺失: $NDK_BUILTINS"
echo "  sysroot:  $SYSROOT"
echo "  builtins: $NDK_BUILTINS"

say "2. 编译（clang --target=$TARGET，动态 PIE 可执行文件）"
mkdir -p "$(dirname "$OUT")"
clang \
  --target="$TARGET" \
  --sysroot="$SYSROOT" \
  -fuse-ld=lld \
  -std=gnu11 -O2 \
  -Wall -Wextra \
  -fPIE -pie \
  -nostdlib \
  "$AARCH64_LIB/$API/crtbegin_dynamic.o" \
  "$HERE/src/ptrace_supervisor.c" \
  -L"$AARCH64_LIB/$API" -L"$AARCH64_LIB" \
  -lc -lm \
  "$NDK_BUILTINS" \
  "$AARCH64_LIB/$API/crtend_android.o" \
  -o "$OUT"
chmod +x "$OUT"
echo "  产物: $OUT ($(stat -c%s "$OUT") 字节)"

say "3. 产物校验"
readelf -h "$OUT" | grep -E 'Class|Data|Machine|Type' | sed 's/^/  /'
echo "  --- PT_INTERP（应为 /system/bin/linker64）---"
readelf -l "$OUT" | grep -i interp | sed 's/^/  /' || echo "  (无 PT_INTERP)"
echo "  --- NEEDED（应为 bionic 命名 libc.so / libm.so，不能出现 libc.so.6）---"
readelf -d "$OUT" | grep NEEDED | sed 's/^/  /'
if readelf -d "$OUT" | grep -qE 'libc\.so\.6|libstdc\+\+\.so\.6'; then
  die "出现 glibc 库名，产物错误"
fi
if readelf -h "$OUT" | grep -q 'Machine:.*AArch64'; then :; else die "不是 AArch64 产物"; fi
echo "  (AArch64 + bionic 命名 —— 通过)"
echo "完成。"
