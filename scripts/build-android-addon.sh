#!/usr/bin/env bash
#
# build-android-addon.sh
#
# 在 **glibc** 主机（本容器 Cortex/Ubuntu，aarch64）上交叉编译 bionic/arm64 的
# N-API 原生扩展 require_builtin.node，供 DSH 的 node-addon-require-builtin 在
# Android 原生（bionic node，Termux 26.14.0）下加载。
#
# 为什么不能直接用主机的 clang：
#   主机的 clang 默认目标是 glibc（--target=aarch64-unknown-linux-gnu），直接
#   -shared 出来的 .node 会带 PT_INTERP=/lib/ld-linux-aarch64.so.1 且 NEEDED 里是
#   libc.so.6/libstdc++.so.6，在 bionic node 里加载会因缺 ld-linux 失败。
#   必须显式 --target=aarch64-linux-android<API> --sysroot=<NDK sysroot> -fuse-ld=lld。
#
# 产物是动态链接的 .so（NEEDED: libc.so / libm.so / libdl.so），但 libc++ 采用
# **静态链接**（libc++_static.a + libc++abi.a + libunwind.a，符号用 --exclude-libs
# 隐藏）。这样避免运行时依赖 libc++_shared.so —— node-pty 的 android 绑定正是因
# Termux 侧 libc++_shared.so 版本不匹配而加载失败；DSH 自带的 bionic node 不保证
# 提供与 NDK r27c 相同 ABI 的 libc++_shared.so。
#
# 用法（本机已具备 clang/lld、node26 头文件、NDK r27c zip）：
#   bash scripts/build-android-addon.sh
#
# 可选环境变量：
#   NARB_SRC       NARB 源码仓库根目录（默认 /tmp/narb-src）
#   SYSROOT        已解包的 NDK sysroot（默认 /tmp/android-sysroot；缺失则从 zip 抽取）
#   NDK_ZIP        NDK zip 路径（默认 /tmp/android-ndk-r27c-linux.zip）
#   NODE_INC       node 公开头目录（默认 /opt/node26/include/node）
#   NAPI_INC       node-addon-api >= 8.9.0 头目录（默认 /tmp/naa-8.9.0/package）
#   DEST           NARB 安装包根目录（默认自动探测 <pwd>/vendor-current/node_modules/node-addon-require-builtin）
#   API            Android API 级别（默认 28）
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/.." && pwd)"

NARB_SRC="${NARB_SRC:-/tmp/narb-src}"
SYSROOT="${SYSROOT:-/tmp/android-sysroot}"
NDK_ZIP="${NDK_ZIP:-/tmp/android-ndk-r27c-linux.zip}"
NODE_INC="${NODE_INC:-/opt/node26/include/node}"
NAPI_INC="${NAPI_INC:-/tmp/naa-8.9.0/package}"
API="${API:-28}"
TARGET="aarch64-linux-android${API}"
OUT="${OUT:-/tmp/require_builtin.node}"
DEST="${DEST:-$REPO_ROOT/vendor-current/node_modules/node-addon-require-builtin}"

ADDON_SRC="$NARB_SRC/packages/native"
AARCH64_LIB="$SYSROOT/usr/lib/aarch64-linux-android"
NDK_BUILTINS="$SYSROOT/../ndk-builtins/libclang_rt.builtins-aarch64-android.a"

say() { printf '\033[1;36m== %s\033[0m\n' "$*"; }

say "0. 工具链检查"
command -v clang++ >/dev/null || { echo "缺少 clang++：sudo apt-get install -y clang lld" >&2; exit 1; }
command -v ld.lld >/dev/null || { echo "缺少 ld.lld：sudo apt-get install -y lld" >&2; exit 1; }
CLANG_VER="$(clang++ --version | head -1)"
echo "  $CLANG_VER"
[ -f "$NODE_INC/node.h" ] || { echo "node 头文件缺失：$NODE_INC" >&2; exit 1; }
echo "  node 头文件: $NODE_INC"
if [ ! -f "$NAPI_INC/napi.h" ]; then
  echo "  node-addon-api 头缺失：$NAPI_INC（需要 >= 8.9.0；vendor 里的 7.1.1 太旧，不支持 string_view/NAPI_DISABLE_CPP_EXCEPTIONS）" >&2
  exit 1
fi
echo "  node-addon-api: $(grep -m1 '"version"' "$NAPI_INC/package.json" 2>/dev/null || echo '?')  ($NAPI_INC)"

say "1. bionic sysroot（从 NDK zip 只抽 sysroot + compiler-rt builtins）"
if [ ! -f "$AARCH64_LIB/28/crtbegin_so.o" ]; then
  [ -f "$NDK_ZIP" ] || { echo "NDK zip 缺失：$NDK_ZIP（下载 https://dl.google.com/android/repository/android-ndk-r27c-linux.zip）" >&2; exit 1; }
  python3 - "$NDK_ZIP" "$SYSROOT" <<'PYEOF'
import zipfile, os, sys
z = zipfile.ZipFile(sys.argv[1]); dest = sys.argv[2]
prefix = 'android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/sysroot/'
builtins_src = 'android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/lib/clang/18/lib/linux/libclang_rt.builtins-aarch64-android.a'
n = 0
for name in z.namelist():
    if name.startswith(prefix) and not name.endswith('/'):
        rel = name[len(prefix):]
        out = os.path.join(dest, rel)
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
[ -f "$NDK_BUILTINS" ] || { echo "compiler-rt builtins 缺失：$NDK_BUILTINS" >&2; exit 1; }
echo "  sysroot: $SYSROOT"
echo "  builtins: $NDK_BUILTINS"

say "2. 编译（clang++ 交叉到 $TARGET）"
[ -d "$ADDON_SRC" ] || { echo "NARB 源码缺失：$ADDON_SRC" >&2; exit 1; }
SRCS="src/node_api_addon.cc src/debug_trace.cc src/native_types.cc src/runtime_symbol.cc src/require_builtin_probe.cc src/runtime_context/helper.cc src/runtime_context/platform.cc src/runtime_context/darwin_arm64.cc src/runtime_context/darwin_x64.cc src/runtime_context/linux_arm64.cc src/runtime_context/linux_x64.cc src/runtime_context/win32_arm64.cc src/runtime_context/win32_x64.cc src/runtime_context/win32_ia32.cc src/runtime_probe/helper.cc src/runtime_probe/platform.cc src/runtime_probe/getter_decoder.cc src/runtime_probe/posix.cc src/runtime_probe/win32_common.cc src/runtime_probe/darwin_arm64.cc src/runtime_probe/darwin_x64.cc src/runtime_probe/linux_arm64.cc src/runtime_probe/linux_x64.cc src/runtime_probe/win32_arm64.cc src/runtime_probe/win32_x64.cc src/runtime_probe/win32_ia32.cc src/runtime_context/embedder_data.cc src/runtime_context/runtime_profile.cc src/runtime_context/runtime_profile_napi.cc src/runtime_compat_napi.cc"

( cd "$ADDON_SRC" && clang++ \
    --target="$TARGET" \
    --sysroot="$SYSROOT" \
    -fuse-ld=lld \
    -shared -fPIC -pthread \
    -std=c++17 -O2 \
    -Wall -Wextra -Wno-unused-parameter -Wno-cast-function-type-mismatch \
    -fno-exceptions -fvisibility=hidden \
    -DNAPI_VERSION=9 -DNARB_BACKEND=1 -DNARB_PRODUCT=1 \
    -DNODE_ADDON_API_DISABLE_CPP_EXCEPTIONS -DNODE_GYP_MODULE_NAME=require_builtin \
    -I "$NODE_INC" -I "$NAPI_INC" \
    $SRCS \
    -nostdlib \
    "$AARCH64_LIB/$API/crtbegin_so.o" \
    -L"$AARCH64_LIB/$API" -L"$AARCH64_LIB" \
    -lc++_static -lc++abi -lunwind \
    -Wl,--exclude-libs=libc++_static.a \
    -Wl,--exclude-libs=libc++abi.a \
    -Wl,--exclude-libs=libunwind.a \
    -lc -lm -ldl \
    "$NDK_BUILTINS" \
    "$AARCH64_LIB/$API/crtend_so.o" \
    -o "$OUT" )
echo "  产物: $OUT ($(stat -c%s "$OUT") 字节)"

say "3. 产物校验"
echo "  --- readelf -h ---"
readelf -h "$OUT" | grep -E 'Class|Data|Machine|Type' | sed 's/^/  /'
echo "  --- PT_INTERP（应为空，无 glibc 解释器）---"
readelf -l "$OUT" | grep -i interp && { echo "  !! 存在 glibc 解释器，产物错误" >&2; exit 1; } || echo "  (无 PT_INTERP —— 通过)"
echo "  --- NEEDED（应为 bionic 命名）---"
readelf -d "$OUT" | grep NEEDED | sed 's/^/  /'
if readelf -d "$OUT" | grep -qE 'libc\.so\.6|libstdc\+\+\.so\.6|libgcc_s'; then
  echo "  !! 出现 glibc 库名，产物错误" >&2; exit 1
fi
echo "  (无 libc.so.6 / libstdc++.so.6 —— 通过)"
if readelf -d "$OUT" | grep -q 'libc++_shared'; then
  echo "  !! 出现动态 libc++_shared（应静态链接 libc++）" >&2; exit 1
fi
echo "  (无 libc++_shared —— 静态 libc++ 通过)"

say "4. 安放到 NARB local-build 路径"
if [ -n "$DEST" ] && [ -d "$DEST" ]; then
  NARB_OUT="$DEST/build/napi/napi-v9-android-arm64"
  mkdir -p "$NARB_OUT"
  cp -f "$OUT" "$NARB_OUT/require_builtin.node"
  echo "  -> $NARB_OUT/require_builtin.node"
fi
PREBUILT_OUT="$REPO_ROOT/server/prebuilt/android-arm64"
mkdir -p "$PREBUILT_OUT"
cp -f "$OUT" "$PREBUILT_OUT/require_builtin.node"
echo "  -> $PREBUILT_OUT/require_builtin.node"

say "5. 自检（可选：用 bionic node require）"
BN="${BN:-}"
if [ -n "$BN" ] && [ -x "$BN" ]; then
  # bionic node 的进程看的是 Android 真实文件系统视图，需给 Android 侧绝对路径
  ANDROID_OUT="${ANDROID_OUT:-$OUT}"
  env -u LD_LIBRARY_PATH -u LD_PRELOAD /system/bin/linker64 "$BN" \
    -e "const a=require('$ANDROID_OUT'); console.log('require OK, exports:', Object.keys(a).join(', '))"
else
  echo "  (跳过：未设 BN / 非 Android 容器)"
fi

echo "完成。"
