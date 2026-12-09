#!/usr/bin/env bash
#
# build-android-arm64.sh — 复用 scripts/build-android-addon.sh 的 NDK 交叉编译链
# （clang --target=aarch64-linux-android28 + bionic sysroot + compiler-rt builtins），
# 把 seccomp_shim.c 编成 bionic/arm64 的 .node。
#
# 与那个脚本的差别：本 addon 是纯 C（不依赖 libc++），因此只链 -lc -lm -ldl，
# 不链 libc++_shared.so。
#
# 产物: build/android-arm64/seccomp_shim.node
#
# 可选环境变量（与 scripts/build-android-addon.sh 同名）:
#   SYSROOT   NDK sysroot（默认 /tmp/android-sysroot）
#   NDK_ZIP   NDK zip（默认 /tmp/android-ndk-r27c-linux.zip，缺失则从 zip 抽 sysroot）
#   NODE_INC  node 公开头目录（默认 /opt/node26/include/node）
#   API       Android API 级别（默认 28）
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"

SYSROOT="${SYSROOT:-/tmp/android-sysroot}"
NDK_ZIP="${NDK_ZIP:-/tmp/android-ndk-r27c-linux.zip}"
NODE_INC="${NODE_INC:-/opt/node26/include/node}"
API="${API:-28}"
TARGET="aarch64-linux-android${API}"
OUT="${OUT:-$HERE/build/android-arm64/seccomp_shim.node}"

AARCH64_LIB="$SYSROOT/usr/lib/aarch64-linux-android"
NDK_BUILTINS="$SYSROOT/../ndk-builtins/libclang_rt.builtins-aarch64-android.a"

say() { printf '\033[1;36m== %s\033[0m\n' "$*"; }

say "0. 工具链检查"
command -v clang >/dev/null || { echo "缺少 clang" >&2; exit 1; }
command -v ld.lld >/dev/null || { echo "缺少 ld.lld" >&2; exit 1; }
clang --version | head -1 | sed 's/^/  /'
[ -f "$NODE_INC/js_native_api.h" ] || { echo "node 头文件缺失: $NODE_INC" >&2; exit 1; }
echo "  node 头文件: $NODE_INC"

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
  -Wall -Wextra \
  -fno-exceptions -fvisibility=hidden \
  -DBUILDING_NODE_EXTENSION \
  -I "$NODE_INC" \
  "$HERE/src/seccomp_shim.c" \
  -nostdlib \
  "$AARCH64_LIB/$API/crtbegin_so.o" \
  -L"$AARCH64_LIB/$API" -L"$AARCH64_LIB" \
  -lc -lm -ldl \
  "$NDK_BUILTINS" \
  "$AARCH64_LIB/$API/crtend_so.o" \
  -o "$OUT"
echo "  产物: $OUT ($(stat -c%s "$OUT") 字节)"

say "3. 产物校验"
echo "  --- readelf -h ---"
readelf -h "$OUT" | grep -E 'Class|Data|Machine|Type' | sed 's/^/  /'
echo "  --- 导出符号（N-API 注册函数必须是 default 可见性）---"
readelf --dyn-syms -W "$OUT" | grep -E 'napi_register_module_v1|node_api_module_get_api_version_v1' | sed 's/^/  /' || {
  echo "  !! 没有导出 napi_register_module_v1" >&2; exit 1; }
echo "  --- PT_INTERP（应为空，无 glibc 解释器）---"
if readelf -l "$OUT" | grep -i interp; then
  echo "  !! 存在 glibc 解释器，产物错误" >&2; exit 1
else
  echo "  (无 PT_INTERP —— 通过)"
fi
echo "  --- NEEDED（应为 bionic 命名）---"
readelf -d "$OUT" | grep NEEDED | sed 's/^/  /'
if readelf -d "$OUT" | grep -qE 'libc\.so\.6|libstdc\+\+\.so\.6|libgcc_s'; then
  echo "  !! 出现 glibc 库名，产物错误" >&2; exit 1
fi
echo "  (无 libc.so.6 / libstdc++.so.6 —— 通过)"
echo "  --- 未定义符号（应只依赖 bionic libc 导出的东西）---"
readelf --dyn-syms -W "$OUT" | awk '$7=="UND" {print "  "$8}' | sort -u | head -30
echo "完成。"
