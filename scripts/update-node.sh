#!/usr/bin/env bash
# =============================================================================
# scripts/update-node.sh —— 把 node 纳入 dsh-ago 的「成对更新」管线（node 侧）
#
# 为什么需要它：
#   dsh 的 package.json 带 engines.node 约束（本仓库 vendor 的 dsh 0.2.3-alpha.3 为
#   `^24.22.3 || >=26.13.1`）。升级 vendor（scripts/update-vendor.sh）后当前 node 可能
#   不再满足要求，因此 node 与 vendor 必须成对更新；server/ 的 node-pty 是原生模块
#   (.node)，换 node 后必须保证有对应 ABI 的二进制可用。
#
# 子命令：
#   --check              输出「当前 node 版本 / dsh engines 要求 / 官方最新版本」三元组
#   --status             列出已装 node、ABI、软链、pty.node 指纹与跨版本自检
#   --auto [--apply]     读 dsh engines，自动挑「满足条件且 >= 当前」的最新官方版本
#   --node <ver>         下载 linux-<arch> tar.xz → 校验 sha256 → 解压到 $OPT/node<major>
#                        已存在则跳过（绝不覆盖）
#   --fetch <ver>        只下载 + 校验 sha256（可加 --extract-to <dir> 顺带解压验证）
#   --switch <ver>       把 $OPT/node-current 软链切到 $OPT/node<major>；
#                        切换前查目标 ABI，优先用 server/prebuilt/pty-<abi>.node，
#                        没有则现场重编；两者都失败 → 拒绝切换并回滚 pty.node
#   --rollback           切回上一次切换前的版本（读 $OPT/node-current.prev）
#   --rebuild [<ver>]    在 server/ 下用 npm_config_nodedir=/opt/node<ver> 重编 node-pty
#   --help
#
# 全程中文日志（写到 stderr，stdout 只留可被捕获的结果）；任何失败都以非零码退出。
# 默认不写仓库内文件（日志走 stderr，可自行 tee）。
#
# 环境变量覆盖：
#   NODE_MIRROR   镜像基址（默认清华 TUNA 的 nodejs-release）
#   NODE_PREFIX   安装根目录（默认 /opt）
#   NODE_CACHE    缓存与暂存目录（默认 $NODE_PREFIX/.node-cache）
#   DSH_PKG_JSON  dsh 包 package.json 路径（默认先找仓库 vendor/，再找 dsh-real）
#   NODE_ARCH     覆盖架构（默认由 uname -m 推断：aarch64→arm64，x86_64→x64）
#
# 实测环境注意事项（本机 = Android 10 / arm64 云手机的 Cortex 容器）：
#   1) curl -o <绝对路径> 会被容器钩子吞掉（返回 200 但文件不存在），
#      所以本脚本一律用 shell 重定向 `curl ... > 文件` 落盘，并校验文件非空。
#   2) bash -c 里直接 `&` 起的后台进程会随调用结束被杀；起服务请在同一次调用完成或 nohup。
#   3) node-pty 1.1.0 基于 node-addon-api（N-API），实测同一份 pty.node 在 ABI 137/147
#      下都能 require；脚本仍按 ABI 管理，以便将来换成 NAN 类模块时不会静默失败。
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SERVER_DIR="$REPO_ROOT/server"
PREBUILT_DIR="$SERVER_DIR/prebuilt"
PTY_NODE_FILE="$SERVER_DIR/node_modules/node-pty/build/Release/pty.node"

OPT_ROOT="${NODE_PREFIX:-/opt}"
CURRENT_LINK="$OPT_ROOT/node-current"
PREV_FILE="$OPT_ROOT/node-current.prev"
CACHE_DIR="${NODE_CACHE:-$OPT_ROOT/.node-cache}"
MIRROR="${NODE_MIRROR:-https://mirrors.tuna.tsinghua.edu.cn/nodejs-release}"

# cron/init 里 PATH 可能不含 coreutils，显式兜底。
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH}"

DO_APPLY=0
STASH_PREBUILT=1
EXTRACT_TO=""
RECORD_PREV=1

# ---------------------------------------------------------------- 日志（全部走 stderr）
if [ -t 1 ]; then C_RESET=$'\033[0m'; C_INFO=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'
else C_RESET=""; C_INFO=""; C_WARN=""; C_ERR=""; fi
ts() { date '+%Y-%m-%d %H:%M:%S'; }
info() { printf '%s[info ]%s %s %s\n' "$C_INFO" "$C_RESET" "$(ts)" "$*" >&2; }
warn() { printf '%s[warn ]%s %s %s\n' "$C_WARN" "$C_RESET" "$(ts)" "$*" >&2; }
error(){ printf '%s[error]%s %s %s\n' "$C_ERR" "$C_RESET" "$(ts)" "$*" >&2; }
die()  { error "$*"; exit 1; }

need_cmd() { command -v "$1" >/dev/null 2>&1 || die "缺少命令 $1（请先安装）"; }
# 用 python3 做版本比较/范围匹配/JSON 解析：比纯 bash 可靠，且本机必装。
need_cmd python3
need_cmd curl
need_cmd tar
need_cmd sha256sum
need_cmd awk
need_cmd ln
need_cmd readlink

# ---------------------------------------------------------------- 架构
detect_arch() {
  if [ -n "${NODE_ARCH:-}" ]; then echo "$NODE_ARCH"; return; fi
  case "$(uname -m)" in
    aarch64|arm64) echo arm64 ;;
    x86_64|amd64)  echo x64 ;;
    armv7l|armv8l) echo armv7l ;;
    *) echo unsupported ;;
  esac
}
ARCH="$(detect_arch)"
TARBALL_SUFFIX="linux-$ARCH.tar.xz"

# ---------------------------------------------------------------- 版本工具（python3 内联）
ver_cmp() { # A B → -1 / 0 / 1
  python3 -c '
import sys
def key(s):
    s = s.strip().lstrip("vV").split("-")[0].split("+")[0]
    p = [int(x) if x.isdigit() else 0 for x in s.split(".")]
    return (p + [0, 0, 0])[:3]
a, b = key(sys.argv[1]), key(sys.argv[2])
print((a > b) - (a < b))
' "$1" "$2"
}

ver_satisfies() { # <version> <range>，支持 ^ ~ >= <= > < = 与 || 
  python3 -c '
import sys
def key(s):
    s = s.strip().lstrip("vV").split("-")[0].split("+")[0]
    p = [int(x) if x.isdigit() else 0 for x in s.split(".")]
    return (p + [0, 0, 0])[:3]
def cmp(a, b):
    ka, kb = key(a), key(b)
    return (ka > kb) - (ka < kb)
def clause(v, c):
    c = c.strip()
    if not c: return False
    if c in ("*", "x", "X"): return True
    if c.startswith("^"):
        b = c[1:]; kb = key(b)
        if kb[0] > 0: return cmp(v, b) >= 0 and key(v)[0] == kb[0]
        if kb[1] > 0: return cmp(v, b) >= 0 and key(v)[:2] == kb[:2]
        return cmp(v, b) == 0
    if c.startswith("~"):
        b = c[1:]; return cmp(v, b) >= 0 and key(v)[:2] == key(b)[:2]
    for op, fn in ((">=", lambda x: x >= 0), ("<=", lambda x: x <= 0),
                   (">", lambda x: x > 0), ("<", lambda x: x < 0), ("=", lambda x: x == 0)):
        if c.startswith(op): return fn(cmp(v, c[len(op):]))
    return cmp(v, c) == 0
v = sys.argv[1]; r = sys.argv[2]
sys.exit(0 if any(clause(v, c) for c in r.split("||")) else 1)
' "$1" "$2"
}

# ---------------------------------------------------------------- dsh engines 来源
dsh_pkg_json() {
  if [ -n "${DSH_PKG_JSON:-}" ] && [ -f "$DSH_PKG_JSON" ]; then echo "$DSH_PKG_JSON"; return 0; fi
  local p
  for p in \
    "$REPO_ROOT/vendor/deepseek-ai/dsh/package.json" \
    "/home/sfghhb/work/dsh-real/node_modules/@deepseek-ai/dsh/package.json"
  do
    [ -f "$p" ] && { echo "$p"; return 0; }
  done
  return 1
}
dsh_engines() { # 输出两行：<dsh 版本> / <engines.node>
  local pj
  pj="$(dsh_pkg_json)" || return 1
  python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
print(d.get("version", "?"))
print((d.get("engines") or {}).get("node", "?"))
' "$pj"
}

# ---------------------------------------------------------------- 网络与下载
# 必须用重定向落盘：本机 curl -o <绝对路径> 返回 200 但写不出文件（实测）。
fetch_url() { # url dest timeout
  local url="$1" dest="$2" t="${3:-300}"
  mkdir -p "$(dirname "$dest")" || return 1
  rm -f "$dest"
  if ! curl -fsSL --max-time "$t" "$url" > "$dest"; then
    error "下载失败：$url"; rm -f "$dest"; return 1
  fi
  if [ ! -s "$dest" ]; then
    error "下载结果为空：$url（本机 curl -o 直写绝对路径会被容器钩子吞掉，务必用重定向）"
    rm -f "$dest"; return 1
  fi
  return 0
}

official_index() { # 回显 index.json 路径（1 小时缓存）
  local idx="$CACHE_DIR/index.json" now mtime
  if [ -f "$idx" ]; then
    now="$(date +%s)"; mtime="$(stat -c %Y "$idx" 2>/dev/null || echo 0)"
    if [ $((now - mtime)) -lt 3600 ]; then echo "$idx"; return 0; fi
  fi
  fetch_url "$MIRROR/index.json" "$idx" 60 || return 1
  echo "$idx"
}
official_latest() { # 输出两行：最新正式版 / 最新 LTS（都排除 alpha/beta/rc/nightly 预发布）
  local idx
  idx="$(official_index)" || return 1
  python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
def key(s):
    p = [int(x) if x.isdigit() else 0 for x in s.lstrip("vV").split(".")]
    return (p + [0, 0, 0])[:3]
def stable(v):
    return isinstance(v, str) and "-" not in v
vers = [v["version"] for v in d if isinstance(v, dict) and stable(v.get("version"))]
lts  = [(v["version"], v["lts"]) for v in d
        if isinstance(v, dict) and stable(v.get("version")) and isinstance(v.get("lts"), str)]
print(max(vers, key=key) if vers else "")
print(max(lts, key=lambda t: key(t[0]))[0] if lts else "")
' "$idx"
}

# ---------------------------------------------------------------- node 现状
node_major_of() { echo "${1#v}" | cut -d. -f1; }
installed_node_bin() { # <ver> → 可执行路径
  local major bin
  major="$(node_major_of "$1")"; bin="$OPT_ROOT/node$major/bin/node"
  [ -x "$bin" ] && echo "$bin"
}
current_node_bin() { if [ -x "$CURRENT_LINK/bin/node" ]; then echo "$CURRENT_LINK/bin/node"; else command -v node; fi; }
node_ver_of() { "$1" -v 2>/dev/null | tr -d '\r'; }
abi_of()      { "$1" -p 'process.versions.modules' 2>/dev/null; }
# N-API（node-addon-api）模块跨 NODE_MODULE_VERSION 也能加载；node-pty 1.1.0 属于这类。
is_napi_module() { [ -f "$1" ] && LC_ALL=C grep -aq 'Napi' "$1"; }

# ---------------------------------------------------------------- 下载 / 安装
verify_sha256() { # tarball shasums filename
  local tarball="$1" shasums="$2" fname="$3" expect actual
  expect="$(awk -v f="$fname" '$2 == f { print $1 }' "$shasums" | head -1)"
  [ -n "$expect" ] || { error "SHASUMS256.txt 中没有 $fname 的记录"; return 1; }
  actual="$(sha256sum "$tarball" | awk '{ print $1 }')"
  if [ "$expect" != "$actual" ]; then
    error "sha256 校验失败：$fname"
    error "  期望 $expect"
    error "  实际 $actual"
    return 1
  fi
  info "sha256 校验通过：$fname（$actual）"
}

do_extract() { # tarball dest_dir
  local tarball="$1" dest="$2"
  mkdir -p "$dest" || return 1
  tar -xJf "$tarball" -C "$dest" --strip-components=1 || { error "解压失败：$tarball"; return 1; }
  [ -x "$dest/bin/node" ] || { error "解压后缺少 bin/node：$dest"; return 1; }
}

do_fetch() { # ver [extract_dir] → stdout 输出 tarball 路径
  local ver="${1#v}" extract_dir="${2:-}"
  local fname="node-v$ver-$TARBALL_SUFFIX"
  local tarball="$CACHE_DIR/$fname"
  local shasums="$CACHE_DIR/SHASUMS256-$ver.txt"
  info "下载 node v$ver（$ARCH）← $MIRROR"
  fetch_url "$MIRROR/v$ver/$fname" "$tarball" 1800 || return 1
  info "已下载 $(du -h "$tarball" | awk '{print $1}') → $tarball"
  fetch_url "$MIRROR/v$ver/SHASUMS256.txt" "$shasums" 120 || return 1
  verify_sha256 "$tarball" "$shasums" "$fname" || return 1
  if [ -n "$extract_dir" ]; then
    info "解压到 $extract_dir（仅验证，不动 $OPT_ROOT）"
    do_extract "$tarball" "$extract_dir" || return 1
    info "解压后：$("$extract_dir/bin/node" -v) ABI=$("$extract_dir/bin/node" -p 'process.versions.modules')"
  fi
  echo "$tarball"
}

do_install_node() { # ver
  local ver="${1#v}" major dest tarball stage
  major="$(node_major_of "$ver")"
  dest="$OPT_ROOT/node$major"
  if [ -e "$dest" ]; then
    if [ -x "$dest/bin/node" ]; then
      info "已存在 $dest（$("$dest/bin/node" -v)），跳过下载与解压（不覆盖）"
      return 0
    fi
    error "$dest 已存在但不是可用的 node 安装（缺 bin/node）；为安全起见本脚本不覆盖"
    error "确认要重装请人工移走：mv $dest ${dest}.broken-\$(date +%s)"
    return 1
  fi
  tarball="$(do_fetch "$ver")" || return 1
  [ -f "$tarball" ] || { error "下载未产出文件"; return 1; }
  stage="$CACHE_DIR/stage-$ver"
  rm -rf "$stage"
  info "解压到暂存目录 $stage"
  do_extract "$tarball" "$stage" || return 1
  "$stage/bin/node" -v >/dev/null 2>&1 || { error "暂存目录里的 node 不能运行"; return 1; }
  mkdir -p "$OPT_ROOT" || return 1
  mv "$stage" "$dest" || { error "移动 $stage → $dest 失败"; return 1; }
  info "安装完成：$dest（$("$dest/bin/node" -v) ABI=$("$dest/bin/node" -p 'process.versions.modules')）"
}

# ---------------------------------------------------------------- 原生模块（成对更新的关键）
stage_pty_for_abi() { # abi → 0 已就绪 / 2 需要用现场重编
  local abi="$1" prebuilt="$PREBUILT_DIR/pty-$abi.node"
  if [ -f "$prebuilt" ]; then
    info "使用预置原生模块：$prebuilt"
    mkdir -p "$(dirname "$PTY_NODE_FILE")" || return 1
    cp "$prebuilt" "$PTY_NODE_FILE" || { error "复制 $prebuilt → $PTY_NODE_FILE 失败"; return 1; }
    return 0
  fi
  warn "没有预置 $prebuilt，需要现场重编 node-pty（ABI=$abi）"
  return 2
}

verify_pty_load() { # node_bin
  "$1" -e "require('$SERVER_DIR/node_modules/node-pty');" >/dev/null 2>&1
}

do_rebuild() { # ver
  local ver="${1#v}" major node_bin npm_bin abi
  major="$(node_major_of "$ver")"
  node_bin="$OPT_ROOT/node$major/bin/node"
  npm_bin="$OPT_ROOT/node$major/bin/npm"
  [ -x "$node_bin" ] || { error "找不到 $node_bin，无法重编"; return 1; }
  [ -x "$npm_bin" ]  || { error "找不到 $npm_bin，无法重编"; return 1; }
  abi="$(abi_of "$node_bin")"
  info "在 $SERVER_DIR 用 node v$ver（ABI=$abi）重编原生模块 node-pty"
  info "命令：npm_config_nodedir=$OPT_ROOT/node$major $npm_bin install --foreground-scripts"
  if ! ( cd "$SERVER_DIR" && npm_config_nodedir="$OPT_ROOT/node$major" timeout 900 "$npm_bin" install --foreground-scripts ); then
    error "npm install 失败（node v$ver）"; return 1
  fi
  if [ ! -f "$PTY_NODE_FILE" ]; then
    warn "npm install 后未见 $PTY_NODE_FILE，追加 npm rebuild node-pty"
    if ! ( cd "$SERVER_DIR" && npm_config_nodedir="$OPT_ROOT/node$major" timeout 900 "$npm_bin" rebuild node-pty --foreground-scripts ); then
      error "npm rebuild node-pty 失败（node v$ver）"; return 1
    fi
  fi
  [ -f "$PTY_NODE_FILE" ] || { error "重编后仍没有 $PTY_NODE_FILE"; return 1; }
  verify_pty_load "$node_bin" || {
    error "重编后的 node-pty 在 node v$ver 下无法 require（ABI=$abi）"; return 1; }
  info "重编成功：$(ls -l "$PTY_NODE_FILE" | awk '{print $5}') 字节，require 自检通过"
  info "pty.node sha256=$(sha256sum "$PTY_NODE_FILE" | awk '{print $1}')"
  if [ "$STASH_PREBUILT" = 1 ]; then
    if mkdir -p "$PREBUILT_DIR" && cp "$PTY_NODE_FILE" "$PREBUILT_DIR/pty-$abi.node"; then
      info "已预置到 $PREBUILT_DIR/pty-$abi.node（供下次切换免编译）"
    else
      warn "复制到 $PREBUILT_DIR 失败（不致命）"
    fi
  fi
}

# ---------------------------------------------------------------- 切换
do_switch() { # ver
  local req="${1#v}" major dest abi prev_ver="" status pty_ok=0 backup
  major="$(node_major_of "$req")"
  dest="$OPT_ROOT/node$major"
  [ -x "$dest/bin/node" ] || die "目标不存在或不可执行：$dest/bin/node（先跑 --node $req）"
  abi="$(abi_of "$dest/bin/node")"
  info "切换目标：$dest（$("$dest/bin/node" -v)，ABI=$abi）"

  if [ "$RECORD_PREV" = 1 ] && [ -x "$CURRENT_LINK/bin/node" ]; then
    prev_ver="$(node_ver_of "$CURRENT_LINK/bin/node")"
    mkdir -p "$(dirname "$PREV_FILE")" && echo "$prev_ver" > "$PREV_FILE" \
      && info "已记录回滚点：$prev_ver（$PREV_FILE）"
  fi

  backup="$CACHE_DIR/pty.node.$(date +%s).bak"
  if [ -f "$PTY_NODE_FILE" ]; then
    mkdir -p "$CACHE_DIR"
    cp "$PTY_NODE_FILE" "$backup" || die "备份现有 pty.node 失败，拒绝切换"
    info "已备份现有 pty.node → $backup"
  fi

  if stage_pty_for_abi "$abi"; then
    pty_ok=1
  else
    status=$?
    if [ "$status" = 2 ] && do_rebuild "$req"; then pty_ok=1; fi
  fi

  if [ "$pty_ok" != 1 ] || ! verify_pty_load "$dest/bin/node"; then
    error "原生模块准备失败（ABI=$abi）：拒绝切换，回滚 pty.node"
    if [ -f "$backup" ]; then
      cp "$backup" "$PTY_NODE_FILE" && warn "已回滚 pty.node（$backup）"
    fi
    if [ -f "$PTY_NODE_FILE" ] && is_napi_module "$PTY_NODE_FILE"; then
      warn "提示：现有 pty.node 是 N-API 模块（理论上跨 NODE_MODULE_VERSION 可用），本次仍按“不可用”处理"
    fi
    return 1
  fi

  local tmp_link="$CURRENT_LINK.tmp.$$"
  ln -sfn "$dest" "$tmp_link" || die "创建临时软链失败"
  if ! mv -T "$tmp_link" "$CURRENT_LINK" 2>/dev/null; then
    rm -f "$tmp_link"
    ln -sfn "$dest" "$CURRENT_LINK" || die "更新软链失败"
  fi
  info "已切换：$CURRENT_LINK → $dest（$(node_ver_of "$CURRENT_LINK/bin/node")，ABI=$(abi_of "$CURRENT_LINK/bin/node")）"
  info "重启服务后生效：$CURRENT_LINK/bin/node $SERVER_DIR/start.js"
  # 平时只保留当前版本：切换成功后清理旧 node 目录（KEEP_OLD=1 可保留回滚点）。
  if [ "${KEEP_OLD:-0}" = "1" ]; then
    info "KEEP_OLD=1：保留旧 node 版本${prev_ver:+（$prev_ver）}"
  else
    local pruner="$REPO_ROOT/scripts/prune-versions.sh"
    if [ -f "$pruner" ]; then
      info "自动清理旧版本（bash scripts/prune-versions.sh）"
      bash "$pruner" >/dev/null 2>&1 && info "旧 node 版本已清理" \
        || warn "自动清理失败（不影响切换结果），可手动运行 scripts/prune-versions.sh"
    fi
  fi
  return 0
}

# ---------------------------------------------------------------- 子命令
cmd_check() {
  local cur_bin cur_ver cur_abi eng req_ver req_range src latest_out latest lts
  echo "==================== node / dsh engines / 官方最新 ===================="
  cur_bin="$(current_node_bin)"
  if [ -n "$cur_bin" ] && [ -x "$cur_bin" ]; then
    cur_ver="$(node_ver_of "$cur_bin")"
    cur_abi="$(abi_of "$cur_bin")"
    echo "当前 node      : $cur_ver   (ABI $cur_abi)"
    echo "                 路径 $cur_bin"
  else
    echo "当前 node      : 未找到"; cur_ver=""
  fi
  if [ -x "$CURRENT_LINK/bin/node" ]; then
    echo "                 软链 $(readlink -f "$CURRENT_LINK" 2>/dev/null || echo "$CURRENT_LINK")"
  else
    echo "                 软链 $CURRENT_LINK 不存在（App/脚本应统一改用它）"
  fi
  if eng="$(dsh_engines)"; then
    req_ver="$(echo "$eng" | sed -n 1p)"
    req_range="$(echo "$eng" | sed -n 2p)"
    src="$(dsh_pkg_json)"
  else
    req_ver="unknown"; req_range="unknown"; src="(找不到 dsh package.json)"
  fi
  echo "dsh engines    : $req_range"
  echo "                 dsh 版本 $req_ver"
  echo "                 来源 $src"
  if latest_out="$(official_latest 2>/dev/null)" && [ -n "$latest_out" ]; then
    latest="$(echo "$latest_out" | sed -n 1p)"; lts="$(echo "$latest_out" | sed -n 2p)"
    echo "官方最新        : $latest${lts:+   (最新 LTS $lts)}   镜像 $MIRROR"
  else
    echo "官方最新        : 获取失败（镜像 $MIRROR 不可达）"
    latest=""
  fi
  if [ -n "$cur_ver" ] && [ "$req_range" != unknown ]; then
    if ver_satisfies "$cur_ver" "$req_range"; then
      echo "结论           : 当前 node $cur_ver 满足 engines"
    else
      echo "结论           : 当前 node $cur_ver **不满足** engines → 必须成对更新 node"
    fi
    if [ -n "${latest:-}" ]; then
      if ver_satisfies "$latest" "$req_range"; then
        echo "                 官方最新 $latest 满足 engines"
      else
        echo "                 官方最新 $latest 不满足 engines（需另选版本）"
      fi
    fi
  fi
  echo "====================================================================="
}

cmd_status() {
  local d b
  echo "安装根目录   : $OPT_ROOT"
  echo "软链         : $CURRENT_LINK → $(readlink "$CURRENT_LINK" 2>/dev/null || echo '(无)')"
  echo "回滚点       : $(cat "$PREV_FILE" 2>/dev/null || echo '(未记录)')"
  echo "缓存目录     : $CACHE_DIR"
  echo "已安装 node："
  for d in "$OPT_ROOT"/node[0-9]*; do
    [ -x "$d/bin/node" ] || continue
    printf '  %-22s %-12s ABI=%s\n' "$d" "$("$d/bin/node" -v)" "$(abi_of "$d/bin/node")"
  done
  if [ -f "$PTY_NODE_FILE" ]; then
    echo "pty.node     : $(ls -l "$PTY_NODE_FILE" | awk '{print $5}') 字节 sha256=$(sha256sum "$PTY_NODE_FILE" | awk '{print $1}')"
    is_napi_module "$PTY_NODE_FILE" && echo "             : N-API 模块（跨 NODE_MODULE_VERSION 兼容）"
    for b in "$OPT_ROOT"/node[0-9]*/bin/node; do
      [ -x "$b" ] || continue
      if verify_pty_load "$b"; then printf '  pty 自检 %-10s ABI=%-4s OK\n' "$("$b" -v)" "$(abi_of "$b")"
      else printf '  pty 自检 %-10s ABI=%-4s 失败\n' "$("$b" -v)" "$(abi_of "$b")"; fi
    done
  else
    echo "pty.node     : 缺失（$PTY_NODE_FILE）"
  fi
  echo "预置原生模块 :"
  if [ -d "$PREBUILT_DIR" ]; then
    for b in "$PREBUILT_DIR"/*.node; do
      [ -f "$b" ] || continue
      printf '  %s  %s 字节 sha256=%s\n' "$(basename "$b")" "$(ls -l "$b" | awk '{print $5}')" "$(sha256sum "$b" | awk '{print $1}')"
    done
  else
    echo "  （无 $PREBUILT_DIR）"
  fi
  echo "架构         : $ARCH（tar.xz 后缀 $TARBALL_SUFFIX）"
}

cmd_auto() {
  local eng req_range cur_ver idx best pick
  eng="$(dsh_engines)" || die "找不到 dsh package.json，无法自动选择（可用 DSH_PKG_JSON 指定）"
  req_range="$(echo "$eng" | sed -n 2p)"
  cur_ver="$(node_ver_of "$(current_node_bin)")"
  info "dsh engines：$req_range（dsh $(echo "$eng" | sed -n 1p)）；当前 node $cur_ver"
  idx="$(official_index)" || die "无法获取官方版本列表（$MIRROR/index.json）"
  best="$(python3 -c '
import json, sys
def key(s):
    p = [int(x) if x.isdigit() else 0 for x in s.lstrip("vV").split(".")]
    return (p + [0, 0, 0])[:3]
d = json.load(open(sys.argv[1]))
vs = sorted({v["version"] for v in d if isinstance(v, dict)
             and isinstance(v.get("version"), str) and "-" not in v["version"]}, key=key)
print(vs[-1] if vs else "")
' "$idx")"
  pick="$(python3 - "$idx" "$req_range" "$cur_ver" <<'PY'
import json, sys
def key(s):
    p = [int(x) if x.isdigit() else 0 for x in s.lstrip("vV").split(".")]
    return (p + [0, 0, 0])[:3]
def cmp(a, b):
    ka, kb = key(a), key(b); return (ka > kb) - (ka < kb)
def clause(v, c):
    c = c.strip()
    if not c: return False
    if c.startswith("^"):
        b = c[1:]; kb = key(b)
        if kb[0] > 0: return cmp(v, b) >= 0 and key(v)[0] == kb[0]
        if kb[1] > 0: return cmp(v, b) >= 0 and key(v)[:2] == kb[:2]
        return cmp(v, b) == 0
    if c.startswith("~"):
        b = c[1:]; return cmp(v, b) >= 0 and key(v)[:2] == key(b)[:2]
    for op, fn in ((">=", lambda x: x >= 0), ("<=", lambda x: x <= 0),
                   (">", lambda x: x > 0), ("<", lambda x: x < 0), ("=", lambda x: x == 0)):
        if c.startswith(op): return fn(cmp(v, c[len(op):]))
    return cmp(v, c) == 0
d = json.load(open(sys.argv[1])); r = sys.argv[2]; cur = sys.argv[3].lstrip("v")
vs = sorted({v["version"] for v in d if isinstance(v, dict)
                and isinstance(v.get("version"), str) and "-" not in v["version"]}, key=key)
ok = [v for v in vs if any(clause(v, c) for c in r.split("||"))]
ok = [v for v in ok if not cur or cmp(v, cur) >= 0]
print(ok[-1] if ok else "")
PY
)"
  [ -n "$best" ] || die "无法解析官方版本列表"
  if [ -z "$pick" ]; then
    warn "找不到「满足 engines 且 >= 当前（$cur_ver）」的官方版本"
    if ver_satisfies "$cur_ver" "$req_range"; then info "当前 node $cur_ver 本身满足 engines"; fi
    return 1
  fi
  info "自动选择：$pick（官方最新 $best）"
  if [ "$(ver_cmp "$pick" "$cur_ver")" = 0 ]; then
    info "当前 node $cur_ver 已是满足 engines 的最新版，无需更新"
    return 0
  fi
  info "需要成对更新：node $cur_ver → $pick"
  if [ "$DO_APPLY" != 1 ]; then
    warn "（演练）加 --apply 才会真的下载并切换：--node $pick 然后 --switch $pick"
    return 0
  fi
  do_install_node "$pick" || die "安装 node $pick 失败"
  do_switch "$pick" || die "切换到 node $pick 失败（软链保持原状）"
}

cmd_rollback() {
  local prev rc
  [ -f "$PREV_FILE" ] || die "没有回滚点（$PREV_FILE）；可用 --status 查看已装版本后 --switch <ver>"
  prev="$(head -1 "$PREV_FILE" | tr -d '[:space:]')"
  [ -n "$prev" ] || die "回滚点文件为空：$PREV_FILE"
  info "按回滚点切回 node $prev"
  RECORD_PREV=0 do_switch "$prev"; rc=$?
  return "$rc"
}

usage() {
  sed -n '2,/^set -uo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}/  /'
  cat <<'EOF'

常用流程（node 与 vendor 成对升级）：
  1) scripts/update-node.sh --check
  2) scripts/update-node.sh --auto              # 只看决策
  3) scripts/update-node.sh --auto --apply      # 下载 + 切换 + 预置原生模块
  4) node server/test/smoke.mjs                 # 8 项冒烟
  5) 失败回滚：scripts/update-node.sh --rollback
EOF
}

# ---------------------------------------------------------------- 参数解析
ACTION=""
ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --check)      ACTION="check" ;;
    --status)     ACTION="status" ;;
    --auto)       ACTION="auto" ;;
    --apply)      DO_APPLY=1 ;;
    --node)       ACTION="node"; ARG="${2:-}"; shift ;;
    --fetch)      ACTION="fetch"; ARG="${2:-}"; shift ;;
    --extract-to) EXTRACT_TO="${2:-}"; shift ;;
    --switch)     ACTION="switch"; ARG="${2:-}"; shift ;;
    --rollback)   ACTION="rollback" ;;
    --rebuild)    ACTION="rebuild"
                  if [ $# -gt 1 ] && [ "${2#--}" = "$2" ]; then ARG="$2"; shift; fi ;;
    --no-stash)   STASH_PREBUILT=0 ;;
    --mirror)     MIRROR="${2:-}"; shift ;;
    --prefix)     OPT_ROOT="${2:-}"; CURRENT_LINK="$OPT_ROOT/node-current"
                  PREV_FILE="$OPT_ROOT/node-current.prev"
                  [ -n "${NODE_CACHE:-}" ] || CACHE_DIR="$OPT_ROOT/.node-cache"; shift ;;
    -h|--help)    usage; exit 0 ;;
    *) die "未知参数：$1（用 --help 查看用法）" ;;
  esac
  shift
done

case "$ARCH" in
  arm64|x64|armv7l) : ;;
  *) die "不支持的架构：$(uname -m)（可用 NODE_ARCH 覆盖）" ;;
esac

rc=0
case "$ACTION" in
  "")        usage; exit 2 ;;
  check)     cmd_check || rc=1 ;;
  status)    cmd_status || rc=1 ;;
  auto)      cmd_auto || rc=1 ;;
  node)      if [ -z "$ARG" ]; then die "--node 需要版本号，例如 --node 26.14.0"; fi
             do_install_node "$ARG" || rc=1 ;;
  fetch)     if [ -z "$ARG" ]; then die "--fetch 需要版本号，例如 --fetch 26.14.0"; fi
             do_fetch "$ARG" "$EXTRACT_TO" >/dev/null || rc=1
             [ "$rc" = 0 ] && info "下载并校验完成：$ARG" ;;
  switch)    if [ -z "$ARG" ]; then die "--switch 需要版本号，例如 --switch 26"; fi
             do_switch "$ARG" || rc=1 ;;
  rollback)  cmd_rollback || rc=1 ;;
  rebuild)   if [ -n "$ARG" ]; then do_rebuild "$ARG" || rc=1
             elif [ -x "$CURRENT_LINK/bin/node" ]; then do_rebuild "$(node_ver_of "$CURRENT_LINK/bin/node")" || rc=1
             else do_rebuild "$(node_ver_of "$(current_node_bin)")" || rc=1; fi ;;
  *)         die "内部错误：未知动作 $ACTION" ;;
esac

if [ "$rc" = 0 ]; then info "完成：$ACTION${ARG:+ $ARG}"
else error "失败：$ACTION${ARG:+ $ARG}（退出码 $rc）"; fi
exit "$rc"
