#!/usr/bin/env bash
#
# follow-upstream.sh —— 跟随官方上游（npm registry）发版：官方更新了，我们也更新
#
# 背景（为什么不是直接用「官方的更新界面」）：
#   - DSH 官方更新 UI 在「设置 → 通用 → 版本与更新」，但它是 **desktop profile 专用**：
#     客户端 `DesktopUpdateSource` 需要 desktop carrier 的 updates bridge
#     （`carrier?.protocolVersion===1 ? carrier.updates : void 0`），而 `dsh-web-app/cordis.patch.yml`
#     把 desktop 插件在非 desktop profile 里 `disabled`。我们跑的是 `dsh web`，没有这个 bridge，
#     该入口不渲染 / 显示「配置不可用」。
#   - 而且它下载的是**桌面应用安装包**，不是 Android runtime（bionic node + server + vendor），
#     更不是 Chromium 内核；上游也没有发布 android-arm64 的原生扩展（require_builtin 等要自编）。
#   => 所以「官方上游更新」在 Android 上的可行含义是：**以官方 npm 版本为准**，由本项目
#      重建 Android 兼容的 runtime，发布清单，App 再用已实现的 App 内更新通道升级。
#
# 本脚本就是这条链的一键入口：
#   npm dist-tags → 有新版本？→ update-vendor.sh --to <ver>（官方包 + 依赖，sha512 校验）
#   → pack-runtime.sh --zstd（重建首启资产）→ release-runtime.sh（刷新 App 内更新清单，可上传）
#   → 提示内核/node 两条独立管线。
#
# 用法：
#   bash scripts/follow-upstream.sh                     # 只检查（低风险，几秒）
#   bash scripts/follow-upstream.sh --apply             # 有新版本才更新 vendor + 资产 + 清单（约 20 分钟 / 1.1GB）
#   bash scripts/follow-upstream.sh --apply --upload    # 同上并上传 Gitee release（需 GITEE_TOKEN）
#   bash scripts/follow-upstream.sh --apply --build-apk # 再打一个 APK（约 60s）
#   bash scripts/follow-upstream.sh --apply --to 0.2.3-alpha.5   # 指定目标版本（跳过自动解析）
#   bash scripts/follow-upstream.sh --check-kernel      # 额外对比内核清单（需 tsu）
#
# 环境变量：
#   PATH 需要含 node/npm（默认 /opt/node26/bin）。
#   GITEE_TOKEN  仅 --upload 需要（不落 argv）。
#
# 退出码：0 成功（含「已是最新」）；非 0 失败。
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
export PATH="${NODE_PATH_PREFIX:-/opt/node26/bin}:$PATH"

MODE="check"
UPLOAD=0
BUILD_APK=0
CHECK_KERNEL=0
TARGET=""

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }
fail() { log "错误：$*"; exit 1; }

usage() {
  sed -n '2,60p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) MODE="apply"; shift ;;
    --check) MODE="check"; shift ;;
    --upload) UPLOAD=1; shift ;;
    --build-apk) BUILD_APK=1; shift ;;
    --check-kernel) CHECK_KERNEL=1; shift ;;
    --to) TARGET="${2:-}"; shift 2; [ -n "$TARGET" ] || fail "--to 需要版本号" ;;
    -h|--help) usage; exit 0 ;;
    *) fail "未知参数：$1（--help 查看用法）" ;;
  esac
done

command -v node >/dev/null 2>&1 || fail "找不到 node（把 /opt/node26/bin 加进 PATH）"
command -v npm >/dev/null 2>&1 || fail "找不到 npm"

# 用 update-vendor.sh --check 的同一套语义解析「当前 / 最新」。
# 它已经处理了 dist-tags（latest/alpha/next）与版本序列最大值，避免两处逻辑漂移。
read_check() {
  local out
  out="$(bash "$SCRIPT_DIR/update-vendor.sh" --check 2>&1)" || return 1
  CURRENT="$(printf '%s\n' "$out" | sed -n 's/.*当前版本：//p' | tail -1)"
  MAXVER="$(printf '%s\n' "$out" | sed -n 's/.*版本序列最新：//p' | tail -1)"
  NEEDS="no"
  printf '%s' "$out" | grep -q '结论：需要更新' && NEEDS="yes"
  printf '%s\n' "$out" | grep -E '当前版本|dist-tags|版本序列最新|结论' | sed 's/^/  /'
  return 0
}

log "仓库：$ROOT"
log "官方源：https://registry.npmjs.org/@deepseek-ai%2Fdsh"
log "== 检查官方上游版本（对比仓库 vendor-current）"
read_check || fail "update-vendor.sh --check 失败（看上面的输出）"

if [ -n "$TARGET" ]; then
  NEEDS="yes"
  MAXVER="$TARGET"
  log "手动指定目标版本：$TARGET（忽略自动解析结果）"
fi

if [ "$NEEDS" != "yes" ]; then
  log "== 已是最新（当前 $CURRENT，上游最新 $MAXVER）"
  log "   官方发版后直接重跑本脚本即可；注意 App 侧不会自动更新——用户在更新页点一下才开始。"
else
  log "== 上游有新版本：$CURRENT → $MAXVER"
fi

if [ "$MODE" = "check" ]; then
  if [ "$CHECK_KERNEL" = "1" ]; then
    log "== 内核（独立管线，Cromite 发布）"
    bash "$SCRIPT_DIR/update-kernel.sh" --check 2>&1 | sed 's/^/  /' || true
  fi
  log "提示：--apply 才会真正更新（vendor + zstd 资产 + App 内更新清单）。"
  exit 0
fi

# ---------------- apply ----------------
[ "$NEEDS" = "yes" ] || { log "无需更新，结束。"; exit 0; }

log "== [1/4] 更新 vendor（官方 npm 包 + 依赖，sha512 校验，失败回滚）"
bash "$SCRIPT_DIR/update-vendor.sh" --to "$MAXVER" || fail "update-vendor 失败（vendor-current 未切换或已回滚）"
log "   vendor-current → $(readlink "$ROOT/vendor-current" 2>/dev/null || echo '（非软链）')"

log "== [2/4] 重建首启资产（zstd -9）"
bash "$SCRIPT_DIR/pack-runtime.sh" --zstd --zstd-level 9 || fail "pack-runtime 失败"
ls -l "$ROOT/app/src/main/assets/runtime.tar.zst" 2>/dev/null | sed 's/^/  /'

log "== [3/4] 刷新 App 内更新清单（runtime/manifest.json）"
if [ "$UPLOAD" = "1" ]; then
  bash "$SCRIPT_DIR/release-runtime.sh" --upload || fail "release-runtime --upload 失败"
else
  bash "$SCRIPT_DIR/release-runtime.sh" || fail "release-runtime 失败"
  log "  未上传（需要 GITEE_TOKEN 时用 --upload，或按 release-runtime 打印的手动步骤上传）"
fi

if [ "$BUILD_APK" = "1" ]; then
  log "== [4/4] 重打 APK（新装用户直接拿新版 runtime）"
  BUILD_DIR="${BUILD_DIR:-/home/sfghhb/apkbuild}" \
    OUT_APK="${OUT_APK:-/home/sfghhb/apkbuild/com.dshago.apk}" \
    bash "$SCRIPT_DIR/manual-build.sh" || fail "manual-build 失败"
else
  log "== [4/4] 跳过 APK 构建（--build-apk 可重打；已有 App 通过清单更新，不必重装）"
fi

log "== 独立管线检查（不自动处理）"
bash "$SCRIPT_DIR/update-node.sh" --check 2>&1 | sed 's/^/  [node] /' || true
if [ "$CHECK_KERNEL" = "1" ]; then
  bash "$SCRIPT_DIR/update-kernel.sh" --check 2>&1 | sed 's/^/  [kernel] /' || true
else
  log "  [kernel] 用 --check-kernel 查看 Cromite 是否有新版（独立清单 kernel/manifest.json）"
fi

log "完成：官方 $MAXVER 已可被 Android runtime 跟随；App 侧需用户点一下（更新页/快捷方式）才会拉取并安装。"
