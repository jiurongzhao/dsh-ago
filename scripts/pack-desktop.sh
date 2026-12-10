#!/usr/bin/env bash
#
# pack-desktop.sh — 把「完整 runtime」打成可独立运行的桌面三平台发行包（无 Android APK）
#
# 目标平台/架构：
#   linux-x64 / linux-arm64 / darwin-x64 / darwin-arm64 / win-x64
#
# 与 scripts/pack-runtime.sh（APK 内置 runtime，bionic node）的区别：
#   - 本脚本用 nodejs.org 的**官方 glibc/mac/win 发行包**（非 Android bionic node），
#     下载后按官方 SHASUMS256.txt 校验 sha256；
#   - 包内不包含 Android 专属产物（native/seccomp-shim android addon、ptrace-supervisor、
#     fuse-guard、bionic node、container 兜底脚本）；桌面的深控（seccomp/cgroup/ptrace/FUSE）
#     由 start.js 按 platform guard 静默降级；
#   - 平台 native addon 只处理 @deepseek-ai/node-addon-system 一族：
#       linux-arm64   → 已随 vendor-current 装好（glibc/musl system.node + landlock-run）
#       linux-x64     → 从 npm 拉 @deepseek-ai/node-addon-system-linux-x64@0.1.2
#       darwin-x64    → 从 npm 拉 @deepseek-ai/node-addon-system-darwin-x64@0.1.2
#       darwin-arm64  → 从 npm 拉 @deepseek-ai/node-addon-system-darwin-arm64@0.1.2
#       win-x64       → 官方未发布 win32 平台包（optionalDependencies 里没有），跳过并记录
#
# 包内容（每平台 tar.gz，tar 保留路径/权限/软链/点文件）：
#   node/                    ← 官方 node 发行包解包（linux/darwin: bin/node + lib/；win: node.exe + …）
#   server/start.js          ← 反代 + dsh 子进程管理器（唯一的启动入口）
#   server/package.json      ← 元数据
#   server/node_modules/     ← start.js 的纯 JS 依赖闭包（http-proxy/eventemitter3/follow-redirects/
#                              requires-port/ws）。node-pty 是 host 编译的原生模块且 start.js 不
#                              require 它，故不打进桌面包（vendor 内 dsh 终端的 node-pty 自带各平台
#                              prebuilds，不受影响）
#   vendor-current/          ← node_modules + deepseek-ai 审计树 + package*.json + tree.json
#                              （+ 平台 node-addon-system-<os>-<arch> 注入到 node_modules/@deepseek-ai/
#                              与 deepseek-ai/ 两处，与既有 linux-arm64 布局保持一致）
#   plugin/<name>/           ← plugin/ 下所有含 cordis.patch.yml 的插件（dshago-updates、
#                              dshago-reasoning-modes）
#   node_modules/@dshago/<name>/ ← 同批插件的包名副本（patch 里的包名靠祖先 node_modules 解析）
#   control/                 ← 控制膜 hook.mjs + policy.json + policy-matrix.json + file-policy.json +
#                              net-policy.json + atoms.json + pm-shim.mjs + seccomp-shim.mjs +
#                              flock-shim.mjs + flock-loader.mjs + flock-hooks.mjs + feedback-bus.mjs +
#                              closed-loop.mjs + operator-runtime.mjs + aios-kernel.mjs + hooks/*.json +
#                              operators/** + sandbox-exec.sh + README.md（剔除运行时可写状态与测试）
#   start.sh / start.cmd     ← 启动脚本（设 DSH_ROOT/DSH_HOME、端口参数、打开浏览器）
#   README                   ← 桌面包使用说明
#
# 产物：
#   dist/desktop/<ver>/dsh-ago-<os>-<arch>.tar.gz   +   dist/desktop/<ver>/SHA256SUMS.txt
#
# 用法：
#   scripts/pack-desktop.sh                                  # 构建全部 5 个平台
#   scripts/pack-desktop.sh --only linux-arm64               # 只构建本机平台（先本地验证）
#   scripts/pack-desktop.sh --only linux-x64,darwin-arm64    # 逗号分隔多平台
#   scripts/pack-desktop.sh --node-version v24.24.0          # 指定 node 版本（默认 v26.15.0 LTS）
#   scripts/pack-desktop.sh --runtime-bundle <runtime.tar.zst>  # vendor 不在仓库时，从 runtime 资产抽 vendor/plugin/control
#   scripts/pack-desktop.sh --no-verify                      # 只打包，不跑本地解包启动验证
#   scripts/pack-desktop.sh --keep-stage                     # 保留 staging 目录（调试用）
#
# 环境变量：
#   REPO          仓库根（默认脚本上一级）
#   VERSION       包版本（默认取 vendor-current 软链名去掉 vendor- 前缀，如 0.2.3-alpha.4）
#   OUT_DIR       产物目录（默认 $REPO/dist/desktop/$VERSION）
#   CACHE_DIR     下载缓存目录（默认 $OUT_DIR/.cache）
#   NODE_VERSION  node 版本（默认 v26.15.0）
#
# 注意：
#   - 不改 vendor/app，不 commit，不装真机，不碰 3080/8080。
#   - 交叉平台包（x64/darwin/win）在本机（linux-arm64）只能「产出」，不能「运行验证」：
#     其 vendor 内其它原生可选依赖（@img/sharp、@koromix/koffi、sherpa-onnx、
#     node-addon-require-builtin 等）仍是本机 linux-arm64 构建，真正的 x64/darwin/win
#     原生闭包需要在对应平台重跑本脚本（或对应平台 npm install）。脚本对非本机平台会
#     打印警告并在报告中记录；只有与构建机同构的平台是「原生闭包完整」的。
set -euo pipefail

# ---------------------------------------------------------------- 跨平台工具助手（macOS BSD / Windows Git Bash 兼容）
# python：Windows runner 通常只有 `python`，macOS/Linux 有 `python3`。
PY="python3"
command -v "$PY" >/dev/null 2>&1 || { command -v python >/dev/null 2>&1 && PY="python"; }

# 真实路径解析：GNU readlink -f；macOS readlink 无 -f → 用 python os.path.realpath。
resolve_link() {
  if readlink -f "$1" >/dev/null 2>&1; then
    readlink -f "$1"
  else
    "$PY" -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$1"
  fi
}

# sha256：Linux/Windows(Git Bash) 有 sha256sum，macOS 用 shasum -a 256。
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# sha1：同上一族。
sha1_file() {
  if command -v sha1sum >/dev/null 2>&1; then
    sha1sum "$1" | awk '{print $1}'
  else
    shasum -a 1 "$1" | awk '{print $1}'
  fi
}

# 文件字节数：Linux/Windows 用 stat -c，macOS 用 stat -f。
file_size() {
  if stat -c %s "$1" >/dev/null 2>&1; then
    stat -c %s "$1"
  else
    stat -f %z "$1"
  fi
}

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
VENDOR_LINK="$REPO/vendor-current"
VENDOR_SRC="$(resolve_link "$VENDOR_LINK")"
PLUGIN_ROOT="$REPO/plugin"
CONTROL_SRC="$REPO/control"
NODE_VERSION="${NODE_VERSION:-v26.15.0}"
NPM_REGISTRY="https://registry.npmjs.org"
ADDON_VERSION="0.1.2"
ADDON_SCOPE="@deepseek-ai"

ONLY=""
NO_VERIFY=0
KEEP_STAGE=0
STAGE=""
RUNTIME_BUNDLE=""
RUNTIME_ROOT=""
declare -a STAGES=()

# 平台表：<os-arch>|<node 内二进制相对路径>|<npm 平台 addon 后缀（空=无）>
#   node 命名：linux-x64 / linux-arm64 / darwin-x64 / darwin-arm64 用 .tar.xz；win-x64 用 .zip
PLATFORMS=(
  "linux-x64|bin/node|linux-x64"
  "linux-arm64|bin/node|linux-arm64"
  "darwin-x64|bin/node|darwin-x64"
  "darwin-arm64|bin/node|darwin-arm64"
  "win-x64|node.exe|"
)

info()  { echo "$*"; }
warn()  { echo "警告：$*" >&2; }
die()   { echo "错误：$*" >&2; exit 1; }

human() {
  awk -v n="$1" 'BEGIN{
    if (n >= 1073741824) printf "%.2f GB", n/1073741824;
    else if (n >= 1048576) printf "%.2f MB", n/1048576;
    else if (n >= 1024) printf "%.2f KB", n/1024;
    else printf "%d B", n;
  }'
}

usage() { sed -n '2,53p' "$0" | sed 's/^# \{0,1\}//'; }

cleanup() {
  if [ "$KEEP_STAGE" != 1 ]; then
    for s in ${STAGES[@]+"${STAGES[@]}"}; do rm -rf "$s" 2>/dev/null || true; done
  fi
}
trap cleanup EXIT

# 拆分平台行 <os-arch>|<nodebin>|<addon>
spec_os_arch()  { echo "${1%%|*}"; }
spec_nodebin()  { local r="${1#*|}"; echo "${r%%|*}"; }
spec_addon()    { local r="${1#*|}"; r="${r#*|}"; echo "$r"; }
os_of()         { echo "${1%%-*}"; }
arch_of()       { echo "${1##*-}"; }

# 本机平台（用于「同构则原生闭包完整」判定）
HOST_OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
HOST_ARCH="$(uname -m)"
case "$HOST_ARCH" in
  x86_64|amd64) HOST_ARCH=x64 ;;
  aarch64|arm64) HOST_ARCH=arm64 ;;
esac
HOST_PLATFORM="$HOST_OS-$HOST_ARCH"

while [ $# -gt 0 ]; do
  case "$1" in
    --only) ONLY="$2"; shift ;;
    --node-version) NODE_VERSION="$2"; shift ;;
    --runtime-bundle) RUNTIME_BUNDLE="$2"; shift ;;
    --no-verify) NO_VERIFY=1 ;;
    --keep-stage) KEEP_STAGE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
  shift
done

# ---------------------------------------------------------------- runtime bundle（vendor 不在仓库时的替代源）
# 从 runtime.tar.zst 解包取 vendor-current/plugin/control，覆盖仓库本地的 vendor/plugin/control 源。
# 桌面包仍从 nodejs.org 拉官方 node 发行包、从 $REPO/server 拉 start.js 依赖闭包，不依赖 bundle 里的 node/server。
extract_runtime_bundle() {
  local bundle="$1" dest="$2"
  echo "==> 解包 runtime bundle：$(basename "$bundle")"
  mkdir -p "$dest"
  case "$bundle" in
    *.tar.zst|*.zst)
      if command -v zstd >/dev/null 2>&1; then
        zstd -dc "$bundle" | tar -xf - -C "$dest"
      elif tar --help 2>&1 | grep -q -- '--zstd'; then
        tar --zstd -xf "$bundle" -C "$dest"
      else
        die "解包 .tar.zst 需要 zstd（或支持 --zstd 的 GNU tar）"
      fi
      ;;
    *.tar.gz|*.tgz|*.gz)
      tar -xzf "$bundle" -C "$dest"
      ;;
    *.tar)
      tar -xf "$bundle" -C "$dest"
      ;;
    *)
      die "runtime bundle 需为 .tar.zst/.tar.gz/.tar：$bundle"
      ;;
  esac
  [ -d "$dest/vendor-current" ] || die "runtime bundle 缺 vendor-current/（$bundle）"
  [ -d "$dest/plugin" ] || die "runtime bundle 缺 plugin/（$bundle）"
  [ -d "$dest/control" ] || die "runtime bundle 缺 control/（$bundle）"
}

if [ -n "$RUNTIME_BUNDLE" ]; then
  [ -f "$RUNTIME_BUNDLE" ] || die "runtime bundle 不存在：$RUNTIME_BUNDLE"
  RUNTIME_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/dsh-runtime-bundle.XXXXXX")"
  STAGES+=("$RUNTIME_ROOT")
  extract_runtime_bundle "$RUNTIME_BUNDLE" "$RUNTIME_ROOT"
  VENDOR_SRC="$RUNTIME_ROOT/vendor-current"
  PLUGIN_ROOT="$RUNTIME_ROOT/plugin"
  CONTROL_SRC="$RUNTIME_ROOT/control"
  info "runtime bundle 源：vendor-current/plugin/control 取自 $(basename "$RUNTIME_BUNDLE")"
fi

# 版本/产物目录/缓存目录/node 下载基址依赖上面的源选择，延迟到这里计算。
VERSION="${VERSION:-$(basename "$VENDOR_SRC" | sed 's/^vendor-//')}"
[ "$VERSION" = "current" ] && VERSION=""
[ -n "$VERSION" ] || die "无法确定版本：请用 VERSION 环境变量显式指定（--runtime-bundle 时 bundle 内 vendor-current 无版本名）"
OUT_DIR="${OUT_DIR:-$REPO/dist/desktop/$VERSION}"
CACHE_DIR="${CACHE_DIR:-$OUT_DIR/.cache}"
NODE_DIST_BASE="https://nodejs.org/dist/$NODE_VERSION"

# ---------------------------------------------------------------- 工具与源校验
( command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 ) || die "缺 sha256sum/shasum（用于校验）"
command -v tar >/dev/null 2>&1 || die "缺 tar"
command -v "$PY" >/dev/null 2>&1 || die "缺 python3/python（下载 + 解析 npm 元数据 + 解 zip）"
[ -f "$REPO/server/start.js" ] || die "缺 $REPO/server/start.js"
[ -d "$VENDOR_SRC" ] || die "缺 vendor-current（$VENDOR_SRC）"
[ -d "$PLUGIN_ROOT" ] || die "缺 plugin（$PLUGIN_ROOT）"
[ -d "$CONTROL_SRC" ] || die "缺 control（$CONTROL_SRC）"
[ -f "$VENDOR_SRC/node_modules/@deepseek-ai/dsh/lib/bin.js" ] || die "缺 vendor dsh 入口（lib/bin.js）"

mkdir -p "$OUT_DIR" "$CACHE_DIR/node" "$CACHE_DIR/addons"

# 下载辅助：用 python3 urllib 写绝对路径（避免某些容器里 Android curl 对绝对路径 -o 落错根）。
# 已存在则跳过（幂等）。
dl() { # dl <url> <abs_dest>
  local url="$1" dest="$2"
  [ -f "$dest" ] && return
  "$PY" - "$url" "$dest" <<'PY'
import sys, os, shutil, urllib.request
url, dest = sys.argv[1], sys.argv[2]
os.makedirs(os.path.dirname(dest) or '.', exist_ok=True)
tmp = dest + '.part'
req = urllib.request.Request(url, headers={'User-Agent': 'dsh-ago-pack-desktop'})
with urllib.request.urlopen(req, timeout=600) as r, open(tmp, 'wb') as f:
    shutil.copyfileobj(r, f)
os.replace(tmp, dest)
PY
}

# ---------------------------------------------------------------- 下载：node 官方发行包（校验 sha256）
SUMS_CACHE="$CACHE_DIR/node/SHASUMS256.txt"
dl "$NODE_DIST_BASE/SHASUMS256.txt" "$SUMS_CACHE"

fetch_node() {
  local file="$1" cache="$CACHE_DIR/node/$file"
  if [ -f "$cache" ]; then info "  (缓存命中) $file"; return; fi
  info "  下载 $file"
  dl "$NODE_DIST_BASE/$file" "$cache"
  local expect actual
  expect="$(awk -v f="$file" '$2==f {print $1}' "$SUMS_CACHE")"
  [ -n "$expect" ] || die "SHASUMS256.txt 中找不到 $file"
  actual="$(sha256_file "$cache")"
  [ "$actual" = "$expect" ] || die "$file sha256 不匹配：期望 $expect 实际 $actual"
  info "  sha256 OK（$expect）"
}

# ---------------------------------------------------------------- 下载：平台 native addon（npm）
fetch_addon() {
  local suffix="$1" destdir="$2"
  local pkg="node-addon-system-$suffix"
  local json="$CACHE_DIR/addons/$pkg.json"
  local tgz="$CACHE_DIR/addons/$pkg-$ADDON_VERSION.tgz"
  dl "$NPM_REGISTRY/@deepseek-ai%2F$pkg/$ADDON_VERSION" "$json"
  local tarball integrity shasum
  tarball="$("$PY" -c "import json,sys;print(json.load(open('$json'))['dist']['tarball'])" 2>/dev/null || true)"
  integrity="$("$PY" -c "import json,sys;print(json.load(open('$json'))['dist'].get('integrity',''))" 2>/dev/null || true)"
  shasum="$("$PY" -c "import json,sys;print(json.load(open('$json'))['dist'].get('shasum',''))" 2>/dev/null || true)"
  [ -n "$tarball" ] || die "npm 元数据解析失败：@deepseek-ai/$pkg（$json）"
  if [ ! -f "$tgz" ]; then
    info "  下载 @deepseek-ai/$pkg"
    dl "$tarball" "$tgz"
    if [ -n "$integrity" ]; then
      local b64 got
      b64="${integrity#sha512-}"
      got="$("$PY" -c 'import hashlib,base64,sys; print(base64.b64encode(hashlib.sha512(open(sys.argv[1],"rb").read()).digest()).decode())' "$tgz")"
      [ "$got" = "$b64" ] || die "@deepseek-ai/$pkg integrity 不匹配"
      info "  integrity OK（sha512）"
    elif [ -n "$shasum" ]; then
      local s1
      s1="$(sha1_file "$tgz")"
      [ "$s1" = "$shasum" ] || die "@deepseek-ai/$pkg shasum 不匹配"
      info "  shasum OK（sha1）"
    else
      warn "  无法校验 @deepseek-ai/$pkg 完整性（npm 元数据无 integrity/shasum），仍继续"
    fi
  else
    info "  (缓存命中) @deepseek-ai/$pkg"
  fi
  mkdir -p "$destdir"
  tar -xzf "$tgz" --strip-components=1 -C "$destdir"
  chmod 755 "$destdir"/bin/* 2>/dev/null || true
}

# ---------------------------------------------------------------- node 解包进 staging
unpack_node() {
  local os_arch="$1" nodebin="$2"
  local file
  if [ "$os_arch" = "win-x64" ]; then
    file="node-$NODE_VERSION-win-x64.zip"
  else
    file="node-$NODE_VERSION-$os_arch.tar.xz"
  fi
  fetch_node "$file"
  mkdir -p "$STAGE/node"
  if [ "$os_arch" = "win-x64" ]; then
    # 用 python3 zipfile 解包（避免容器里 Android unzip 对绝对路径落错根）
    "$PY" - "$CACHE_DIR/node/$file" "$STAGE/node" <<'PY'
import sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(src) as z:
    # 顶层目录 node-v<ver>-win-x64/ 剥离一层
    top = z.namelist()[0].split('/')[0]
    for m in z.namelist():
        rel = m.split('/', 1)[1] if '/' in m else ''
        if not rel:
            continue
        tgt = dst + '/' + rel
        if m.endswith('/'):
            import os; os.makedirs(tgt, exist_ok=True)
        else:
            import os; os.makedirs(os.path.dirname(tgt), exist_ok=True)
            with z.open(m) as i, open(tgt, 'wb') as o:
                shutil = __import__('shutil'); shutil.copyfileobj(i, o)
PY
  else
    tar -xJf "$CACHE_DIR/node/$file" --strip-components=1 -C "$STAGE/node"
  fi
  chmod 755 "$STAGE/node/$nodebin" 2>/dev/null || true
  info "  node 解包完成：node/$nodebin"
}

# ---------------------------------------------------------------- 组装 staging
build_stage() {
  local spec="$1" os_arch nodebin addon
  os_arch="$(spec_os_arch "$spec")"
  nodebin="$(spec_nodebin "$spec")"
  addon="$(spec_addon "$spec")"

  STAGE="$(mktemp -d "${TMPDIR:-/tmp}/dsh-desktop-stage.XXXXXX")"
  STAGES+=("$STAGE")
  echo
  echo "==> 组装 $os_arch（$STAGE）"

  echo "==> node（$NODE_VERSION 官方发行包）"
  unpack_node "$os_arch" "$nodebin"

  echo "==> server/（start.js + package.json + 纯 JS 依赖闭包）"
  mkdir -p "$STAGE/server"
  cp -a "$REPO/server/start.js" "$REPO/server/package.json" "$STAGE/server/"
  mkdir -p "$STAGE/server/node_modules"
  for dep in http-proxy eventemitter3 follow-redirects requires-port ws; do
    [ -d "$REPO/server/node_modules/$dep" ] && cp -a "$REPO/server/node_modules/$dep" "$STAGE/server/node_modules/$dep"
  done

  echo "==> vendor-current/（解析顶层软链，内部软链/点文件全保留）"
  cp -a "$VENDOR_SRC" "$STAGE/vendor-current"

  echo "==> 平台 native addon（@deepseek-ai/node-addon-system-$addon）"
  if [ -z "$addon" ]; then
    warn "  $os_arch：官方未发布 win32 平台 addon（node-addon-system 无 win32 可选依赖）→ 跳过并记录"
  else
    local addon_dir="node-addon-system-$addon"
    if [ -d "$STAGE/vendor-current/node_modules/@deepseek-ai/$addon_dir" ]; then
      info "  已随 vendor-current 装好：$addon_dir"
    else
      fetch_addon "$addon" "$STAGE/vendor-current/node_modules/@deepseek-ai/$addon_dir"
      mkdir -p "$STAGE/vendor-current/deepseek-ai"
      cp -a "$STAGE/vendor-current/node_modules/@deepseek-ai/$addon_dir" \
            "$STAGE/vendor-current/deepseek-ai/$addon_dir"
      info "  已注入：$addon_dir（node_modules + deepseek-ai 两处）"
    fi
  fi

  echo "==> plugin/{dshago-*} + node_modules/@dshago 包名副本"
  mkdir -p "$STAGE/plugin" "$STAGE/node_modules/@dshago"
  local plugin_name
  while IFS= read -r plugin_name; do
    [ -n "$plugin_name" ] || continue
    [ -f "$PLUGIN_ROOT/$plugin_name/cordis.patch.yml" ] || continue
    cp -a "$PLUGIN_ROOT/$plugin_name" "$STAGE/plugin/$plugin_name"
    cp -a "$PLUGIN_ROOT/$plugin_name" "$STAGE/node_modules/@dshago/$plugin_name"
  done < <(ls -1 "$PLUGIN_ROOT" 2>/dev/null | sort)
  # AST 插桩依赖 acorn/acorn-walk（实验性 ast-loader 的 import 目标）：vendor 已含，
  # 但 control/ast/instrument.mjs 从 control/ 向上解析，补一份到根 node_modules。
  cp -a "$VENDOR_SRC/node_modules/acorn" "$STAGE/node_modules/acorn"
  cp -a "$VENDOR_SRC/node_modules/acorn-walk" "$STAGE/node_modules/acorn-walk"

  echo "==> control/（控制膜：剔除运行时可写状态与测试）"
  cp -a "$CONTROL_SRC" "$STAGE/control"
  rm -f "$STAGE/control/profile.json" "$STAGE/control/session-tiers.json" \
        "$STAGE/control/audit.jsonl" "$STAGE/control/operator-trace.jsonl" \
        "$STAGE/control/hooks-audit.jsonl" "$STAGE/control/audit.json" \
        "$STAGE/control/feedback.json"
  find "$STAGE/control" -name '*.test.mjs' -delete 2>/dev/null || true

  echo "==> start.sh / start.cmd / README"
  emit_start_scripts "$spec"
  emit_readme "$os_arch"
}

# ---------------------------------------------------------------- 启动脚本模板
emit_start_scripts() {
  local spec="$1" nodebin
  nodebin="$(spec_nodebin "$spec")"

  cat > "$STAGE/start.sh" <<'SH'
#!/usr/bin/env bash
# dsh-ago 桌面包启动脚本（Linux / macOS）
# 用法：./start.sh [--port <dsh 端口>] [--proxy-port <反代端口>] [--no-browser]
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# DSH_* env：强制指向解包目录，让 start.js 找到 vendor/control/plugin（不写死 Android 路径）。
# 不继承宿主环境的 DSH_HOME/DSH_STATE（否则在 dsh 内跑会串到宿主的 profile，
# 导致 @dshago 插件包在祖先 node_modules 链上解析不到）。
export DSH_ROOT="$APP_DIR"
export DSH_HOME="$APP_DIR/.dsh"
export DSH_STATE="$APP_DIR"
# 桌面包不接 App 内更新通道，关掉自动更新探测，避免误拉 Android runtime
export DSH_UPDATE_CHECK="off"

PORT="${PORT:-18081}"               # dsh web 内部端口
PROXY_PORT="${PROXY_PORT:-18080}"   # 浏览器访问的反代端口
OPEN_BROWSER=1

while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift ;;
    --proxy-port) PROXY_PORT="$2"; shift ;;
    --no-browser) OPEN_BROWSER=0 ;;
    -h|--help) echo "用法: $0 [--port N] [--proxy-port N] [--no-browser]"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done

NODE_BIN="$APP_DIR/__NODE_BIN__"
[ -x "$NODE_BIN" ] || { echo "未找到 node：$NODE_BIN" >&2; exit 1; }

URL="http://127.0.0.1:$PROXY_PORT"
if [ "$OPEN_BROWSER" = 1 ]; then
  ( sleep 2
    if command -v xdg-open >/dev/null 2>&1; then xdg-open "$URL" >/dev/null 2>&1
    elif command -v open >/dev/null 2>&1; then open "$URL" >/dev/null 2>&1
    fi ) &
fi

echo "启动 dsh-ago 桌面：$URL  （dsh 内部端口 $PORT，Ctrl-C 停止）"
exec "$NODE_BIN" "$APP_DIR/server/start.js" --port "$PORT" --proxy-port "$PROXY_PORT"
SH
  sed -i "s|__NODE_BIN__|node/$nodebin|" "$STAGE/start.sh"
  chmod 755 "$STAGE/start.sh"

  cat > "$STAGE/start.cmd" <<'CMD'
@echo off
REM dsh-ago 桌面包启动脚本（Windows）
setlocal
set "APP_DIR=%~dp0"
set "DSH_ROOT=%APP_DIR%"
REM 强制指向包目录，不继承宿主 DSH_HOME/DSH_STATE（避免解析不到 @dshago 插件包）
set "DSH_HOME=%APP_DIR%.dsh"
set "DSH_STATE=%APP_DIR%"
set "DSH_UPDATE_CHECK=off"

set "PORT=18081"
set "PROXY_PORT=18080"
set "OPEN_BROWSER=1"
:parse
if "%~1"=="" goto run
if /i "%~1"=="--port" ( set "PORT=%~2" & shift & shift & goto parse )
if /i "%~1"=="--proxy-port" ( set "PROXY_PORT=%~2" & shift & shift & goto parse )
if /i "%~1"=="--no-browser" ( set "OPEN_BROWSER=0" & shift & goto parse )
if /i "%~1"=="-h" goto help
if /i "%~1"=="--help" goto help
echo 未知参数: %~1
exit /b 2
:help
echo 用法: start.cmd [--port N] [--proxy-port N] [--no-browser]
exit /b 0

:run
set "NODE_BIN=%APP_DIR%node\node.exe"
if not exist "%NODE_BIN%" (
  echo 未找到 node: %NODE_BIN%
  exit /b 1
)
set "URL=http://127.0.0.1:%PROXY_PORT%"
if "%OPEN_BROWSER%"=="1" start "" "%URL%"
echo 启动 dsh-ago 桌面：%URL%  （dsh 内部端口 %PORT%，Ctrl-C 停止）
"%NODE_BIN%" "%APP_DIR%server\start.js" --port %PORT% --proxy-port %PROXY_PORT%
endlocal
CMD
}

emit_readme() {
  local os_arch="$1"
  cat > "$STAGE/README" <<EOF
dsh-ago 桌面包（$os_arch）

目录：
  node/            官方 Node $NODE_VERSION 运行时
  server/start.js  反代 + dsh 子进程管理（唯一入口）
  vendor-current/  @deepseek-ai/dsh 依赖树 + 平台 native addon
  plugin/          官方设置页插件（dshago-updates / dshago-reasoning-modes）
  control/         控制膜（hook/policy/operators/flock 等）
  start.sh         Linux/macOS 启动脚本
  start.cmd        Windows 启动脚本

启动：
  Linux/macOS：  ./start.sh --port 18081 --proxy-port 18080   （浏览器访问 http://127.0.0.1:18080）
  Windows：      start.cmd --port 18081 --proxy-port 18080

说明：
  - 仅绑定 127.0.0.1，不要把端口暴露到公网；token 是唯一访问防线。
  - 桌面深控（seccomp/cgroup/ptrace/FUSE）由 start.js 按平台静默降级，不影响启动。
  - 首次启动会在包目录创建 .dsh/（profile 与状态）。
EOF
}

# ---------------------------------------------------------------- 打包 + 校验
pack_one() {
  local spec="$1" os_arch
  os_arch="$(spec_os_arch "$spec")"
  local name="dsh-ago-$os_arch"
  local tarball="$OUT_DIR/$name.tar.gz"

  build_stage "$spec"

  echo "==> 打包 $name.tar.gz"
  tar -czf "$tarball" -C "$STAGE" \
    node server vendor-current plugin node_modules control start.sh start.cmd README

  local size sha
  size="$(file_size "$tarball")"
  sha="$(sha256_file "$tarball")"
  printf '%-34s %s\n' "$name.tar.gz" "$sha" >> "$OUT_DIR/SHA256SUMS.txt"
  echo "  $name.tar.gz  $(human "$size")  sha256=$sha"

  if [ "$NO_VERIFY" != 1 ] && [ "$os_arch" = "$HOST_PLATFORM" ]; then
    verify_local "$spec" "$tarball"
  elif [ "$os_arch" != "$HOST_PLATFORM" ]; then
    warn "  $os_arch 与构建机（$HOST_PLATFORM）不同构：已产出但未运行验证；vendor 内其它原生可选依赖仍为本机构建"
  fi
}

# ---------------------------------------------------------------- 本机验证
verify_local() {
  local spec="$1" tarball="$2" nodebin
  nodebin="$(spec_nodebin "$spec")"
  local vdir; vdir="$(mktemp -d "${TMPDIR:-/tmp}/dsh-desktop-verify.XXXXXX")"
  STAGES+=("$vdir")
  echo "==> 本机验证（$(spec_os_arch "$spec")）：解包到 $vdir"
  tar -xzf "$tarball" -C "$vdir"
  "$vdir/node/$nodebin" --version

  local port=18081 proxy_port=18080
  local log="$vdir/verify.log"
  echo "==> 启动：./start.sh --port $port --proxy-port $proxy_port --no-browser"
  # 在子 shell 里 cd 后直接后台跑 start.sh（start.sh 末尾 exec node，$! 就是 node 的 PID）。
  # 不要写成 `cd X && ./start.sh & echo $!`：那样 $! 是外层子 shell，杀掉后 node 会被孤儿化残留。
  (
    cd "$vdir"
    ./start.sh --port "$port" --proxy-port "$proxy_port" --no-browser >"$log" 2>&1 &
    echo $! > "$vdir/verify.pid"
  )
  local pid; pid="$(cat "$vdir/verify.pid" 2>/dev/null || true)"

  local ok=0
  for i in $(seq 1 60); do
    if curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$proxy_port/__dshago/tier" 2>/dev/null | grep -q '200'; then
      ok=1; break
    fi
    # 若进程提前退出则不再傻等
    [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null && break
    sleep 1
  done
  if [ "$ok" != 1 ]; then
    echo "---- verify.log ----"; tail -80 "$log" || true
    stop_verify "$pid" "$port" "$proxy_port"
    die "本机验证失败：/__dshago/tier 未在 60s 内返回 200"
  fi

  echo "==> 根路径 curl（走 token 握手 + 反代转发）"
  local code
  code="$(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$proxy_port/" 2>/dev/null || true)"
  echo "  GET / -> HTTP $code"
  echo "  GET /__dshago/tier -> $(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$proxy_port/__dshago/tier" 2>/dev/null || echo ERR)"

  echo "==> 停止"
  stop_verify "$pid" "$port" "$proxy_port"
  echo "  验证日志尾部："; tail -40 "$log" || true
}

# 停止本机验证进程：先 SIGTERM 优雅退出，再兜底 SIGKILL，最后按端口清残留
stop_verify() {
  local pid="$1" port="$2" proxy_port="$3"
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    sleep 2
    kill -9 "$pid" 2>/dev/null || true
  fi
  # 兜底：清掉可能被孤儿化的 dsh 子进程（按端口特征匹配，避免误杀）
  pkill -9 -f "server/start\.js --port $port --proxy-port $proxy_port" 2>/dev/null || true
  pkill -9 -f "lib/bin\.js --profile web .*--port $port " 2>/dev/null || true
  sleep 1
  if curl -fsS -o /dev/null "http://127.0.0.1:$proxy_port/__dshago/tier" 2>/dev/null; then
    warn "  停止后端口 $proxy_port 仍响应（存在残留进程）"
  else
    echo "  已停止（端口 $proxy_port 不再响应）"
  fi
}

# ---------------------------------------------------------------- 主流程
: > "$OUT_DIR/SHA256SUMS.txt"
echo "=== dsh-ago 桌面包 ==="
echo "版本         : $VERSION"
echo "node         : $NODE_VERSION（engines 要求 ^24.22.3 || >=26.13.1）"
echo "构建机       : $HOST_PLATFORM"
echo "产物目录     : $OUT_DIR"
echo "缓存目录     : $CACHE_DIR"
echo

if [ -n "$ONLY" ]; then
  IFS=',' read -ra WANTED <<< "$ONLY"
else
  WANTED=()
  for p in "${PLATFORMS[@]}"; do WANTED+=("$(spec_os_arch "$p")"); done
fi

for want in "${WANTED[@]}"; do
  found=0
  for p in "${PLATFORMS[@]}"; do
    [ "$(spec_os_arch "$p")" = "$want" ] || continue
    found=1
    pack_one "$p"
  done
  [ "$found" = 1 ] || die "未知平台：$want（可用：linux-x64 linux-arm64 darwin-x64 darwin-arm64 win-x64）"
done

echo
echo "=== 完成 ==="
echo "产物："
cat "$OUT_DIR/SHA256SUMS.txt"
