#!/usr/bin/env bash
# scripts/update-vendor.sh —— dsh-ago vendor 自我更新脚本
#
# 用途：检查 npm registry 上 @deepseek-ai/dsh 是否有新版本，并把本地 vendor
# （vendor/deepseek-ai 下的 370 个 @deepseek-ai/* 包）整体更新到目标版本。
# 只做「检查 + 手动/可调用地更新」，不做 APK 自动安装。
#
# 用法：
#   bash scripts/update-vendor.sh --check
#   bash scripts/update-vendor.sh --to <版本>              # 下载+校验+解压+切换+自检
#   bash scripts/update-vendor.sh --to <版本> --dry-run    # 只下载+校验+解压，不切换
#   bash scripts/update-vendor.sh --to <版本> --limit N    # 仅处理前 N 个包（小规模验证）
#   bash scripts/update-vendor.sh --dry-run                # 用版本序列最新版，只下载+校验+解压
#
# 版本解析（重要）：本 monorepo 不是所有包同版本——
#   361 个 dsh-* 包同步发版（如 0.2.3-alpha.3 → 0.2.3-alpha.4）；
#   9 个基础包独立发版（cordis/schemastery/cosmokit/cordis-plugin-*/node-addon-system*）。
# 因此每个包的目标版本按「先试 <版本>，不存在则取该包 versions 里的最大版本」解析。
#
# 环境要求：bash、npm、curl、tar、openssl、node。
# 退出码：0 成功；非 0 出错（含完整性校验失败、自检失败并已回滚）。

set -u
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
VENDOR_AI="$ROOT/vendor/deepseek-ai"
LOCAL_PKG="$VENDOR_AI/dsh/package.json"
REGISTRY_URL="https://registry.npmjs.org/@deepseek-ai%2Fdsh"

MODE=""            # check | update
TARGET_VERSION=""
LIMIT=""
DRY_RUN=0
LOG_FILE=""
NOW="$(date +%Y%m%d-%H%M%S)"

# ---------------------------------------------------------------- 工具函数

log() {
  local line="[$(date '+%F %T')] $*"
  echo "$line"
  if [ -n "$LOG_FILE" ]; then
    echo "$line" >> "$LOG_FILE"
  fi
}

# 进度日志写到 stderr + 文件：用于「stdout 会被命令替换捕获」的辅助函数，
# 避免把日志混进返回值（如 download_pkg 的 tarball 文件名）。
log_err() {
  local line="[$(date '+%F %T')] $*"
  echo "$line" >&2
  if [ -n "$LOG_FILE" ]; then
    echo "$line" >> "$LOG_FILE"
  fi
}

fail() {
  log "错误：$*"
  exit 1
}

init_log() {
  local logs="$ROOT/logs"
  mkdir -p "$logs" || fail "无法创建日志目录 $logs"
  LOG_FILE="$logs/update-$NOW.log"
  log "日志文件：$LOG_FILE"
}

# 读取本地 dsh 版本（vendor/deepseek-ai/dsh/package.json）。
local_version() {
  node -e 'try{console.log(require(process.argv[1]).version)}catch(e){process.exit(1)}' "$LOCAL_PKG" 2>/dev/null
}

# 从 stdin 读一个 JSON 版本号数组，输出其中最大版本（语义化比较）。
semver_max() {
  node -e '
    let s = "";
    process.stdin.on("data", (c) => (s += c));
    process.stdin.on("end", () => {
      const vs = JSON.parse(s);
      const parse = (v) => {
        const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v);
        if (!m) return null;
        return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split(".") : [] };
      };
      const cmp = (a, b) => {
        if (!a || !b) return 0;
        if (a.major !== b.major) return a.major - b.major;
        if (a.minor !== b.minor) return a.minor - b.minor;
        if (a.patch !== b.patch) return a.patch - b.patch;
        const pa = a.pre, pb = b.pre;
        if (!pa.length && !pb.length) return 0;
        if (!pa.length) return 1;
        if (!pb.length) return -1;
        for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
          if (i >= pa.length) return -1;
          if (i >= pb.length) return 1;
          const x = pa[i], y = pb[i];
          const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
          if (nx && ny) { if (+x !== +y) return +x - +y; }
          else if (nx) return -1;
          else if (ny) return 1;
          else if (x !== y) return x < y ? -1 : 1;
        }
        return 0;
      };
      let max = vs[0] || "";
      for (const v of vs) if (!max || cmp(parse(v), parse(max)) > 0) max = v;
      console.log(max || "");
    });
  '
}

# 查询 registry dsh 元数据：输出单行、以 TAB 分隔的四列：
#   dist-tags.latest | 版本序列最大版本 | dist-tags.alpha | 是否需要更新(yes/no)
# 「版本序列最新」取 versions 里的最大语义化版本（与 dist-tags.latest 可能不同，
# 例如 latest=0.2.2-rc.5 而序列最新=0.2.3-alpha.4）。
query_check() {
  local local_ver="$1"
  local json
  json="$(curl -fsSL --max-time 20 "$REGISTRY_URL")" || return 1
  LOCAL_VERSION="$local_ver" node -e '
    let s = "";
    process.stdin.on("data", (c) => (s += c));
    process.stdin.on("end", () => {
      const j = JSON.parse(s);
      const tags = j["dist-tags"] || {};
      const local = process.env.LOCAL_VERSION || "";
      const parse = (v) => {
        const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v);
        if (!m) return null;
        return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split(".") : [] };
      };
      const cmp = (a, b) => {
        if (!a || !b) return 0;
        if (a.major !== b.major) return a.major - b.major;
        if (a.minor !== b.minor) return a.minor - b.minor;
        if (a.patch !== b.patch) return a.patch - b.patch;
        const pa = a.pre, pb = b.pre;
        if (!pa.length && !pb.length) return 0;
        if (!pa.length) return 1;
        if (!pb.length) return -1;
        for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
          if (i >= pa.length) return -1;
          if (i >= pb.length) return 1;
          const x = pa[i], y = pb[i];
          const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
          if (nx && ny) { if (+x !== +y) return +x - +y; }
          else if (nx) return -1;
          else if (ny) return 1;
          else if (x !== y) return x < y ? -1 : 1;
        }
        return 0;
      };
      const vers = Object.keys(j.versions || {});
      let max = vers[0] || "";
      for (const v of vers) if (!max || cmp(parse(v), parse(max)) > 0) max = v;
      const needs = cmp(parse(local), parse(max)) < 0 ? "yes" : "no";
      console.log([tags.latest || "", max, tags.alpha || "", needs].join("\t"));
    });
  ' <<< "$json"
}

# 解析单个包的目标版本：优先 <fallback>（同步发版的 dsh-* 包），
# 若该版本不存在则取该包 versions 里的最大版本（独立发版的基础包）。
resolve_pkg_version() {
  local name="$1" fallback="$2" v
  v="$(npm view "$name@$fallback" version 2>/dev/null | tr -d '\n')"
  if [ -n "$v" ]; then
    echo "$fallback"
    return 0
  fi
  npm view "$name" versions --json 2>/dev/null | semver_max
}

# 下载单个包（串行调用）。失败重试 2 次（共 3 次），成功输出 tarball 文件名。
download_pkg() {
  local name="$1" version="$2" tmpdir="$3" attempt tarball
  for attempt in 1 2 3; do
    log_err "[$name] 第 $attempt 次下载（npm pack $name@$version）"
    tarball="$(cd "$tmpdir" && npm pack "$name@$version" --pack-destination "$tmpdir" --silent 2>>"$tmpdir/npm-pack.err" | tail -1)"
    if [ -n "$tarball" ] && [ -f "$tmpdir/$tarball" ]; then
      echo "$tarball"
      return 0
    fi
    tarball=""
    log_err "[$name] 第 $attempt 次下载失败，1s 后重试"
    sleep 1
  done
  return 1
}

# 运行 server/test/smoke.mjs（8 项链路自检），用独立端口避免与在运行的服务撞 EADDRINUSE。
run_smoke() {
  SMOKE_PROXY_PORT=18080 SMOKE_TERM_PORT=18081 SMOKE_DSH_PORT=17070 \
    node "$ROOT/server/test/smoke.mjs"
}

# 取该包该版本的 dist.integrity（sha512-...）。失败重试 2 次。
fetch_integrity() {
  local name="$1" version="$2" attempt integrity
  for attempt in 1 2 3; do
    integrity="$(npm view "$name@$version" dist.integrity 2>/dev/null | tr -d '\n')"
    if [ -n "$integrity" ]; then
      echo "$integrity"
      return 0
    fi
    sleep 1
  done
  return 1
}

# ---------------------------------------------------------------- 各命令实现

usage() {
  cat <<'EOF'
用法：
  bash scripts/update-vendor.sh --check
  bash scripts/update-vendor.sh --to <版本> [--dry-run] [--limit N]
  bash scripts/update-vendor.sh --dry-run [--to <版本>] [--limit N]
EOF
}

cmd_check() {
  init_log
  log "执行 --check：对比本地与 registry 的 dsh 版本"

  local cur
  cur="$(local_version)" || fail "无法读取本地版本（$LOCAL_PKG）"

  local line
  line="$(query_check "$cur")" || fail "查询 npm registry 失败"
  IFS=$'\t' read -r LATEST_TAG MAX_VERSION ALPHA_TAG NEEDS_UPDATE <<< "$line"

  log "当前版本：$cur"
  log "registry dist-tags.latest：${LATEST_TAG:-（无）}"
  [ -n "$ALPHA_TAG" ] && log "registry dist-tags.alpha：$ALPHA_TAG"
  log "版本序列最新：${MAX_VERSION:-（无）}"

  if [ "$NEEDS_UPDATE" = "yes" ]; then
    log "结论：需要更新（当前 $cur → 最新 $MAX_VERSION）"
  else
    log "结论：已是最新（$cur）"
  fi
  exit 0
}

cmd_update() {
  local version="$1" dry_run="$2"
  init_log
  [ -n "$version" ] || fail "--to 需要指定版本号（或先跑 --check 查看最新版）"
  log "目标版本：$version"
  [ "$dry_run" = "1" ] && log "模式：--dry-run（只下载+校验+解压，不切换）"

  # 依赖工具检查
  for tool in npm curl tar openssl node; do
    command -v "$tool" >/dev/null 2>&1 || fail "缺少依赖工具：$tool"
  done

  # 1. 收集包名列表（vendor/deepseek-ai/*/package.json 的 name）
  log "收集本地包名列表（$VENDOR_AI/*/package.json）"
  [ -d "$VENDOR_AI" ] || fail "vendor 目录不存在：$VENDOR_AI"
  local names=() dir name
  for dir in "$VENDOR_AI"/*/; do
    [ -d "$dir" ] || continue
    name="$(node -e 'try{console.log(require(process.argv[1]).name)}catch(e){process.exit(1)}' "$dir/package.json" 2>/dev/null)" || continue
    names+=("$name")
  done
  local total=${#names[@]}
  log "共 $total 个包"
  [ "$total" -gt 0 ] || fail "未收集到任何包名"

  if [ -n "$LIMIT" ]; then
    case "$LIMIT" in
      ''|*[!0-9]*) fail "--limit 需要正整数" ;;
    esac
    names=("${names[@]:0:$LIMIT}")
    log "已应用 --limit：仅处理前 ${#names[@]} 个包"
  fi

  # 2. 临时目录 + 目标目录
  local tmpdir
  tmpdir="$(mktemp -d "$ROOT/.update-tmp.XXXXXX")" || fail "创建临时目录失败"
  local target="$ROOT/vendor-$version"
  local stage="$target/deepseek-ai"

  if [ -e "$target" ]; then
    log "目标目录已存在（$target），先清空重建"
    rm -rf "$target" || fail "清空旧目标目录失败"
  fi
  mkdir -p "$stage" || fail "创建目标目录失败"

  # 3. 逐个解析版本 + 下载 + 校验 + 解压（串行）
  local count=0 shortname pkg_ver tarball integrity expected computed unpackdir
  for name in "${names[@]}"; do
    count=$((count + 1))
    shortname="${name#@deepseek-ai/}"
    pkg_ver="$(resolve_pkg_version "$name" "$version")" \
      || fail "无法解析 $name 的目标版本"
    [ -n "$pkg_ver" ] || fail "无法解析 $name 的目标版本"
    if [ "$pkg_ver" != "$version" ]; then
      log "[$count/${#names[@]}] $name → $shortname（独立版本线：$pkg_ver）"
    else
      log "[$count/${#names[@]}] $name → $shortname"
    fi

    tarball="$(download_pkg "$name" "$pkg_ver" "$tmpdir")" \
      || fail "下载失败：$name@$pkg_ver（已重试 3 次）"
    log "[$name] 下载完成：$tarball"

    integrity="$(fetch_integrity "$name" "$pkg_ver")" \
      || fail "无法获取 dist.integrity：$name@$pkg_ver"
    expected="${integrity#sha512-}"
    computed="$(openssl dgst -sha512 -binary "$tmpdir/$tarball" | openssl base64 -A)"
    if [ -z "$expected" ] || [ "$expected" != "$computed" ]; then
      log "[$name] sha512 校验失败（integrity 不匹配，立即中止）"
      log "  期望：$expected"
      log "  实际：$computed"
      fail "完整性校验不匹配：$name@$pkg_ver"
    fi
    log "[$name] sha512 校验通过"

    # 解压：tgz 内是 package/ 目录，重命名为短名后落到 vendor-<ver>/deepseek-ai/<短名>
    unpackdir="$tmpdir/unpack-$shortname"
    mkdir -p "$unpackdir" || fail "创建解压目录失败"
    if ! tar -xzf "$tmpdir/$tarball" -C "$unpackdir"; then
      fail "解压失败：$name"
    fi
    if [ -d "$unpackdir/package" ]; then
      mv "$unpackdir/package" "$stage/$shortname" || fail "组装失败：$name"
    else
      fail "tgz 内缺少 package/ 目录：$name"
    fi
  done

  log "下载+校验+解压完成：$stage（$(ls -1 "$stage" | wc -l) 个包）"
  rm -rf "$tmpdir"

  # 基本健全性：确认新 vendor 里有 dsh 入口
  if [ ! -f "$stage/dsh/lib/bin.js" ]; then
    if [ -z "$LIMIT" ]; then
      fail "新 vendor 缺少 dsh/lib/bin.js，中止切换"
    fi
    log "警告：新 vendor 缺少 dsh/lib/bin.js（--limit 未包含 dsh，属预期）"
  fi

  # 4. dry-run：到此为止，不切换
  if [ "$dry_run" = "1" ]; then
    log "dry-run 完成：已产出 $target，未切换 vendor-current"
    exit 0
  fi

  # 5. 切换 + 自检 + 失败回滚
  local prev_target=""
  if [ -L "$ROOT/vendor-current" ]; then
    prev_target="$(readlink "$ROOT/vendor-current")"
  fi
  log "切换前 vendor-current 指向：${prev_target:-（无）}"

  ln -sfn "vendor-$version" "$ROOT/vendor-current" || fail "切换符号链接失败"
  log "已切换：vendor-current → vendor-$version"

  log "运行自检：node server/test/smoke.mjs（独立端口 18080/18081/17070）"
  if run_smoke >>"$LOG_FILE" 2>&1; then
    log "自检通过（8/8）"
    log "更新完成：$version（旧版本目录已保留，可手工切回）"
    exit 0
  fi

  log "自检失败，开始回滚"
  if [ -n "$prev_target" ]; then
    ln -sfn "$prev_target" "$ROOT/vendor-current" || fail "回滚失败"
    log "已回滚：vendor-current → $prev_target"
  else
    rm -f "$ROOT/vendor-current"
    log "已回滚：移除 vendor-current（回退到旧路径 vendor/）"
  fi
  if run_smoke >>"$LOG_FILE" 2>&1; then
    log "回滚后自检通过"
  else
    log "警告：回滚后自检仍失败，请人工介入"
  fi
  fail "自检失败，已自动回滚"
}

# ---------------------------------------------------------------- 参数解析

while [ $# -gt 0 ]; do
  case "$1" in
    --check)
      MODE="check"
      shift
      ;;
    --to)
      MODE="update"
      TARGET_VERSION="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --limit)
      LIMIT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "未知参数：$1（见 --help）"
      ;;
  esac
done

if [ -z "$MODE" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    MODE="update"
  else
    usage
    fail "需要 --check 或 --to <版本> 或 --dry-run"
  fi
fi

if [ "$MODE" = "update" ]; then
  # 未显式给 --to 时（如裸 --dry-run），解析为版本序列最新版
  if [ -z "$TARGET_VERSION" ]; then
    init_log
    log "未指定版本，解析版本序列最新版……"
    local line
    line="$(query_check "$(local_version || echo '')")" || fail "查询 npm registry 失败"
    IFS=$'\t' read -r _LATEST MAX_VERSION _ALPHA _NEEDS <<< "$line"
    TARGET_VERSION="$MAX_VERSION"
    log "解析到最新版：$TARGET_VERSION"
  fi
  cmd_update "$TARGET_VERSION" "$DRY_RUN"
else
  cmd_check
fi
