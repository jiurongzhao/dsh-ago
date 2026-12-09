#!/usr/bin/env bash
# =============================================================================
# scripts/prune-versions.sh —— dsh-ago 版本目录清理（平时只留一个版本）
#
# 策略：平时设备上只保留「当前 vendor-current / node-current 指向」的那一份；
#       更新过程中新旧两份短暂并存（下载 / 校验 / 自检 / 回滚窗口期），更新成功后
#       由本脚本把旧版本目录清掉（由 update-vendor.sh / update-node.sh 或人工调用）。
#
# 用法：
#   bash scripts/prune-versions.sh --dry-run          # 只打印将删什么，绝不删（推荐先跑）
#   bash scripts/prune-versions.sh                    # 真的执行清理（默认行为）
#   bash scripts/prune-versions.sh --keep 1           # 除当前版本外，再留 1 个最近的
#   bash scripts/prune-versions.sh --repo DIR --opt DIR   # 覆盖仓库根 / node 安装根（测试用）
#
# 行为要点：
#   * 默认「执行删除」；--dry-run 只打印计划与可回收空间，不做任何 rm。
#   * --keep N：当前指向的版本永远保留；此外按 mtime 倒序再保留 N 个。
#     vendor 组与 node 组各自独立按此规则保留（默认 N=0 = 只留当前）。
#   * 只删两类白名单目录，逐个校验绝对路径前缀：
#       <repo>/vendor               或 <repo>/vendor-<数字开头的版本串>
#       <opt>/node<数字…>           如 /opt/node26、/opt/node24.23.0
#   * 绝不使用通配符 rm；绝不删软链本身；绝不删当前指向；绝不删当前指向的祖先目录。
#
# 硬性安全护栏（任一不满足 → 报错退出，不删任何东西）：
#   1. vendor-current / node-current 必须存在且是符号链接，未断链，目标目录必须存在；
#   2. 当前 vendor 必须含可读的 deepseek-ai/dsh/package.json；
#      当前 node 必须含可执行的 bin/node；
#   3. 候选目录名必须命中白名单正则，直接父目录必须是 <repo> / <opt>，
#      路径中不得含通配符（* ? [）或 .. 段；
#   4. 候选不得是软链、必须是目录、不得等于或包含当前指向；
#   5. 删除逐个执行 `rm -rf -- <绝对路径>`，不拼通配符、不批量展开。
#
# 退出码：0 成功（含 dry-run 与「本就没有可清理目录」）；1 环境/安全校验失败；2 用法错误。
# 环境变量：NODE_PREFIX 覆盖 node 安装根（默认 /opt，与 update-node.sh 一致）。
# 依赖：bash 4+、coreutils（readlink/stat/du/df）、可选 node（仅用于显示版本号）。
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

ROOT="$DEFAULT_ROOT"
OPT_ROOT="${NODE_PREFIX:-/opt}"
DRY_RUN=0
KEEP=0

# ---------------------------------------------------------------- 基础输出
log()  { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }
warn() { printf '[%s] 警告：%s\n' "$(date '+%F %T')" "$*" >&2; }
die()  { printf '[%s] 错误：%s\n' "$(date '+%F %T')" "$*" >&2; exit 1; }
die_usage() { printf '[%s] 用法错误：%s\n' "$(date '+%F %T')" "$*" >&2; usage >&2; exit 2; }

usage() {
  sed -n '2,36p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

# ---------------------------------------------------------------- 大小工具
du_kb() { # $1=路径 → KB（失败输出 0）
  du -sk -- "$1" 2>/dev/null | awk 'NR==1{print $1+0}'
}

fmt_kb() { # $1=KB → 人类可读
  awk -v k="${1:-0}" 'BEGIN{
    if (k < 0) k = 0;
    if (k >= 1048576) printf "%.1fG", k/1048576;
    else if (k >= 1024) printf "%.1fM", k/1024;
    else printf "%dK", k;
  }'
}

# ---------------------------------------------------------------- 参数解析
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --keep)    KEEP="${2:-}"; [ -n "$KEEP" ] || die_usage "--keep 需要一个非负整数"; shift ;;
    --keep=*)  KEEP="${1#*=}" ;;
    --repo)    ROOT="${2:-}"; [ -n "$ROOT" ] || die_usage "--repo 需要目录路径"; shift ;;
    --repo=*)  ROOT="${1#*=}" ;;
    --opt|--prefix) OPT_ROOT="${2:-}"; [ -n "$OPT_ROOT" ] || die_usage "$1 需要目录路径"; shift ;;
    --opt=*|--prefix=*) OPT_ROOT="${1#*=}" ;;
    -h|--help) usage; exit 0 ;;
    *)         die_usage "未知参数：$1（用 --help 查看用法）" ;;
  esac
  shift
done

case "$KEEP" in
  ''|*[!0-9]*) die_usage "--keep 必须是非负整数，收到：$KEEP" ;;
esac

[ -d "$ROOT" ] || die "仓库根不存在：$ROOT"
[ -d "$OPT_ROOT" ] || die "node 安装根不存在：$OPT_ROOT"
ROOT="$(cd "$ROOT" && pwd)" || die "无法进入仓库根：$ROOT"
OPT_ROOT="$(cd "$OPT_ROOT" && pwd)" || die "无法进入 node 安装根：$OPT_ROOT"

VENDOR_LINK="$ROOT/vendor-current"
NODE_LINK="$OPT_ROOT/node-current"

log "仓库根      ：$ROOT"
log "node 安装根 ：$OPT_ROOT"
log "模式        ：$([ "$DRY_RUN" = 1 ] && echo 'dry-run（只打印，不删除）' || echo '执行删除')"
log "保留策略    ：当前指向 + --keep $KEEP（按 mtime 倒序）"

# ================================================================ 护栏 1/2
# 解析当前软链；失败即报错退出（不删任何东西）
check_current_link() { # $1=软链路径 $2=标签 → stdout 输出真实目标
  local link="$1" label="$2" real=""
  if [ ! -e "$link" ] && [ ! -L "$link" ]; then
    die "$label 不存在：$link（拒绝执行：未删除任何东西）"
  fi
  if [ ! -L "$link" ]; then
    die "$label 不是符号链接：$link（拒绝执行：未删除任何东西）"
  fi
  real="$(readlink -f -- "$link" 2>/dev/null || true)"
  if [ -z "$real" ] || [ ! -d "$real" ]; then
    die "$label 断链或目标目录不存在：$link → ${real:-（无法解析）}（拒绝执行：未删除任何东西）"
  fi
  printf '%s\n' "$real"
}

VENDOR_CUR="$(check_current_link "$VENDOR_LINK" 'vendor-current')" || exit 1
NODE_CUR="$(check_current_link "$NODE_LINK" 'node-current')" || exit 1

VENDOR_MARKER="$VENDOR_CUR/deepseek-ai/dsh/package.json"
NODE_BIN="$NODE_CUR/bin/node"
[ -r "$VENDOR_MARKER" ] || die "当前 vendor 缺少可读标记文件：$VENDOR_MARKER（拒绝执行：未删除任何东西）"
if [ ! -f "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  die "当前 node 缺少可执行文件：$NODE_BIN（拒绝执行：未删除任何东西）"
fi
# 容器/沙箱里 [ -x ] 可能被权限仿真层误判为真，这里再核对真实 mode 位：
# 三个权限类里至少要有一个 x 位（八进制 1/3/5/7）。
NODE_BIN_MODE="$(stat -c '%a' -- "$NODE_BIN" 2>/dev/null || echo 0)"
case "$NODE_BIN_MODE" in
  *[1357]*) ;;
  *) die "当前 node 的 bin/node 没有任何可执行位（mode=$NODE_BIN_MODE）：$NODE_BIN（拒绝执行：未删除任何东西）" ;;
esac

pkg_version() { # $1=package.json
  local f="$1" v=""
  if [ -x "$NODE_BIN" ]; then
    v="$("$NODE_BIN" -e 'try{process.stdout.write(String(require(process.argv[1]).version||""))}catch(e){}' "$f" 2>/dev/null || true)"
  fi
  case "$v" in
    [0-9]*) ;;
    *) v="" ;;
  esac
  [ -n "$v" ] || v="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$f" 2>/dev/null | head -1)"
  printf '%s\n' "$v"
}

VENDOR_VER="$(pkg_version "$VENDOR_MARKER")"
NODE_VER="$("$NODE_BIN" --version 2>/dev/null || true)"
[ -n "$NODE_VER" ] || NODE_VER="${NODE_CUR##*/}"

log "当前 vendor ：$VENDOR_LINK → $VENDOR_CUR（dsh ${VENDOR_VER:-未知}）"
log "当前 node   ：$NODE_LINK → $NODE_CUR（${NODE_VER}）"

# ================================================================ 收集候选
# 只把「直接挂在白名单根下、名字命中白名单正则」的目录当候选；
# 当前指向、软链、非目录一律排除（并说明原因）。
REPO_OTHERS=()
OPT_OTHERS=()

collect_repo() {
  local entry name canon
  for entry in "$ROOT"/*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name="${entry##*/}"
    # 白名单：vendor 本身，或 vendor-<数字开头>
    [ "$name" = "vendor" ] || [[ "$name" =~ ^vendor-[0-9][0-9A-Za-z.+-]*$ ]] || continue
    if [ "${entry%/*}" != "$ROOT" ]; then
      warn "跳过（不在白名单根 $ROOT 的直接子级）：$entry"
      continue
    fi
    if [ -L "$entry" ]; then
      warn "跳过（是软链，不删软链）：$entry"
      continue
    fi
    [ -d "$entry" ] || { warn "跳过（不是目录）：$entry"; continue; }
    canon="$(readlink -f -- "$entry" 2>/dev/null || true)"
    if [ "$canon" = "$VENDOR_CUR" ]; then
      log "保留（当前指向）：$entry"
      continue
    fi
    case "$VENDOR_CUR/" in
      "$canon"/*) warn "跳过（是当前指向的祖先，删了会连断软链）：$entry"; continue ;;
    esac
    REPO_OTHERS+=("$entry")
  done
}

collect_opt() {
  local entry name canon
  for entry in "$OPT_ROOT"/*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name="${entry##*/}"
    # 白名单：node<数字>... 例如 node26、node24.23.0；node-current / node-current.prev 天然不匹配
    [[ "$name" =~ ^node[0-9][0-9A-Za-z.+-]*$ ]] || continue
    if [ "${entry%/*}" != "$OPT_ROOT" ]; then
      warn "跳过（不在白名单根 $OPT_ROOT 的直接子级）：$entry"
      continue
    fi
    if [ -L "$entry" ]; then
      warn "跳过（是软链，不删软链）：$entry"
      continue
    fi
    [ -d "$entry" ] || { warn "跳过（不是目录）：$entry"; continue; }
    canon="$(readlink -f -- "$entry" 2>/dev/null || true)"
    if [ "$canon" = "$NODE_CUR" ]; then
      log "保留（当前指向）：$entry"
      continue
    fi
    case "$NODE_CUR/" in
      "$canon"/*) warn "跳过（是当前指向的祖先，删了会连断软链）：$entry"; continue ;;
    esac
    OPT_OTHERS+=("$entry")
  done
}

collect_repo
collect_opt

# ================================================================ 应用 --keep
# 组内按 mtime 倒序：前 KEEP 个保留，其余进入待删列表。
DELETE_PATHS=()
DELETE_GROUPS=()

plan_group() { # $1=组标签（repo|node），其余为候选路径
  local group="$1"; shift
  local total=$# idx=0 p sorted
  if [ "$total" -eq 0 ]; then return 0; fi
  sorted="$(
    for p in "$@"; do
      printf '%s\t%s\n' "$(stat -c '%Y' -- "$p" 2>/dev/null || echo 0)" "$p"
    done | sort -rn | cut -f2-
  )"
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    idx=$((idx + 1))
    if [ "$idx" -le "$KEEP" ]; then
      log "保留（--keep $KEEP 内，mtime 倒序第 $idx 个）：$p"
    else
      DELETE_PATHS+=("$p")
      DELETE_GROUPS+=("$group")
    fi
  done <<< "$sorted"
}

if [ "${#REPO_OTHERS[@]}" -gt 0 ]; then plan_group repo "${REPO_OTHERS[@]}"; fi
if [ "${#OPT_OTHERS[@]}" -gt 0 ]; then plan_group node "${OPT_OTHERS[@]}"; fi

# ================================================================ 护栏 3/4
# 删除前对每条路径做最终复核（纵深防御），返回规范化路径。
validate_delete_path() { # $1=路径 $2=白名单根 $3=组标签 $4=当前目标
  local p="$1" wroot="$2" group="$3" cur="$4" base parent canon
  case "$p" in
    /*) ;;
    *) warn "拒绝（非绝对路径）：$p"; return 1 ;;
  esac
  [ "$p" != "/" ] || { warn "拒绝（根目录）：$p"; return 1; }
  case "$p" in
    *'*'*|*'?'*|*'['*|*..*) warn "拒绝（含通配符或 .. 段）：$p"; return 1 ;;
  esac
  if [[ "$p" == *$'\n'* ]]; then warn "拒绝（含换行符）：$p"; return 1; fi
  parent="${p%/*}"; [ -n "$parent" ] || parent="/"
  [ "$parent" = "$wroot" ] || { warn "拒绝（直接父目录不是 $wroot）：$p"; return 1; }
  base="${p##*/}"
  if [ "$group" = "repo" ]; then
    if [ "$base" != "vendor" ] && ! [[ "$base" =~ ^vendor-[0-9][0-9A-Za-z.+-]*$ ]]; then
      warn "拒绝（目录名不在 vendor 白名单）：$p"; return 1
    fi
  elif [ "$group" = "node" ]; then
    if ! [[ "$base" =~ ^node[0-9][0-9A-Za-z.+-]*$ ]]; then
      warn "拒绝（目录名不在 node 白名单）：$p"; return 1
    fi
  else
    warn "拒绝（未知组）：$p"; return 1
  fi
  [ ! -L "$p" ] || { warn "拒绝（是软链）：$p"; return 1; }
  [ -d "$p" ] || { warn "拒绝（不是目录）：$p"; return 1; }
  canon="$(readlink -f -- "$p" 2>/dev/null || true)"
  [ -n "$canon" ] || { warn "拒绝（无法解析真实路径）：$p"; return 1; }
  [ "$canon" != "$cur" ] || { warn "拒绝（就是当前指向）：$p"; return 1; }
  case "$cur/" in
    "$canon"/*) warn "拒绝（是当前指向的祖先）：$p"; return 1 ;;
  esac
  printf '%s\n' "$canon"
}

VALID_PATHS=()
VALID_GROUPS=()
VALID_KB=()
TOTAL_KB=0
i=0
while [ "$i" -lt "${#DELETE_PATHS[@]}" ]; do
  p="${DELETE_PATHS[$i]}"
  group="${DELETE_GROUPS[$i]}"
  if [ "$group" = "repo" ]; then wroot="$ROOT"; cur="$VENDOR_CUR"; else wroot="$OPT_ROOT"; cur="$NODE_CUR"; fi
  if canon="$(validate_delete_path "$p" "$wroot" "$group" "$cur")"; then
    kb="$(du_kb "$canon")"
    VALID_PATHS+=("$canon")
    VALID_GROUPS+=("$group")
    VALID_KB+=("$kb")
    TOTAL_KB=$((TOTAL_KB + kb))
  else
    warn "已从待删列表中剔除：$p"
  fi
  i=$((i + 1))
done

# ================================================================ 输出计划
echo
echo "==================== 清理计划 ===================="
printf '  当前 vendor  : %s\n' "$VENDOR_CUR"
printf '  当前 node    : %s\n' "$NODE_CUR"
printf '  保留策略     : 当前指向 + %s 个（组内按 mtime 倒序）\n' "$KEEP"
if [ "${#VALID_PATHS[@]}" -eq 0 ]; then
  echo "  待删目录     : 无（已是最简状态）"
else
  printf '  待删目录     : %s 个\n' "${#VALID_PATHS[@]}"
  i=0
  while [ "$i" -lt "${#VALID_PATHS[@]}" ]; do
    printf '    - %-8s %s  [%s]\n' "$(fmt_kb "${VALID_KB[$i]}")" "${VALID_PATHS[$i]}" "${VALID_GROUPS[$i]}"
    i=$((i + 1))
  done
  printf '  预计回收     : %s（%s KB）\n' "$(fmt_kb "$TOTAL_KB")" "$TOTAL_KB"
fi
echo "=================================================="

if [ "${#VALID_PATHS[@]}" -eq 0 ]; then
  log "无需清理：只有当前版本存在"
  exit 0
fi

# ================================================================ 执行 / dry-run
# 记录涉及的文件系统可用空间（按设备号去重）用于前后对比
declare -A DF_ANCHOR=() DF_BEFORE=()
snapshot_avail() { # $1=锚点路径
  local dev avail
  dev="$(stat -c '%d' -- "$1" 2>/dev/null || true)"
  [ -n "$dev" ] || return 0
  [ -n "${DF_BEFORE[$dev]:-}" ] && return 0
  avail="$(df -Pk -- "$1" 2>/dev/null | awk 'NR==2{print $4}')"
  [ -n "$avail" ] || return 0
  DF_ANCHOR["$dev"]="$1"
  DF_BEFORE["$dev"]="$avail"
}
snapshot_avail "$ROOT"
snapshot_avail "$OPT_ROOT"

if [ "$DRY_RUN" = 1 ]; then
  echo
  log "--dry-run：以上 ${#VALID_PATHS[@]} 个目录均未删除（本脚本 dry-run 下不做任何 rm）"
  log "dry-run 结论：执行清理可回收约 $(fmt_kb "$TOTAL_KB")"
  exit 0
fi

DELETED_KB=0
FAILED=0
i=0
while [ "$i" -lt "${#VALID_PATHS[@]}" ]; do
  p="${VALID_PATHS[$i]}"
  kb="${VALID_KB[$i]}"
  log "删除：$p（$(fmt_kb "$kb")）"
  if rm -rf -- "$p"; then
    DELETED_KB=$((DELETED_KB + kb))
  else
    warn "删除失败（保留现场）：$p"
    FAILED=1
  fi
  i=$((i + 1))
done

echo
log "已删除 ${#VALID_PATHS[@]} 个目录，du 实测回收 $(fmt_kb "$DELETED_KB")"
echo "  文件系统可用空间（df 前后对比）："
for dev in "${!DF_BEFORE[@]}"; do
  anchor="${DF_ANCHOR[$dev]}"
  after="$(df -Pk -- "$anchor" 2>/dev/null | awk 'NR==2{print $4}')"
  [ -n "$after" ] || continue
  before="${DF_BEFORE[$dev]}"
  delta=$((after - before))
  printf '    %-24s %s → %s（实测回收 %s）\n' "$anchor" "$(fmt_kb "$before")" "$(fmt_kb "$after")" "$(fmt_kb "$delta")"
done

log "剩余 vendor 组：$(ls -d "$ROOT"/vendor "$ROOT"/vendor-[0-9]* 2>/dev/null | tr '\n' ' ')"
log "剩余 node 组  ：$(ls -d "$OPT_ROOT"/node[0-9]* 2>/dev/null | tr '\n' ' ')"

[ "$FAILED" = 0 ] || { warn "有目录删除失败，请检查权限"; exit 1; }
log "清理完成：当前版本 $(basename "$VENDOR_CUR") / $(basename "$NODE_CUR") 已保留"
exit 0
