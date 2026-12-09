#!/usr/bin/env bash
#
# deep-node-pm.sh — 用 Node Permission Model 启动 DSH（start.js + dsh 子进程同一套 PM flags）
#
# 目的：把「D」层（进程级）权限从默认全开收紧成显式 allowlist。Node 的 PM 是
# 内核之外的第一道闸：fs 读写、child_process、worker_threads、native addon 全部默认拒绝，
# 只有列进 allowlist 的路径/能力才放行，越界调用抛 ERR_ACCESS_DENIED。
#
# 关键设计（不改 server/start.js 一个字节）：
#   PM 父进程在 spawn 子进程时，会把自身的权限 flags 追加进子进程的 NODE_OPTIONS
#   （实测：子进程 execArgv=[] 但 NODE_OPTIONS="--permission --allow-fs-... --allow-child-process"，
#   且子进程 process.permission 生效）。所以只要用本脚本启动 server/start.js，
#   start.js 用 `spawn(process.execPath, dshArgs, { env: process.env })` 拉起的 dsh 子进程
#   自动继承同一套 allowlist，无需改 start.js、也无需包一层 wrapper。
#   两个附带结论：
#     - 父进程必须带 --allow-child-process，否则 start.js 连 spawn dsh 都做不到
#       （ERR_ACCESS_DENIED, permission=ChildProcess）；
#     - 已有的 NODE_OPTIONS（例如 control/hook.mjs 的 `--import`）不会被覆盖，PM flags 是追加。
#
# 实测补充（v26.14.0，与任务最初给的 flag 清单不同）：
#   PM 不只管 fs/child_process/worker/addon —— **网络默认也是拒绝的**。
#   只给 fs 白名单时 start.js 第一次 listen 就死：
#     Error: Access to this API has been restricted. Use --allow-net to manage permissions.
#     code=ERR_ACCESS_DENIED permission=Net
#   所以默认带上 --allow-net（该 flag 是 all-or-nothing：PM 没有按 主机/端口 的粒度）。
#   `--permission-audit` 是 PM 的审计模式（只记不拦），用 --audit 打开可先摸清真实足迹。
#
# 用法：
#   scripts/deep-node-pm.sh [选项] [-- <start.js 额外参数>]
#
#   --port N                 dsh 上游端口（默认 3083）
#   --proxy-port N           反向代理端口（默认 8083，浏览器访问这个）
#   --read PATH              追加读白名单（可重复；PATH 可用 "*" 表示全放开）
#   --write PATH             追加写白名单（可重复）
#   --no-default-read        丢弃默认读白名单，只用 --read 给的
#   --no-default-write       丢弃默认写白名单，只用 --write 给的
#   --allow-child-process    允许 spawn（默认开；不给则 start.js spawn dsh 直接失败）
#   --no-allow-child-process 关掉（仅用于演示拒绝路径）
#   --allow-worker           允许 worker_threads（默认开）
#   --no-allow-worker        关掉
#   --allow-addons           允许加载原生 .node（默认开）
#   --no-allow-addons        关掉
#   --allow-net              允许网络（默认开；关掉可复现 Net 拒绝）
#   --no-allow-net           关掉
#   --audit                  追加 --permission-audit（只审计不拦截，用于摸足迹）
#   --seed-probe-dirs        自动创建 Node 模块解析会探测、但本机不存在的祖先 node_modules 空目录
#                            （默认开；PM 只接受**已存在**的 allowlist 路径，见下方实测）
#   --no-seed-probe-dirs     不创建（复现 packageDirFromAnchor 处的 ERR_ACCESS_DENIED）
#   --fsync-shim             生成并预加载 fsync no-op 垫片（默认开，见下）——PM 没有开关能放行 fsync
#   --no-fsync-shim          不装垫片（复现 workspace 插件因 fsync 失败、启动 fatal）
#   --probe-shim             预加载「探测降级」垫片（默认开）：DSH 里 existsSync 探测越界时
#                            不抛 ERR_ACCESS_DENIED，而是按「不存在」继续，并把路径打到 stderr
#   --no-probe-shim          关掉（复现 selfReferenceName 处的启动 fatal）
#   --print-config           打印解析后的 JSON 配置后退出（给测试脚本复用同一套 flags）
#   --print-flags            只打印 PM flags（每行一个，可直接喂给 node）
#   --dry-run                只打印真正会执行的命令行，不启动
#   --log PATH               同时把 stdout/stderr 落到 PATH（便于测 boot 时间）
#   --force                  允许占用「保护区」端口（3080/8080）——默认拒绝
#   -h|--help
#
# 环境变量：
#   NODE=/opt/node26/bin/node          node 可执行文件
#   DSH_ROOT=<repo>                    start.js 的 DSH_ROOT（决定 vendor/plugin 解析）
#   DSH_HOME=<~>/dsh-home              DSH 状态家目录（默认 $HOME/dsh-home，不存在则 $HOME/.dsh）
#   DSH_STATE=/tmp/deep-node-pm/state  启动器自己的状态目录（update-check.json）
#   PM_READ="a:b"  PM_WRITE="a:b"      冒号分隔的追加白名单
#   PM_PROTECTED_PORTS="3080 8080"     禁止占用的端口
#   PM_STRICT=1                        等价于 --no-default-read --no-default-write
#
# 实测坑（v26.14.0）：
#   1) `--allow-fs-read=/不存在的路径` 被**静默丢弃**（不报错、不告警），该白名单等于没写。
#   2) DSH 启动时用 Node 自己的解析顺序找 bundle：createRequire(anchor).resolve.paths() 会一路
#      探测到 `/node_modules`（含 <repo 各祖先>/node_modules、<DSH_HOME 各祖先>/node_modules）。
#      这些目录本机不存在 → 只能 (a) 创建空目录后加白名单，或 (b) 放开整个 `/`。默认取 (a)，
#      因为 (a) 只放开若干个**空**目录，真实文件读权限依旧是收紧的。
#   3) `fsync` 在 PM 下被**硬禁用**（"fsync API is disabled when Permission Model is enabled"，
#      ERR_ACCESS_DENIED），任何 --allow-* 都打不开。DSH 的 dsh-storage-json.writeAtomic 走
#      FileHandle.sync()，于是 workspace 插件（required）起不来 → 启动 fatal。默认装一个只把
#      fsync/datasync 变 no-op 的预加载垫片（写入 $DSH_STATE/pm-fsync-shim.mjs，不改任何仓库文件）；
#      代价是 writeAtomic 失去 fsync 持久化保证。
#   4) DSH 还会把「探测祖先目录里的 package.json」当存在性检查（dsh-app-boot 的
#      selfReferenceName / packageDirFromAnchor 一路探到 `/package.json`），PM 下这些 existsSync
#      直接抛 ERR_ACCESS_DENIED；而把 /home/...、/ 全放开又会毁掉读收紧。默认装第二块垫片：
#      用 module.registerHooks 在内存里把 DSH 模块的 `existsSync(` 包成「被拒即视为不存在」，
#      每次降级都把路径打到 stderr（不静默）。
#
# 退出码：0 正常退出；2 参数/保护端口错误；其它为 node 退出码。
#
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${NODE:-/opt/node26/bin/node}"
START_JS="$REPO/server/start.js"

PORT="3083"
PROXY_PORT="8083"
USE_DEFAULT_READ=1
USE_DEFAULT_WRITE=1
ALLOW_CP=1
ALLOW_WORKER=1
ALLOW_ADDONS=1
ALLOW_NET=1
AUDIT=0
SEED_PROBE_DIRS=1
PROBE_DIRS=()
declare -A SEEN_PD=()
FSYNC_SHIM=1
PROBE_SHIM=1
SHIM_PATH=""
DRY_RUN=0
PRINT_CONFIG=0
PRINT_FLAGS=0
LOG=""
FORCE=0
EXTRA_ARGS=()

[[ "${PM_STRICT:-0}" == "1" ]] && { USE_DEFAULT_READ=0; USE_DEFAULT_WRITE=0; }

usage() { sed -n '3,60p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

# ------------------------------------------------------------------ 参数解析
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="${2:?--port 需要值}"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --proxy-port) PROXY_PORT="${2:?--proxy-port 需要值}"; shift 2 ;;
    --proxy-port=*) PROXY_PORT="${1#*=}"; shift ;;
    --read) EXPLICIT_READ+=("${2:?--read 需要值}"); shift 2 ;;
    --read=*) EXPLICIT_READ+=("${1#*=}"); shift ;;
    --write) EXPLICIT_WRITE+=("${2:?--write 需要值}"); shift 2 ;;
    --write=*) EXPLICIT_WRITE+=("${1#*=}"); shift ;;
    --no-default-read) USE_DEFAULT_READ=0; shift ;;
    --no-default-write) USE_DEFAULT_WRITE=0; shift ;;
    --allow-child-process) ALLOW_CP=1; shift ;;
    --no-allow-child-process) ALLOW_CP=0; shift ;;
    --allow-worker) ALLOW_WORKER=1; shift ;;
    --no-allow-worker) ALLOW_WORKER=0; shift ;;
    --allow-addons) ALLOW_ADDONS=1; shift ;;
    --no-allow-addons) ALLOW_ADDONS=0; shift ;;
    --allow-net) ALLOW_NET=1; shift ;;
    --no-allow-net) ALLOW_NET=0; shift ;;
    --audit) AUDIT=1; shift ;;
    --seed-probe-dirs) SEED_PROBE_DIRS=1; shift ;;
    --no-seed-probe-dirs) SEED_PROBE_DIRS=0; shift ;;
    --fsync-shim) FSYNC_SHIM=1; shift ;;
    --no-fsync-shim) FSYNC_SHIM=0; shift ;;
    --probe-shim) PROBE_SHIM=1; shift ;;
    --no-probe-shim) PROBE_SHIM=0; shift ;;
    --print-config) PRINT_CONFIG=1; shift ;;
    --print-flags) PRINT_FLAGS=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --log) LOG="${2:?--log 需要值}"; shift 2 ;;
    --log=*) LOG="${1#*=}"; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) usage ;;
    --) shift; EXTRA_ARGS=("$@"); break ;;
    *) echo "未知参数：$1（额外参数请放在 -- 之后）" >&2; exit 2 ;;
  esac
done
EXPLICIT_READ=("${EXPLICIT_READ[@]:-}")
EXPLICIT_WRITE=("${EXPLICIT_WRITE[@]:-}")

[[ -x "$NODE" ]] || { echo "找不到可执行的 node：$NODE" >&2; exit 2; }
[[ -f "$START_JS" ]] || { echo "找不到 $START_JS" >&2; exit 2; }

DSH_ROOT_RESOLVED="${DSH_ROOT:-$REPO}"
if [[ -z "${DSH_HOME:-}" ]]; then
  if [[ -d "$HOME/dsh-home" ]]; then DSH_HOME="$HOME/dsh-home"; else DSH_HOME="$HOME/.dsh"; fi
fi
DSH_STATE_RESOLVED="${DSH_STATE:-/tmp/deep-node-pm/state}"
NODE_DIR="$(cd "$(dirname "$NODE")" && pwd)"
TMP="${TMPDIR:-/tmp}"

# ------------------------------------------------------------------ allowlist 组装
READ_LIST=(); WRITE_LIST=()
declare -A SEEN_R=() SEEN_W=()
add_read()  { local p="$1"; [[ -n "$p" ]] || return 0; [[ -n "${SEEN_R[$p]:-}" ]] && return 0; SEEN_R[$p]=1; READ_LIST+=("$p"); }
add_write() { local p="$1"; [[ -n "$p" ]] || return 0; [[ -n "${SEEN_W[$p]:-}" ]] && return 0; SEEN_W[$p]=1; WRITE_LIST+=("$p"); }

if [[ "$USE_DEFAULT_READ" == "1" ]]; then
  # 读：仓库（vendor-current 里的 dsh 与全部插件）、node 安装目录、DSH 家目录与启动器状态目录、
  #     临时目录、/proc（进程自省）、CA 证书目录。
  add_read "$REPO"
  add_read "$NODE_DIR"
  add_read "$HOME"
  add_read "$DSH_HOME"
  add_read "$DSH_ROOT_RESOLVED"
  add_read "$DSH_STATE_RESOLVED"
  add_read "$TMP"
  add_read /tmp
  add_read /proc
  if [[ -n "${NODE_EXTRA_CA_CERTS:-}" ]]; then add_read "$(dirname "$NODE_EXTRA_CA_CERTS")"; fi
  [[ -d /etc/ssl/certs ]] && add_read /etc/ssl/certs
  [[ -d /system/etc/security/cacerts ]] && add_read /system/etc/security/cacerts
fi
if [[ "$USE_DEFAULT_WRITE" == "1" ]]; then
  # 写：只给「会话/状态/缓存/临时」四类，仓库与 node 安装目录默认**不可写**。
  add_write "$DSH_HOME"
  add_write "$DSH_STATE_RESOLVED"
  add_write "$TMP"
  add_write /tmp
  add_write "$HOME/.cache"
  add_write "$HOME/.npm"
fi

# Node 模块解析的祖先探测目录：PM 只认已存在的路径，所以要么 seed 空目录，要么整盘放开。
HAS_READ_WILDCARD=0
for p in "${READ_LIST[@]:-}"; do [[ "$p" == "*" ]] && HAS_READ_WILDCARD=1; done
if [[ "$USE_DEFAULT_READ" == "1" && "$HAS_READ_WILDCARD" == "0" ]]; then
  # ensure_read_dir：已存在就加白名单；缺失则按 --seed-probe-dirs 创建空目录再加白名单。
  ensure_read_dir() {
    local dir="$1"
    [[ -n "$dir" ]] || return 0
    if [[ -e "$dir" ]]; then
      add_read "$dir"
      [[ -n "${SEEN_PD[$dir]:-}" ]] || { SEEN_PD[$dir]=1; PROBE_DIRS+=("$dir"); }
    elif [[ "$SEED_PROBE_DIRS" == "1" ]]; then
      if mkdir -p "$dir" 2>/dev/null; then
        add_read "$dir"
        [[ -n "${SEEN_PD[$dir]:-}" ]] || { SEEN_PD[$dir]=1; PROBE_DIRS+=("$dir"); }
        echo "[pm] seed 探测目录（空）：$dir" >&2
      else
        echo "[pm] 警告：无法创建探测目录 $dir —— 启动会在 packageDirFromAnchor 处 ERR_ACCESS_DENIED" >&2
      fi
    else
      echo "[pm] 警告：$dir 不存在且未 seed —— 启动大概率 ERR_ACCESS_DENIED（packageDirFromAnchor）" >&2
    fi
  }
  add_probe_dirs_for() {
    local base cur
    base="$(readlink -f "$1" 2>/dev/null || printf '%s' "$1")"
    [[ -d "$base" ]] || return 0
    cur="$base"
    while :; do
      if [[ "$cur" == "/" ]]; then ensure_read_dir "/node_modules"; else ensure_read_dir "$cur/node_modules"; fi
      [[ "$cur" == "/" ]] && break
      cur="$(dirname "$cur")"
    done
  }
  add_probe_dirs_for "$REPO"
  add_probe_dirs_for "$DSH_ROOT_RESOLVED"
  add_probe_dirs_for "$DSH_HOME"
  if [[ -d "$DSH_HOME/profiles" ]]; then
    for _prof in "$DSH_HOME"/profiles/*/; do [[ -d "$_prof" ]] && add_probe_dirs_for "${_prof%/}"; done
  fi
  # node 安装前缀的祖先链（/opt/node26{,/bin}/node_modules、/opt/node_modules、/node_modules）
  NODE_PREFIX="$NODE_DIR"
  [[ "$(basename "$NODE_DIR")" == "bin" ]] && NODE_PREFIX="$(dirname "$NODE_DIR")"
  add_probe_dirs_for "$NODE_PREFIX"
  ensure_read_dir "$NODE_DIR/node_modules"
  # Node 的 legacy 全局目录：resolve.paths() 在**每条**链尾都固定追加这三项
  ensure_read_dir "$NODE_PREFIX/lib/node"
  ensure_read_dir "$HOME/.node_modules"
  ensure_read_dir "$HOME/.node_libraries"
fi

if [[ -n "${PM_READ:-}" ]];  then IFS=':' read -r -a _pm_r <<<"$PM_READ";  for p in "${_pm_r[@]}";  do add_read "$p";  done; fi
if [[ -n "${PM_WRITE:-}" ]]; then IFS=':' read -r -a _pm_w <<<"$PM_WRITE"; for p in "${_pm_w[@]}"; do add_write "$p"; done; fi
for p in "${EXPLICIT_READ[@]:-}";  do [[ -n "$p" ]] && add_read "$p";  done
for p in "${EXPLICIT_WRITE[@]:-}"; do [[ -n "$p" ]] && add_write "$p"; done

# PM 在解析一个路径时会逐段 realpath，路径里**每一段符号链接本身**也需要读权限，
# 否则连 realpathSync 都会被拒（实测 resource=/data/user/0）。所以把白名单路径链上的
# 符号链接段补进读白名单。/data/user/0 -> /data/data 这类 Android 布局就靠这一步。
add_symlink_components() {
  local p="$1" acc="" part
  local IFS='/'
  local -a parts=()
  read -r -a parts <<<"${p#/}"
  for part in "${parts[@]}"; do
    [[ -n "$part" ]] || continue
    acc="$acc/$part"
    if [[ -L "$acc" ]]; then add_read "$acc"; fi
  done
  return 0
}
for p in "${READ_LIST[@]:-}";  do [[ -n "$p" ]] && add_symlink_components "$p"; done
for p in "${WRITE_LIST[@]:-}"; do [[ -n "$p" ]] && add_symlink_components "$p"; done

# 垫片：PM 硬禁用 fsync；且 PM 下祖先探测会抛错。两块都靠 $DSH_STATE 里的预加载文件实现，
# 所以即使是 --no-default-read（PM_STRICT）也必须把自己的状态目录加进读白名单。
if [[ ( "$FSYNC_SHIM" == "1" || "$PROBE_SHIM" == "1" ) && "$AUDIT" == "0" ]]; then
  SHIM_PATH="$DSH_STATE_RESOLVED/pm-fsync-shim.mjs"
  add_read "$DSH_STATE_RESOLVED"
fi

PM_FLAGS=(--permission)
[[ "$AUDIT" == "1" ]] && PM_FLAGS+=(--permission-audit)

# **顺序有语义**（实测 v26.14.0）：短路径必须排在长路径前面。若先给
# `--allow-fs-read=/data/user/0/.../tmp` 再给 `--allow-fs-read=/data/user/0`（符号链接段），
# 长条目会在启动时因 realpath 解析不到符号链接而失效 —— 之后连 realpathSync(该目录) 都被拒
# （resource=/data/user/0）。反过来（先短后长）一切正常。故统一按路径长度升序输出。
sort_by_len() { local p; for p in "$@"; do [[ -n "$p" ]] && printf '%d\t%s\n' "${#p}" "$p"; done | sort -k1,1n -k2,2 | cut -f2-; }
mapfile -t READ_SORTED  < <(sort_by_len "${READ_LIST[@]:-}")
mapfile -t WRITE_SORTED < <(sort_by_len "${WRITE_LIST[@]:-}")
for p in "${READ_SORTED[@]:-}";  do [[ -n "$p" ]] && PM_FLAGS+=("--allow-fs-read=$p");  done
for p in "${WRITE_SORTED[@]:-}"; do [[ -n "$p" ]] && PM_FLAGS+=("--allow-fs-write=$p"); done
[[ "$ALLOW_CP" == "1" ]]     && PM_FLAGS+=(--allow-child-process)
[[ "$ALLOW_WORKER" == "1" ]] && PM_FLAGS+=(--allow-worker)
[[ "$ALLOW_ADDONS" == "1" ]] && PM_FLAGS+=(--allow-addons)
[[ "$ALLOW_NET" == "1" ]]    && PM_FLAGS+=(--allow-net)

START_ARGS=("$START_JS" --port "$PORT" --proxy-port "$PROXY_PORT")
if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then START_ARGS+=("${EXTRA_ARGS[@]}"); fi

quote_cmd() { local out="" a; for a in "$@"; do out+="$(printf '%q' "$a") "; done; printf '%s' "${out% }"; }

# ------------------------------------------------------------------ 保护端口
PROTECTED_PORTS="${PM_PROTECTED_PORTS:-3080 8080}"
for p in $PROTECTED_PORTS; do
  if [[ "$FORCE" != "1" && ( "$PORT" == "$p" || "$PROXY_PORT" == "$p" ) ]]; then
    echo "拒绝：端口 $p 属保护端口（--force 才允许）。" >&2; exit 2
  fi
done

# ------------------------------------------------------------------ 输出模式
if [[ "$PRINT_FLAGS" == "1" ]]; then printf '%s\n' "${PM_FLAGS[@]}"; exit 0; fi
if [[ "$PRINT_CONFIG" == "1" || "$DRY_RUN" == "1" ]]; then
  json_arr() { local out="["; local a; for a in "$@"; do [[ -z "$a" ]] && continue; out+="\"${a//\"/\\\"}\","; done; printf '%s' "${out%,}]"; }
  cat <<EOF
{
  "node": "$NODE",
  "repo": "$REPO",
  "startJs": "$START_JS",
  "port": $PORT,
  "proxyPort": $PROXY_PORT,
  "dshRoot": "$DSH_ROOT_RESOLVED",
  "dshHome": "$DSH_HOME",
  "dshState": "$DSH_STATE_RESOLVED",
  "allowChildProcess": $([[ "$ALLOW_CP" == 1 ]] && echo true || echo false),
  "allowWorker": $([[ "$ALLOW_WORKER" == 1 ]] && echo true || echo false),
  "allowAddons": $([[ "$ALLOW_ADDONS" == 1 ]] && echo true || echo false),
  "allowNet": $([[ "$ALLOW_NET" == 1 ]] && echo true || echo false),
  "auditOnly": $([[ "$AUDIT" == 1 ]] && echo true || echo false),
  "seedProbeDirs": $([[ "$SEED_PROBE_DIRS" == 1 ]] && echo true || echo false),
  "fsyncShim": $([[ -n "$SHIM_PATH" ]] && echo true || echo false),
  "fsyncShimPath": "$SHIM_PATH",
  "probeDirs": $(json_arr "${PROBE_DIRS[@]:-}"),
  "read": $(json_arr "${READ_LIST[@]:-}"),
  "write": $(json_arr "${WRITE_LIST[@]:-}"),
  "pmFlags": $(json_arr "${PM_FLAGS[@]}"),
  "command": "$(quote_cmd "$NODE" "${PM_FLAGS[@]}" "${START_ARGS[@]}" | sed 's/\\/\\\\/g; s/"/\\"/g')"
}
EOF
  [[ "$DRY_RUN" == "1" || "$PRINT_CONFIG" == "1" ]] && exit 0
fi

mkdir -p "$DSH_STATE_RESOLVED"
[[ -n "$LOG" ]] && mkdir -p "$(dirname "$LOG")"

# ------------------------------------------------------------------ fsync 垫片落盘
if [[ -n "$SHIM_PATH" ]]; then
  cat >"$SHIM_PATH" <<'SHIM_EOF'
// deep-node-pm.sh 生成：PM 启用后 fsync 被硬禁用，且没有 --allow-* 能放行；
// DSH 的 dsh-storage-json.writeAtomic / fsyncDirectory 依赖 FileHandle.sync()，
// 这里把它降级成 no-op，使 workspace 等 required 插件能激活。
// 代价：writeAtomic 不再有 fsync 持久化保证（进程崩溃/断电可能丢最后一次写）。
//
// Node 26 不再导出 fs.promises.FileHandle（prototype 直接改不到），而且 ESM 的
// `import { open } from 'node:fs/promises'` 在其它模块里不会看到我们对 fsp.open 的改写；
// 所以用「自己 open 一个（只读、已在白名单内的）文件拿实例 → 改它原型上的 sync/datasync」
// 这条唯一有效的路子。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const FSYNC_SHIM = process.env.PM_FSYNC_SHIM !== '0';
const noopAsync = async () => {};
const noopSync = () => {};
const noopCb = (fd, cb) => {
  const done = typeof fd === 'function' ? fd : cb;
  if (typeof done === 'function') done(null);
};

function patchProto(proto, how) {
  if (!proto) return false;
  proto.sync = noopAsync;
  proto.datasync = noopAsync;
  process.stderr.write(`[pm-shim] FileHandle.prototype 已降级（${how}）\n`);
  return true;
}

if (FSYNC_SHIM) {
  let patched = false;
  try {
    if (fsp.FileHandle && fsp.FileHandle.prototype) {
      patched = patchProto(fsp.FileHandle.prototype, 'fs.promises.FileHandle');
    }
    if (!patched) {
      const selfPath = fileURLToPath(import.meta.url);
      const handle = await fsp.open(selfPath, 'r');
      patched = patchProto(Object.getPrototypeOf(handle), 'open() 实例原型');
      await handle.close();
    }
  } catch (error) {
    process.stderr.write(`[pm-shim] 原型降级失败：${error && error.message}\n`);
  }
  fs.fsync = noopCb;
  fs.fdatasync = noopCb;
  fs.fsyncSync = noopSync;
  fs.fdatasyncSync = noopSync;
}

// ---- 探测降级（--probe-shim）------------------------------------------------
// DSH 用 existsSync 一路探测祖先目录（selfReferenceName 走到 `/package.json`）。
// PM 下越界探测直接抛 ERR_ACCESS_DENIED → 启动 fatal。这里在内存里把 DSH 模块源码里的
// 裸 `existsSync(` 调用换成 __pmExists：被拒时按「不存在」返回，并打印被拒路径。
const PROBE_SHIM = process.env.PM_PROBE_SHIM !== '0';
if (PROBE_SHIM) {
  const { registerHooks } = await import('node:module');
  const REPORTED = new Set();
  const denied = (p, error) => {
    if (!REPORTED.has(p)) {
      REPORTED.add(p);
      process.stderr.write(`[pm-shim] existsSync 越界 -> 视为不存在: ${p} (${error && error.code})\n`);
    }
  };
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (typeof url !== 'string' || !url.includes('/@deepseek-ai/')) return result;
      let source = result && result.source != null ? String(result.source) : '';
      if (!source.includes('existsSync(')) return result;
      source = source.replace(/(?<![.\w])existsSync\(/g, '__pmExists(');
      source += `
function __pmExists(p) { try { return existsSync(p); } catch (error) { globalThis.__pmExistsDenied && globalThis.__pmExistsDenied(p, error); return false; } }
`;
      return { ...result, source };
    },
  });
  globalThis.__pmExistsDenied = denied;
  process.stderr.write('[pm-shim] 探测降级垫片已装（@deepseek-ai/* 的 existsSync 越界 = 不存在）\n');
}
SHIM_EOF
  export NODE_OPTIONS="--import $SHIM_PATH${NODE_OPTIONS:+ $NODE_OPTIONS}"
  echo "[pm] fsync 垫片：$SHIM_PATH（NODE_OPTIONS 前置 --import，父/子进程都生效）" >&2
fi

# ------------------------------------------------------------------ 启动
export DSH_ROOT="$DSH_ROOT_RESOLVED"
export DSH_STATE="$DSH_STATE_RESOLVED"
export DSH_HOME
export PM_FSYNC_SHIM="$FSYNC_SHIM"
export PM_PROBE_SHIM="$PROBE_SHIM"

echo "[pm] node=$( "$NODE" --version ) pid=$$ port=$PORT proxy=$PROXY_PORT" >&2
echo "[pm] read  : ${READ_LIST[*]:-（空）}" >&2
echo "[pm] write : ${WRITE_LIST[*]:-（空）}" >&2
echo "[pm] caps  : child-process=$ALLOW_CP worker=$ALLOW_WORKER addons=$ALLOW_ADDONS net=$ALLOW_NET audit=$AUDIT" >&2
echo "[pm] exec  : $(quote_cmd "$NODE" "${PM_FLAGS[@]}" "${START_ARGS[@]}")" >&2

if [[ -n "$LOG" ]]; then
  "$NODE" "${PM_FLAGS[@]}" "${START_ARGS[@]}" 2>&1 | tee -a "$LOG"
else
  exec "$NODE" "${PM_FLAGS[@]}" "${START_ARGS[@]}"
fi
