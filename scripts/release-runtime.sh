#!/usr/bin/env bash
#
# release-runtime.sh — 发布「应用内更新」用的 runtime 产物
#
# 做什么：
#   1. 把当前仓库的 runtime（node + server/ + vendor-current/ + 兜底脚本）打成单个
#      runtime-<ver>.tar.gz（tar 保留路径/权限/软链/点文件，与首启解压用的
#      app/src/main/assets/runtime.tar.gz 同构）
#      也必须带上 plugin/ 下**所有** @dshago 插件（含 cordis.patch.yml 的目录）与
#      node_modules/@dshago/ 包名副本，否则 App 内更新后设置页的更新入口/推理模型选择器会消失。
#     深控产物同样必须齐：control/seccomp-shim.mjs（deep 档第二个 --import）、
#     native/seccomp-shim/build/android-arm64/seccomp_shim.node（它按约定路径加载的 addon），
#     以及 native/ptrace-supervisor/build/android-arm64/ptrace-supervisor（deep 档路径级
#     supervisor，start.js 用 --selftest 判定可用性），否则 App 内更新后 deep 档会静默退化成
#     [deep] seccomp=skip / [deep] ptrace=skip。
#     FUSE 视图同样打包：native/fuse-guard/build/android-arm64/fuse-guard + scripts/deep-fuse.sh，
#     否则 deep 档 [deep] fuse=skip（缺产物）。
#   2. 真实计算 size 与 sha256（sha256sum）
#   3. 生成/更新 runtime/manifest.json（App 侧 RuntimeUpdater.check() 拉取的那份清单），
#      写完立刻用 tar.gz 实际值反查一遍，不一致直接非零退出
#   4. 可选：通过 Gitee API v5 上传为 release 附件（token 走环境变量 GITEE_TOKEN，
#      不硬编码、不落 argv），成功则把清单 url 改写成真实附件下载地址；
#      失败/无 token 时只保留本地产物与清单，并打印手动上传步骤（不视为失败）
#
# 产物（默认）：
#   runtime/dist/runtime-<ver>.tar.gz
#   runtime/manifest.json
#
# 用法：
#   scripts/release-runtime.sh                      # 打包 + 算 hash + 更新清单
#   scripts/release-runtime.sh --verify <tar.gz>    # 只校验：清单 size/sha256 vs tar.gz 实际值
#   scripts/release-runtime.sh --upload             # 打包后上传到 Gitee release（需 GITEE_TOKEN）
#   scripts/release-runtime.sh --reuse              # 复用已有 tar.gz，只重算 size/sha256 并刷新清单（不重新打包）
#   scripts/release-runtime.sh --base-url <url>     # 清单 url = <url>/runtime-<ver>.tar.gz
#   scripts/release-runtime.sh --url <url>          # 清单 url 直接用给定地址
#   scripts/release-runtime.sh --no-node            # 不打入 node 二进制（调试/小样）
#   scripts/release-runtime.sh --dry-run            # 只打印将要做什么
#
# 环境变量：
#   REPO              仓库根（默认脚本上一级）
#   NODE_BIN          node 二进制（默认 /opt/node-current/bin/node）
#   RUNTIME_BASE_URL  清单 url 前缀（等价 --base-url）
#   GZIP_LEVEL        gzip 级别（默认 6）
#   GITEE_TOKEN       Gitee 私人令牌（仅 --upload 需要）
#   GITEE_OWNER       Gitee 用户名/组织（默认 REPLACE_ME）
#   GITEE_REPO        Gitee 仓库名（默认 dsh-ago）
#
# 注意（与 scripts/pack-runtime.sh 的关系）：
#   pack-runtime.sh 是「APK 内置 runtime」的打包器，产物落在 assets/；
#   本脚本是「应用内更新通道」的发布器，产物落在 runtime/dist/ 并维护 runtime/manifest.json。
#   两者都从同一份 server/ + vendor-current/ 取料，不要同时跑（都吃 CPU 与磁盘 IO）。
set -euo pipefail

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
RUNTIME_DIR="$REPO/runtime"
MANIFEST="$RUNTIME_DIR/manifest.json"
OUT_DIR="$RUNTIME_DIR/dist"
NODE_BIN="${NODE_BIN:-/opt/node-current/bin/node}"

SCHEMA=1
CHANNEL="stable"
MIN_SDK=29
VERSION=""
OUT=""
URL_OVERRIDE=""
BASE_URL="${RUNTIME_BASE_URL:-}"
GZIP_LEVEL="${GZIP_LEVEL:-6}"
WITH_NODE=1
WRITE_MANIFEST=1
REUSE=0
DO_UPLOAD=0
DRY_RUN=0
VERIFY_TARBALL=""
GITEE_TAG=""
GITEE_OWNER="${GITEE_OWNER:-REPLACE_ME}"
GITEE_REPO="${GITEE_REPO:-dsh-ago}"
GITEE_API="https://gitee.com/api/v5"

STAGE=""
TOKF=""
TMPFILES=()

usage() { sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'; }

cleanup() {
  [ -n "$STAGE" ] && [ -d "$STAGE" ] && rm -rf "$STAGE" || true
  [ -n "$TOKF" ] && [ -f "$TOKF" ] && rm -f "$TOKF" || true
  local f
  for f in ${TMPFILES[@]+"${TMPFILES[@]}"}; do rm -f "$f" || true; done
}
trap cleanup EXIT

die()  { echo "错误：$*" >&2; exit 1; }
warn() { echo "警告：$*" >&2; }
info() { echo "$*"; }

human() {
  awk -v n="$1" 'BEGIN{
    if (n >= 1073741824) printf "%.2f GB", n/1073741824;
    else if (n >= 1048576) printf "%.2f MB", n/1048576;
    else if (n >= 1024) printf "%.2f KB", n/1024;
    else printf "%d B", n;
  }'
}

# 读 JSON 字段：优先 python3，退化到 grep/sed（只支持顶层的数值/字符串字段）
jget() { # jget <file> <key>
  local f="$1" k="$2"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$f" "$k" <<'PY'
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        d = json.load(fh)
except Exception:
    sys.exit(3)
v = d.get(sys.argv[2], "")
print("" if v is None else v)
PY
  else
    sed -n "s/.*\"$k\"[[:space:]]*:[[:space:]]*\"\{0,1\}\([^\",]*\)\"\{0,1\}.*/\1/p" "$f" | head -1
  fi
}

mktmp() { local f; f="$(mktemp)"; TMPFILES+=("$f"); echo "$f"; }

# ---------------------------------------------------------------- 参数
while [ $# -gt 0 ]; do
  case "$1" in
    --version)     VERSION="$2"; shift ;;
    --out)         OUT="$2"; shift ;;
    --manifest)    MANIFEST="$2"; shift ;;
    --url)         URL_OVERRIDE="$2"; shift ;;
    --base-url)    BASE_URL="$2"; shift ;;
    --channel)     CHANNEL="$2"; shift ;;
    --min-sdk)     MIN_SDK="$2"; shift ;;
    --gzip-level)  GZIP_LEVEL="$2"; shift ;;
    --no-node)     WITH_NODE=0 ;;
    --no-manifest) WRITE_MANIFEST=0 ;;
    --reuse)       REUSE=1 ;;
    --upload)      DO_UPLOAD=1 ;;
    --tag)         GITEE_TAG="$2"; shift ;;
    --owner)       GITEE_OWNER="$2"; shift ;;
    --repo)        GITEE_REPO="$2"; shift ;;
    --verify)      VERIFY_TARBALL="$2"; shift ;;
    --dry-run)     DRY_RUN=1 ;;
    -h|--help)     usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
  shift
done

# ---------------------------------------------------------------- 版本解析
vendor_version() {
  local pkg="$REPO/vendor-current/node_modules/@deepseek-ai/dsh/package.json"
  [ -f "$pkg" ] || return 1
  # 纯文本解析，不依赖 npm/jq
  sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$pkg" | head -1
}

if [ -z "$VERSION" ]; then
  VERSION="$(vendor_version || true)"
  [ -n "$VERSION" ] || die "无法从 vendor-current 解析 dsh 版本，请用 --version <ver> 指定"
fi

TARBALL_NAME="runtime-${VERSION}.tar.gz"
[ -n "$OUT" ] || OUT="$OUT_DIR/$TARBALL_NAME"
[ -n "$GITEE_TAG" ] || GITEE_TAG="runtime-${VERSION}"

resolve_url() {
  if [ -n "$URL_OVERRIDE" ]; then echo "$URL_OVERRIDE"; return; fi
  if [ -n "$BASE_URL" ]; then echo "${BASE_URL%/}/$TARBALL_NAME"; return; fi
  # 占位地址：与 kernel/manifest.json 同风格，推到自己的仓库后替换 REPLACE_ME 或重跑 --base-url
  echo "https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases/download/${GITEE_TAG}/${TARBALL_NAME}"
}

# ---------------------------------------------------------------- 校验模式
do_verify() { # do_verify <tarball> <manifest>
  local t="$1" m="$2"
  [ -f "$t" ] || die "找不到 tar.gz：$t"
  [ -f "$m" ] || die "找不到清单：$m"
  local real_size real_sha m_size m_sha
  real_size="$(stat -c %s "$t")"
  real_sha="$(sha256sum "$t" | awk '{print $1}')"
  m_size="$(jget "$m" size)" || die "清单不是合法 JSON：$m"
  m_sha="$(jget "$m" sha256)"
  info "tar.gz          : $t"
  info "  实际 size     : $real_size ($(human "$real_size"))"
  info "  实际 sha256   : $real_sha"
  info "清单（$m）"
  info "  记录 size     : $m_size"
  info "  记录 sha256   : $m_sha"
  local ok=1
  [ "$real_size" = "$m_size" ] || { warn "size 不一致"; ok=0; }
  [ "$real_sha" = "$m_sha" ]   || { warn "sha256 不一致"; ok=0; }
  if [ "$ok" = 1 ]; then
    info "校验通过：size 与 sha256 均与清单一致 ✅"
    return 0
  fi
  warn "校验失败 ❌"
  return 1
}

if [ -n "$VERIFY_TARBALL" ]; then
  do_verify "$VERIFY_TARBALL" "$MANIFEST"
  exit $?
fi

# ---------------------------------------------------------------- 源校验
SERVER_SRC="$REPO/server"
[ -d "$SERVER_SRC" ]           || die "缺 $SERVER_SRC"
[ -e "$REPO/vendor-current" ]  || die "缺 $REPO/vendor-current"
[ -f "$SERVER_SRC/start.js" ]  || die "缺 $SERVER_SRC/start.js"
VENDOR_SRC="$(readlink -f "$REPO/vendor-current")"
[ -d "$VENDOR_SRC" ]           || die "vendor-current 解析失败：$VENDOR_SRC"
# 插件不硬编码：plugin/ 下所有带 cordis.patch.yml 的目录都进 runtime（启动器逐个 --patch）。
PLUGIN_ROOT="$REPO/plugin"
PLUGIN_NAMES=()
while IFS= read -r name; do
  [ -n "$name" ] || continue
  [ -f "$PLUGIN_ROOT/$name/cordis.patch.yml" ] || continue
  PLUGIN_NAMES+=("$name")
done < <(ls -1 "$PLUGIN_ROOT" 2>/dev/null | sort)
[ "${#PLUGIN_NAMES[@]}" -gt 0 ] || die "缺 $PLUGIN_ROOT/*/cordis.patch.yml（官方设置页插件）"
KEYFILE="$VENDOR_SRC/node_modules/@deepseek-ai/dsh/lib/bin.js"
[ -f "$KEYFILE" ]              || die "vendor 内缺关键文件：$KEYFILE（App 侧会用同一条路径做切换前校验）"

NODE_SRC=""
if [ "$WITH_NODE" = 1 ]; then
  if [ -x "$NODE_BIN" ]; then NODE_SRC="$(readlink -f "$NODE_BIN")"; else
    warn "node 不可执行：$NODE_BIN（本次不打入 node；用 NODE_BIN=... 指定）"
  fi
fi

BOOT_SRC="$REPO/scripts/container-bootstrap.sh"
RUNNER_SRC="$REPO/scripts/container-run.sh"
CGROUP_SRC="$REPO/scripts/deep-cgroup.sh"
[ -f "$BOOT_SRC" ]   || warn "缺 $BOOT_SRC（本次跳过该兜底脚本）"
[ -f "$RUNNER_SRC" ] || warn "缺 $RUNNER_SRC（本次跳过该兜底脚本）"
# 控制膜：更新通道与 APK 内置 runtime 必须同构，缺了会导致 App 内更新后档位静默失效。
CONTROL_SRC="$REPO/control"
for required in hook.mjs policy.json atoms.json pm-shim.mjs seccomp-shim.mjs; do
  [ -f "$CONTROL_SRC/$required" ] || die "缺 $CONTROL_SRC/$required（控制膜必需）"
done
[ -f "$CGROUP_SRC" ] || die "缺 $CGROUP_SRC（deep-research 档 cgroup attach 需要）"
# deep 档 seccomp addon：路径与 control/seccomp-shim.mjs 的加载约定严格一致
SECCOMP_ADDON_SRC="$REPO/native/seccomp-shim/build/android-arm64/seccomp_shim.node"
SECCOMP_ADDON_DEST="native/seccomp-shim/build/android-arm64/seccomp_shim.node"
# deep 档 ptrace supervisor：start.js 按同一约定路径解析 + `--selftest` 判定可用性
PTRACE_BIN_SRC="$REPO/native/ptrace-supervisor/build/android-arm64/ptrace-supervisor"
PTRACE_BIN_DEST="native/ptrace-supervisor/build/android-arm64/ptrace-supervisor"
# deep 档 FUSE 视图：raw /dev/fuse 路径级文件视图 + 构建/取证脚本
FUSE_BIN_SRC="$REPO/native/fuse-guard/build/android-arm64/fuse-guard"
FUSE_BIN_DEST="native/fuse-guard/build/android-arm64/fuse-guard"
FUSE_SCRIPT_SRC="$REPO/scripts/deep-fuse.sh"
[ -f "$SECCOMP_ADDON_SRC" ] || die "缺 $SECCOMP_ADDON_SRC（deep 档 seccomp denylist 需要；先跑 native/seccomp-shim/build-android-arm64.sh）"
[ -f "$PTRACE_BIN_SRC" ] || die "缺 $PTRACE_BIN_SRC（deep 档 ptrace supervisor 需要；先跑 native/ptrace-supervisor/build-android-arm64.sh）"
[ -f "$FUSE_BIN_SRC" ] || die "缺 $FUSE_BIN_SRC（deep 档 FUSE 视图需要；先跑 native/fuse-guard/build-android-arm64.sh）"

URL="$(resolve_url)"

info "=== dsh-ago runtime 发布 ==="
info "仓库       : $REPO"
info "dsh 版本   : $VERSION"
info "产物       : $OUT"
info "清单       : $MANIFEST"
info "清单 url   : $URL"
info "node       : ${NODE_SRC:-（不打入）}"
info "vendor     : $VENDOR_SRC"
info "插件       : ${PLUGIN_NAMES[*]}"

if [ "$DRY_RUN" = 1 ]; then
  info
  info "[--dry-run] 只打印，不打包、不改清单。"
  exit 0
fi

# ---------------------------------------------------------------- 组装 staging
build_stage() {
  STAGE="$(mktemp -d "${TMPDIR:-/tmp}/dsh-runtime-release.XXXXXX")"
  info
  info "==> 组装 staging（$STAGE）"
  if [ -n "$NODE_SRC" ]; then
    cp -a "$NODE_SRC" "$STAGE/node"
    chmod 755 "$STAGE/node"
  fi
  mkdir -p "$STAGE/server"
  local entry
  # panel.js / static/ 已随自研注入终端删除（2026-12-09），这里不再列入
  for entry in start.js connectors-provision.js package.json node_modules; do
    [ -e "$SERVER_SRC/$entry" ] || continue
    cp -a "$SERVER_SRC/$entry" "$STAGE/server/$entry"
  done
  # Android 连接器运行时候选（企微/钉钉/腾讯会议 CLI+skills，~89MB，由
  # scripts/fetch-connectors-android.sh 生成到 server/prebuilt/connectors/connectors，不入库）。
  # 缺省只告警：start.js 的 connectors-provision 会跳过同步，连接器插件报 CLI 缺失。
  local connectors_src="$REPO/server/prebuilt/connectors/connectors"
  if [ -d "$connectors_src" ] && [ -f "$connectors_src/SHA256SUMS" ]; then
    info "==> 复制 connectors/（$connectors_src）"
    cp -a "$connectors_src" "$STAGE/connectors"
    chmod -R a+rX "$STAGE/connectors" 2>/dev/null || true
  else
    warn "缺 $connectors_src（先跑 scripts/fetch-connectors-android.sh）：runtime 将不含连接器 CLI/skills"
  fi
  # 顶层 vendor-current 在仓库里是软链，这里解析后 cp -a（内部 .bin 软链原样保留）
  cp -a "$VENDOR_SRC" "$STAGE/vendor-current"
  # 官方设置页插件：plugin/ 供 start.js 遍历多个 --patch 使用；
  # node_modules/@dshago/ 让 patch 里的包名在 profile 祖先链上解析得到。
  mkdir -p "$STAGE/plugin" "$STAGE/node_modules/@dshago"
  local name
  for name in "${PLUGIN_NAMES[@]}"; do
    cp -a "$PLUGIN_ROOT/$name" "$STAGE/plugin/$name"
    cp -a "$PLUGIN_ROOT/$name" "$STAGE/node_modules/@dshago/$name"
  done
  if [ -f "$BOOT_SRC" ]; then cp -a "$BOOT_SRC" "$STAGE/container-bootstrap.sh"; fi
  mkdir -p "$STAGE/scripts"
  if [ -f "$RUNNER_SRC" ]; then cp -a "$RUNNER_SRC" "$STAGE/scripts/container-run.sh"; fi
  cp -a "$CGROUP_SRC" "$STAGE/scripts/deep-cgroup.sh"
  cp -a "$FUSE_SCRIPT_SRC" "$STAGE/scripts/deep-fuse.sh"
  # deep 档 seccomp addon：路径必须与 control/seccomp-shim.mjs 里 addonCandidates() 的
  # `native/seccomp-shim/build/android-arm64/seccomp_shim.node` 一致（不一致 = 装不上，静默降级）。
  info "==> 复制 seccomp addon（$SECCOMP_ADDON_DEST）"
  mkdir -p "$STAGE/$(dirname "$SECCOMP_ADDON_DEST")"
  cp -a "$SECCOMP_ADDON_SRC" "$STAGE/$SECCOMP_ADDON_DEST"
  # deep 档 ptrace supervisor（bionic/arm64 可执行文件）：与 start.js 的 resolvePtraceCandidates()
  # 约定路径一致；可执行位必须留着（丢位 = 自检起不来 = 静默降级 [deep] ptrace=skip）。
  info "==> 复制 ptrace supervisor（$PTRACE_BIN_DEST）"
  mkdir -p "$STAGE/$(dirname "$PTRACE_BIN_DEST")"
  cp -a "$PTRACE_BIN_SRC" "$STAGE/$PTRACE_BIN_DEST"
  chmod 755 "$STAGE/$PTRACE_BIN_DEST"
  # deep 档 FUSE 视图（bionic/arm64 可执行文件）：与 start.js resolveFuseCandidates() 约定路径一致。
  info "==> 复制 fuse-guard（$FUSE_BIN_DEST）"
  mkdir -p "$STAGE/$(dirname "$FUSE_BIN_DEST")"
  cp -a "$FUSE_BIN_SRC" "$STAGE/$FUSE_BIN_DEST"
  chmod 755 "$STAGE/$FUSE_BIN_DEST"
  # 控制膜进 runtime 根 control/（与 pack-runtime.sh 同构）：start.js 按 control/profile.json
  # 的 tier 给 dsh 子进程设 NODE_OPTIONS=--import <root>/control/hook.mjs。
  # profile.json 是运行时可写状态，不打进包（缺省档 thinking，首次写档位时自建）。
  info "==> 复制 control/（控制膜 hook.mjs / policy.json / atoms.json / pm-shim.mjs / seccomp-shim.mjs）"
  mkdir -p "$STAGE/control"
  local membrane_entry
  for membrane_entry in hook.mjs policy.json atoms.json pm-shim.mjs seccomp-shim.mjs; do
    cp -a "$CONTROL_SRC/$membrane_entry" "$STAGE/control/$membrane_entry"
  done
  chmod 755 "$STAGE/node" 2>/dev/null || true
  find "$STAGE" -name '*.node' -exec chmod 755 {} \; 2>/dev/null || true
}

pack_tarball() {
  local out="$1"
  local entries=(server vendor-current control plugin node_modules)
  [ -e "$STAGE/connectors" ] && entries+=(connectors)
  [ -e "$STAGE/native" ] && entries+=(native)
  [ -e "$STAGE/node" ] && entries=(node "${entries[@]}")
  [ -e "$STAGE/container-bootstrap.sh" ] && entries+=(container-bootstrap.sh)
  entries+=(scripts)
  info "==> 压缩（gzip -$GZIP_LEVEL，单线程，1GB+ 需要几分钟）"
  mkdir -p "$(dirname "$out")"
  tar -cf - -C "$STAGE" "${entries[@]}" | gzip "-$GZIP_LEVEL" > "$out"
}

if [ "$REUSE" = 1 ]; then
  [ -f "$OUT" ] || die "--reuse 需要已存在的产物：$OUT（可用 --out 指定）"
  info
  info "==> [--reuse] 复用已有产物，不重新打包"
  UNPACKED=0
  NODE_VER=""
  if [ -f "$MANIFEST" ]; then
    UNPACKED="$(jget "$MANIFEST" unpackedBytes 2>/dev/null || echo 0)"
    NODE_VER="$(jget "$MANIFEST" nodeVersion 2>/dev/null || echo '')"
    [ -n "$UNPACKED" ] || UNPACKED=0
  fi
else
  build_stage
  UNPACKED="$(du -sbL "$STAGE" | awk '{print $1}')"
  info "    staging 原始体积：$(human "$UNPACKED")"
  pack_tarball "$OUT"
  NODE_VER=""
  [ -n "$NODE_SRC" ] && NODE_VER="$("$NODE_SRC" -v 2>/dev/null || echo '')"
fi

SIZE="$(stat -c %s "$OUT")"
SHA256="$(sha256sum "$OUT" | awk '{print $1}')"
GENERATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# 更新期需要：压缩包 + 解压产物 + 10% 余量（两者并存，所以不能只按压缩包算）
if [ "$UNPACKED" -gt 0 ] 2>/dev/null; then
  REQUIRED=$((SIZE + UNPACKED + UNPACKED / 10))
  UNPACKED_HUMAN="$(human "$UNPACKED")"
else
  REQUIRED=$((SIZE * 4))
  UNPACKED_HUMAN="未知（--reuse 未重新测量，按 4× 压缩包兜底）"
fi

info
info "==> 产物"
info "    文件   : $OUT"
info "    size   : $SIZE ($(human "$SIZE"))"
info "    sha256 : $SHA256"
info "    解压后 : $UNPACKED_HUMAN"
info "    需预留 : $(human "$REQUIRED")（压缩包 + 解压产物 + 10%）"
[ -n "$NODE_VER" ] && info "    node   : $NODE_VER"

# ---------------------------------------------------------------- 写清单
# 清单的 contents 只做自描述/审计用途，按实际打包的插件目录生成，避免再硬编码 dshago-updates。
PLUGIN_CONTENTS=""
for name in "${PLUGIN_NAMES[@]}"; do
  PLUGIN_CONTENTS="${PLUGIN_CONTENTS}    \"plugin/${name}/cordis.patch.yml\",
    \"node_modules/@dshago/${name}/index.js\",
"
done

write_manifest() { # write_manifest <url>
  local url="$1" tmp="${MANIFEST}.tmp"
  mkdir -p "$(dirname "$MANIFEST")"
  cat > "$tmp" <<JSON
{
  "schema": $SCHEMA,
  "channel": "$CHANNEL",
  "version": "$VERSION",
  "minSdk": $MIN_SDK,
  "url": "$url",
  "size": $SIZE,
  "sha256": "$SHA256",
  "filename": "$TARBALL_NAME",
  "unpackedBytes": $UNPACKED,
  "requiredFreeBytes": $REQUIRED,
  "nodeVersion": "$NODE_VER",
  "contents": [
    "node",
    "server/start.js",
    "server/connectors-provision.js",
    "server/node_modules",
    "vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js",
${PLUGIN_CONTENTS}    "connectors/bin-wecom/wecom-cli",
    "connectors/bin-tmeet/tmeet",
    "connectors/bin-dws/dws",
    "connectors/skills/wecom/wecomcli-sheet/SKILL.md",
    "control/hook.mjs",
    "control/policy.json",
    "control/atoms.json",
    "control/pm-shim.mjs",
    "control/seccomp-shim.mjs",
    "native/seccomp-shim/build/android-arm64/seccomp_shim.node",
    "native/ptrace-supervisor/build/android-arm64/ptrace-supervisor",
    "native/fuse-guard/build/android-arm64/fuse-guard",
    "container-bootstrap.sh",
    "scripts/container-run.sh",
    "scripts/deep-cgroup.sh",
    "scripts/deep-fuse.sh"
  ],
  "generatedAt": "$GENERATED_AT",
  "distributed": false,
  "manifestUrl": "https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/raw/main/runtime/manifest.json",
  "notes": [
    "App 侧 RuntimeUpdater 拉取本清单，比对 filesDir/runtime.version；sha256 必须校验通过才会切换。",
    "size 与 sha256 来自 $GENERATED_AT 对本仓库当前 server/ + vendor-current/ + node 的一次真实构建：$SHA256。",
    "tar 内保留文件 mtime，因此重建的 tar.gz sha256 会变化；每次发布都必须重跑 scripts/release-runtime.sh 刷新清单，不能手改。",
    "每个版本约 $(human "$SIZE") 下载量、解压后约 $UNPACKED_HUMAN，设备端需预留约 $(human "$REQUIRED") 临时空间（压缩包 + 解压产物 + 10% 余量，两者在更新期间并存）。",
    "distributed=false 表示这份产物当前只在本地 runtime/dist/ 与清单里，尚未上传到任何公开托管；用 --upload 或手动上传后把 url 改成真实下载地址。",
    "url 里的 REPLACE_ME 是占位符；改用自己的 Gitee 仓库后重跑 --base-url，或让 --upload 成功后自动改写为附件真实地址。",
    "本清单只驱动 App 内更新通道；容器侧的 scripts/update-vendor.sh 是另一条独立通道，二者不要同时跑（见 docs/RUNTIME-UPDATE.md）。"
  ]
}
JSON
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$tmp" \
      || die "生成的清单不是合法 JSON：$tmp"
  fi
  mv "$tmp" "$MANIFEST"
  info
  info "==> 已写入清单：$MANIFEST（url=$url）"
}

if [ "$WRITE_MANIFEST" = 1 ]; then
  write_manifest "$URL"
  info
  info "==> 反查校验（清单 vs tar.gz 实际值）"
  do_verify "$OUT" "$MANIFEST" || exit 1
else
  info
  info "[--no-manifest] 跳过清单写入。"
fi

# ---------------------------------------------------------------- 可选：Gitee release 上传
gitee_token_file() {
  [ -n "$TOKF" ] && { echo "$TOKF"; return; }
  TOKF="$(mktemp)"; chmod 600 "$TOKF"
  printf '%s' "${GITEE_TOKEN:-}" > "$TOKF"
  echo "$TOKF"
}

manual_upload_hint() {
  local reason="$1"
  info
  info "──────────────────────────────────────────────"
  info "未能自动上传（$reason）→ 手动上传步骤："
  info "  1. 本地产物：$OUT（$(human "$SIZE")，sha256=$SHA256）"
  info "  2. 打开 https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases/new"
  info "     标签建议：$GITEE_TAG（清单 url 默认按这个标签拼）"
  info "  3. 把 $TARBALL_NAME 作为附件上传（Gitee 单附件上限较大，仍请以页面提示为准）"
  info "  4. 上传后把附件地址写进清单 url 字段（或重跑本脚本加 --url <附件地址>）"
  info "  5. 仓库内清单：$MANIFEST（当前 url=$(jget "$MANIFEST" url 2>/dev/null || echo '')）"
  info "  token 用法：GITEE_TOKEN=<私人令牌> scripts/release-runtime.sh --upload"
  info "──────────────────────────────────────────────"
}

do_upload() {
  [ -n "${GITEE_TOKEN:-}" ] || { manual_upload_hint "环境变量 GITEE_TOKEN 未设置"; return 0; }
  if [ "$GITEE_OWNER" = "REPLACE_ME" ]; then
    manual_upload_hint "GITEE_OWNER 还是占位值 REPLACE_ME（用 --owner/--repo 指定真实仓库）"
    return 0
  fi
  command -v curl >/dev/null 2>&1 || { manual_upload_hint "本机没有 curl"; return 0; }

  local tok resp body code rel_id url
  tok="$(gitee_token_file)"
  resp="$(mktemp)"; TMPFILES+=("$resp")
  body="$(mktemp)"; TMPFILES+=("$body")

  info
  info "==> Gitee release 上传（owner=$GITEE_OWNER repo=$GITEE_REPO tag=$GITEE_TAG）"

  # token 只写进 600 权限临时文件：不出现在 argv / 不回显
  printf '{"access_token":"%s","tag_name":"%s","name":"%s","body":"%s","target_commitish":"%s"}' \
    "${GITEE_TOKEN}" "$GITEE_TAG" "dsh-ago runtime $VERSION" \
    "应用内更新 runtime $VERSION（$(human "$SIZE")，sha256 $SHA256）" \
    "$(git -C "$REPO" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)" > "$body"

  code="$(curl -sS -o "$resp" -w '%{http_code}' -X POST \
    -H 'Content-Type: application/json;charset=UTF-8' \
    --data-binary "@$body" \
    "$GITEE_API/repos/$GITEE_OWNER/$GITEE_REPO/releases" || echo 000)"
  rel_id="$(jget "$resp" id 2>/dev/null || true)"
  if [ -z "$rel_id" ] || [ "$code" = "000" ]; then
    warn "创建 release 失败（HTTP $code）：$(head -c 300 "$resp" 2>/dev/null)"
    # 已存在同 tag 的情况：按 tag 反查 release id
    code="$(curl -sS -o "$resp" -w '%{http_code}' -G \
      --data-urlencode "access_token@$tok" \
      "$GITEE_API/repos/$GITEE_OWNER/$GITEE_REPO/releases/tags/$GITEE_TAG" || echo 000)"
    rel_id="$(jget "$resp" id 2>/dev/null || true)"
    [ -n "$rel_id" ] || { manual_upload_hint "Gitee API 创建/查询 release 失败（HTTP $code）"; return 0; }
    info "    已存在同 tag 的 release（id=$rel_id），直接上传附件"
  else
    info "    release 已创建（id=$rel_id，HTTP $code）"
  fi

  info "    上传附件：$TARBALL_NAME（$(human "$SIZE")，可能需要几分钟）"
  code="$(curl -sS -o "$resp" -w '%{http_code}' -X POST \
    -F "access_token=<$tok" \
    -F "file=@$OUT" \
    "$GITEE_API/repos/$GITEE_OWNER/$GITEE_REPO/releases/$rel_id/attach_files" || echo 000)"
  url="$(jget "$resp" browser_download_url 2>/dev/null || true)"
  [ -n "$url" ] || url="$(jget "$resp" download_url 2>/dev/null || true)"
  if [ -n "$url" ]; then
    info "    上传成功（HTTP $code）：$url"
    if [ "$WRITE_MANIFEST" = 1 ]; then
      write_manifest "$url"
      do_verify "$OUT" "$MANIFEST" || exit 1
    fi
  else
    warn "上传失败（HTTP $code）：$(head -c 300 "$resp" 2>/dev/null)"
    manual_upload_hint "Gitee 附件上传接口返回失败"
  fi
  return 0
}

if [ "$DO_UPLOAD" = 1 ]; then
  do_upload
else
  info
  info "提示：未指定 --upload（或用 GITEE_TOKEN 配合 --upload）→ 产物只在本地。"
  manual_upload_hint "本次未请求上传"
fi

info
info "完成。产物：$OUT"
info "      size=$(stat -c %s "$OUT") sha256=$SHA256"
