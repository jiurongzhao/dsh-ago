#!/data/data/com.termux/files/usr/bin/bash
# 在 Termux（Android/aarch64/bionic）里编译 N-API 原生扩展，供 DSH 的
# node-addon-require-builtin 在 android-arm64 上加载。
#
# 背景：DSH 启动时必 require 原生扩展，官方只发布 linux-arm64-gnu / musl /
# darwin / win32，没有 android。NARB 的解析顺序（node-addon-native-custom-loader）：
#   1) optional-package: node-addon-require-builtin-android-arm64
#   2) local-build: <pkg>/build/napi/napi-v9-android-arm64/require_builtin.node
#   3) local-build: <pkg>/build/nodeabi/node-v<abi>-android-arm64/require_builtin.node
# 因此只要把编出来的产物放到 (2) 或 (3) 的路径，无需改官方代码即可被加载。
#
# 用法：
#   bash scripts/build-android-addon.sh <addon-source-dir> [node-version]
# 例：
#   bash scripts/build-android-addon.sh ~/dsh-src/packages/native/require-builtin 26.14.0
set -euo pipefail

SRC="${1:-}"
NODE_VER="${2:-$(node -p 'process.version.slice(1)' 2>/dev/null || echo 26.14.0)}"
PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"

if [ -z "$SRC" ] || [ ! -d "$SRC" ]; then
  echo "用法: $0 <addon-source-dir> [node-version]" >&2
  exit 2
fi

echo "== 0. 环境检查 =="
echo "  node    : $(command -v node || echo 缺失) $(node -v 2>/dev/null)"
echo "  arch    : $(uname -m)   platform: $(node -p 'process.platform' 2>/dev/null)"
echo "  clang   : $(command -v clang || echo 缺失)"
echo "  python3 : $(command -v python3 || echo 缺失)"
for t in node npm clang make python3; do
  command -v "$t" >/dev/null || { echo "缺少 $t：pkg install $t" >&2; exit 1; }
done

# Termux 的 clang 默认就针对 bionic（aarch64-linux-android），无需 NDK。
# 若在非 Termux 环境，需要显式指定 NDK 工具链：
CC_BIN="${CC:-clang}"; CXX_BIN="${CXX:-clang++}"

echo "== 1. 准备 node headers（node-gyp 需要对应版本头文件）=="
mkdir -p "$HOME/.cache/node-gyp"
HDR="$HOME/.cache/node-gyp/node-v$NODE_VER"
if [ ! -f "$HDR/include/node/node_api.h" ]; then
  echo "  未找到 node v$NODE_VER 头文件，尝试下载…"
  mkdir -p "$HOME/.cache/node-gyp"
  URL="https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/v$NODE_VER/node-v$NODE_VER.tar.gz"
  curl -fL --retry 3 "$URL" | tar xz -C /tmp
  mv "/tmp/node-v$NODE_VER" "$HDR" 2>/dev/null || true
fi
[ -f "$HDR/include/node/node_api.h" ] && echo "  headers OK: $HDR" || { echo "  headers 缺失" >&2; exit 1; }

echo "== 2. 编译（node-gyp rebuild，目标 android/arm64）=="
cd "$SRC"
export CC="$CC_BIN" CXX="$CXX_BIN"
export CFLAGS="-O2 -fPIC -D__ANDROID__=1 ${CFLAGS:-}"
export CXXFLAGS="-O2 -fPIC -std=c++17 -D__ANDROID__=1 -D__linux__=1 ${CXXFLAGS:-}"
# NAPI 后端：napi-v9 对应 Node 20+（node-api 版本由 node 自身决定）
npx --yes node-gyp rebuild \
  --nodedir="$HDR" \
  --arch=arm64 \
  --target="$NODE_VER" \
  --release

echo "== 3. 安放到 NARB 的 local-build 路径 =="
BUILT="$(find build -name '*.node' -type f | head -1)"
[ -n "$BUILT" ] || { echo "编译产物未找到（build/*.node）" >&2; exit 1; }
echo "  产物: $BUILT  ($(stat -c%s "$BUILT") 字节)"

# 若目标 addon 包已在 vendor 里，直接放到位
TARGET_PKG="${NARB_TARGET_PKG:-}"
if [ -n "$TARGET_PKG" ] && [ -d "$TARGET_PKG" ]; then
  mkdir -p "$TARGET_PKG/build/napi/napi-v9-android-arm64"
  cp -f "$BUILT" "$TARGET_PKG/build/napi/napi-v9-android-arm64/require_builtin.node"
  echo "  已放入: $TARGET_PKG/build/napi/napi-v9-android-arm64/require_builtin.node"
fi

echo "== 4. 自检：能否被 node 加载 =="
node -e "
const p = process.argv[1];
const addon = require(p);
const keys = Object.keys(addon);
console.log('加载成功，导出:', keys.join(', ') || '(无)');
" "$BUILT"

echo "== 完成 =="
echo "提示：若 DSH 仍报 local-build MODULE_NOT_FOUND，用 NARB_TARGET_PKG 指向"
echo "     vendor-current/node_modules/node-addon-require-builtin 再跑一次。"
