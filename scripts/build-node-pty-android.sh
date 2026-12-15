#!/usr/bin/env bash
# build-node-pty-android.sh —— 为 Android arm64 (bionic) 构建 node-pty 原生模块 pty.node。
#
# 产物布局：$OUTDIR/prebuilds/android-arm64/pty.node
# 放进 vendor 源树 vendor-current/node_modules/node-pty/ 下即可被现有
# pack-runtime.sh 打包（其 android 排除规则不删 android 路径下的 .node），
# node-pty 的 lib/prebuild-loader 会按 prebuilds/android-arm64/ 加载。
#
# 两种工具链模式（自动检测，也可显式指定）：
#   A. NDK driver 模式（CI）：NDK_HOME 指向 NDK 根，使用其内
#      aarch64-linux-android$API-clang++ 驱动，-static-libstdc++ 静态链接 libc++。
#   B. 主机交叉模式（本地 aarch64 Linux，如本机 Android 容器）：host clang++
#      --target=aarch64-linux-android$API --sysroot=$SYSROOT，显式拼接 crt 对象、
#      libc++_static/libc++abi/libunwind/compiler-rt builtins，全程静态 libc++。
#
# 关键设计：
#   * bionic 无 <pty.h> 与 openpty/forkpty/login_tty，用 scripts/node-pty-android/
#     下的 pty.h 声明 + android-pty-shim.cc 实现（-I 注入，不改上游源码）。
#   * bionic 有 asprintf（stdio.h），pty.cc 其余部分原样可编。
#   * 不加 -lutil（bionic 无 libutil）；NAPI 版本锁 8（vendor node v26 提供 NAPI 10，
#     向下兼容）。
#
# 环境变量（均有默认值）：
#   WORKDIR                 构建工作目录（默认 /tmp/node-pty-android）
#   OUTDIR                  产物输出目录（默认 $WORKDIR/out）
#   API                     目标 Android API（默认 24）
#   NODE_VERSION            node headers 版本（默认 26.14.0）
#   NODE_PTY_VERSION        node-pty 版本（默认 1.2.0-beta.15，与 vendor 锁定一致）
#   NODE_ADDON_API_VERSION  node-addon-api 版本（默认 7.1.1，满足 ^7.1.0）
#   NDK_HOME                模式 A 的 NDK 根目录
#   SYSROOT                 模式 B 的 NDK sysroot
#   LIBUNWIND_A / BUILTINS_A 模式 B 的 libunwind.a / builtins.a 路径
#   SHIM_DIR                shim 目录（默认取脚本所在 scripts/node-pty-android）

set -euo pipefail

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

WORKDIR="${WORKDIR:-/tmp/node-pty-android}"
OUTDIR="${OUTDIR:-$WORKDIR/out}"
API="${API:-24}"
NODE_VERSION="${NODE_VERSION:-26.14.0}"
NODE_PTY_VERSION="${NODE_PTY_VERSION:-1.2.0-beta.15}"
NODE_ADDON_API_VERSION="${NODE_ADDON_API_VERSION:-7.1.1}"
SHIM_DIR="${SHIM_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/node-pty-android" && pwd)}"
NDK_HOME="${NDK_HOME:-${ANDROID_NDK_HOME:-}}"
SYSROOT="${SYSROOT:-}"

mkdir -p "$WORKDIR" "$OUTDIR"
cd "$WORKDIR"
exec > >(tee "$WORKDIR/build.log") 2>&1

say "配置: API=$API node-headers=$NODE_VERSION node-pty=$NODE_PTY_VERSION node-addon-api=$NODE_ADDON_API_VERSION"
say "WORKDIR=$WORKDIR OUTDIR=$OUTDIR SHIM_DIR=$SHIM_DIR"

fetch() { # fetch <url> <dest> [fallback-url]
  local url="$1" dest="$2" fb="${3:-}"
  if [ ! -s "$dest" ]; then
    curl -fL --retry 3 --connect-timeout 15 "$url" -o "$dest" 2>/dev/null || {
      [ -n "$fb" ] && curl -fL --retry 3 --connect-timeout 15 "$fb" -o "$dest" || return 1
    }
  fi
  test -s "$dest"
}

# ---------- 1. 工具链检测 ----------
say "检测工具链"
MODE=""
CXX=""
if [ -n "$NDK_HOME" ]; then
  DRIVER="$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android${API}-clang++"
  [ -x "$DRIVER" ] && { MODE=ndk; CXX="$DRIVER"; }
fi
if [ -z "$MODE" ]; then
  command -v clang++ >/dev/null || die "需要 clang++ 或 NDK_HOME"
  [ -d "$SYSROOT" ] || die "主机交叉模式需要 SYSROOT（NDK sysroot 目录）"
  MODE=host; CXX=clang++
fi
say "模式: $MODE (CXX=$CXX)"
$CXX --version | head -1

# ---------- 2. 取源码 ----------
say "下载 node-pty@$NODE_PTY_VERSION / node-addon-api@$NODE_ADDON_API_VERSION / node headers"
fetch "https://registry.npmjs.org/node-pty/-/node-pty-${NODE_PTY_VERSION}.tgz" node-pty.tgz \
      "https://registry.npmmirror.com/node-pty/-/node-pty-${NODE_PTY_VERSION}.tgz" || die "node-pty tarball 下载失败"
fetch "https://registry.npmjs.org/node-addon-api/-/node-addon-api-${NODE_ADDON_API_VERSION}.tgz" naa.tgz \
      "https://registry.npmmirror.com/node-addon-api/-/node-addon-api-${NODE_ADDON_API_VERSION}.tgz" || die "node-addon-api tarball 下载失败"
fetch "https://nodejs.org/download/release/v${NODE_VERSION}/node-v${NODE_VERSION}-headers.tar.gz" node-headers.tgz \
      "https://registry.npmmirror.com/-/binary/node/v${NODE_VERSION}/node-v${NODE_VERSION}-headers.tar.gz" || die "node headers 下载失败"

say "解包"
rm -rf node-pty naa node-headers
mkdir -p node-pty naa node-headers
tar xzf node-pty.tgz -C node-pty --strip-components=1
tar xzf naa.tgz -C naa --strip-components=1
tar xzf node-headers.tgz -C node-headers --strip-components=1
test -f node-pty/src/unix/pty.cc || die "node-pty 解包异常"
test -f node-headers/include/node/node_api.h || die "node headers 解包异常"

# 可选源码补丁（当前 bionic 有 asprintf，无需补丁；保留扩展点）
if [ -d "$SHIM_DIR/patches" ] && ls "$SHIM_DIR/patches"/*.patch >/dev/null 2>&1; then
  for p in "$SHIM_DIR/patches"/*.patch; do
    say "应用补丁 $p"
    patch -d node-pty -p1 < "$p"
  done
fi

# ---------- 3. 编译 ----------
SRCS=(node-pty/src/unix/pty.cc "$SHIM_DIR/android-pty-shim.cc")
DEFS=(-DNODE_GYP_MODULE_NAME=pty -DNAPI_VERSION=8 -DNAPI_CPP_EXCEPTIONS -DBUILDING_NODE_EXTENSION)
INCS=(-Inode-headers/include/node -Inaa -I"$SHIM_DIR")
CFLAGS=(-std=c++17 -O2 -fstack-protector-strong -Wall -fPIC -fexceptions -fvisibility=hidden -pthread)
OUT="$OUTDIR/prebuilds/android-arm64/pty.node"
mkdir -p "$(dirname "$OUT")"

if [ "$MODE" = ndk ]; then
  say "NDK driver 编译（-static-libstdc++）"
  "$CXX" -shared "${CFLAGS[@]}" "${DEFS[@]}" "${INCS[@]}" "${SRCS[@]}" \
    -o "$OUT" -static-libstdc++ -Wl,--exclude-libs,ALL -Wl,--allow-shlib-undefined -Wl,-soname,pty.node
else
  say "主机交叉编译（显式 crt + 静态 libc++）"
  LIBDIR="$SYSROOT/usr/lib/aarch64-linux-android"
  APILIB="$LIBDIR/$API"
  [ -f "$APILIB/crtbegin_so.o" ] || die "缺 $APILIB/crtbegin_so.o"
  LIBUNWIND_A="${LIBUNWIND_A:-}"
  BUILTINS_A="${BUILTINS_A:-}"
  # 默认从典型 NDK 解包位置推断
  if [ -z "$LIBUNWIND_A" ]; then
    for c in "$SYSROOT"/../lib/clang/*/lib/linux/aarch64/libunwind.a; do [ -f "$c" ] && LIBUNWIND_A="$c" && break; done
  fi
  if [ -z "$BUILTINS_A" ]; then
    for c in "$SYSROOT"/../lib/clang/*/lib/linux/libclang_rt.builtins-aarch64-android.a; do [ -f "$c" ] && BUILTINS_A="$c" && break; done
  fi
  [ -n "$LIBUNWIND_A" ] || die "找不到 libunwind.a（设 LIBUNWIND_A）"
  [ -n "$BUILTINS_A" ] || die "找不到 compiler-rt builtins（设 BUILTINS_A）"
  say "libunwind=$LIBUNWIND_A builtins=$BUILTINS_A"

  "$CXX" --target="aarch64-linux-android${API}" --sysroot="$SYSROOT" -fuse-ld=lld \
    -shared -nostdlib -stdlib=libc++ \
    "${CFLAGS[@]}" "${DEFS[@]}" "${INCS[@]}" "${SRCS[@]}" \
    -o "$OUT" \
    "$APILIB/crtbegin_so.o" \
    -L"$APILIB" -L"$LIBDIR" \
    -lc++_static -lc++abi "$LIBUNWIND_A" -lc -lm -ldl \
    "$BUILTINS_A" \
    "$APILIB/crtend_so.o" \
    -Wl,--exclude-libs=libc++_static.a -Wl,--exclude-libs=libc++abi.a -Wl,--exclude-libs=libunwind.a \
    -Wl,--allow-shlib-undefined -Wl,-soname,pty.node
fi

# ---------- 4. 自检 ----------
chmod 644 "$OUT"
say "自检 $OUT"
file "$OUT" || true
READELF="${READELF:-readelf}"
$READELF -h "$OUT" | grep -q 'AArch64' || die "非 AArch64"
$READELF -l "$OUT" | grep -q 'INTERP' && die "不应有 PT_INTERP"
$READELF -d "$OUT" | tee "$OUTDIR/readelf.txt" | grep NEEDED || true
for bad in 'libc++_shared' 'libc.so.6' 'libstdc++' 'libgcc_s'; do
  $READELF -d "$OUT" | grep -q "$bad" && die "出现禁运依赖 $bad"
done
$READELF --dyn-syms "$OUT" | grep -E 'UND.*_Unwind_Resume' && die "存在未定义 _Unwind_Resume"
say "自检通过 ✔"
say "产物: $OUT （清单: $OUTDIR/readelf.txt, 日志: $WORKDIR/build.log）"
