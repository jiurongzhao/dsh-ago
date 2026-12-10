#!/usr/bin/env bash
# deep-fuse.sh — 刀 D3：raw /dev/fuse 路径级文件视图（fuse-guard）的
#               构建 / 运行 / 自检 / 取证 / 可行性探测
#
# 子命令:
#   build [--android]     编译 host glibc（默认）或 android-arm64 交叉产物
#   selftest              纯策略自检（不 mount）：读放行/写拒绝/越界拒绝/control 可写
#   probe                 可行性探测：mount(2) type=fuse 能不能成功（本容器 CapEff=0 → EPERM）
#   run [选项] -- CMD     挂载视图后跑 CMD，退出自动 unmount（mount 失败则报告原因）
#   evidence              完整验收矩阵 → native/fuse-guard/test-output/
#   info                  环境可行性：/dev/fuse / CapEff / uid / 产物
#
# 策略语义（与 start.js 默认一致）:
#   READ_ALLOW / WRITE_ALLOW 前缀白名单；视图根（backing）永远在内；命中放行；
#   读越界 → ENOENT（不暴露），写越界 → EACCES；审计 JSONL。
#   agent 自己必须全开放：runtime 根 / control/ / .dsh / workspace / /tmp / /data/local/tmp /
#   /proc / /dev / /system / /apex（只读）。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../native/fuse-guard" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
BIN_HOST="$HERE/build/fuse-guard"
BIN_ANDROID="$HERE/build/android-arm64/fuse-guard"
OUTDIR="$HERE/test-output"
BACKING="${DSHAGO_FUSE_BACKING:-$REPO_ROOT}"
VIEW="${DSHAGO_FUSE_VIEW:-${TMPDIR:-/tmp}/dshago-fuse-view}"
CONTROL_DIR="$REPO_ROOT/control"

log() { printf '[deep-fuse] %s\n' "$*" >&2; }
die() { printf '[deep-fuse] ERROR: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; }
banner() { printf '\n\033[1;36m===== %s =====\033[0m\n' "$*"; }

# 与 start.js buildFusePolicy 同构的默认前缀（agent 全开放 + 视图根）
default_read_allow() { printf '%s' "$BACKING:$REPO_ROOT:$CONTROL_DIR:$REPO_ROOT/.dsh:/tmp:/data/local/tmp:/proc:/dev:/system:/apex"; }
default_write_allow() { printf '%s' "$BACKING:$REPO_ROOT:$CONTROL_DIR:$REPO_ROOT/.dsh:/tmp:/data/local/tmp:/proc:/dev"; }

need_bin() { [ -x "$BIN_HOST" ] || die "缺 host 产物：$BIN_HOST（先跑 scripts/deep-fuse.sh build）"; }

# ---------------------------------------------------------------- build
cmd_build() {
  case "${1:-}" in
    --android) log "交叉编译 android-arm64"; "$HERE/build-android-arm64.sh" ;;
    *) log "编译 host glibc 产物 + 纯策略自检"; "$HERE/build-host-glibc.sh" ;;
  esac
}

# ---------------------------------------------------------------- selftest
cmd_selftest() {
  need_bin
  DSHAGO_FUSE_READ_ALLOW="$(default_read_allow)" \
  DSHAGO_FUSE_WRITE_ALLOW="$(default_write_allow)" \
  DSHAGO_FUSE_CONTROL_DIR="$CONTROL_DIR" \
    "$BIN_HOST" --selftest --backing "$BACKING" --quiet
}

# ---------------------------------------------------------------- probe
cmd_probe() {
  need_bin
  rm -rf "$VIEW"
  "$BIN_HOST" --probe-mount --mount "$VIEW" --backing "$BACKING"
  local rc=$?
  rm -rf "$VIEW" 2>/dev/null
  return $rc
}

# ---------------------------------------------------------------- run
cmd_run() {
  need_bin
  local -a env_args=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --read) env_args+=(--read "$2"); shift 2 ;;
      --write) env_args+=(--write "$2"); shift 2 ;;
      --mode) env_args+=(--mode "$2"); shift 2 ;;
      --) shift; break ;;
      -h|--help) usage; return 0 ;;
      *) die "未知参数: $1" ;;
    esac
  done
  [ $# -gt 0 ] || die "缺少 -- CMD"
  rm -rf "$VIEW"; mkdir -p "$VIEW"
  # 挂载守护进程（前台循环）；成功才起 CMD；CMD 结束 kill 守护进程 → SIGTERM → umount。
  DSHAGO_FUSE_READ_ALLOW="$(default_read_allow)" \
  DSHAGO_FUSE_WRITE_ALLOW="$(default_write_allow)" \
    "$BIN_HOST" --mount "$VIEW" --backing "$BACKING" --foreground "${env_args[@]}" &
  local guard=$!
  sleep 0.6
  if ! kill -0 "$guard" 2>/dev/null; then
    wait "$guard" 2>/dev/null
    log "挂载失败（守护进程已退出）：本环境不可 mount，见 probe/info"
    return 1
  fi
  log "视图已挂载：$VIEW → $BACKING（guard pid=$guard）"
  ( cd "$VIEW" && "$@" )
  local rc=$?
  kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null
  umount "$VIEW" 2>/dev/null || umount2 "$VIEW" 2>/dev/null || true
  rm -rf "$VIEW" 2>/dev/null
  log "已 unmount，CMD 退出码=$rc"
  return $rc
}

# ---------------------------------------------------------------- info
cmd_info() {
  echo "== 环境 =="
  echo "  uname:     $(uname -sr)  arch=$(uname -m)"
  echo "  uid/gid:   $(id -u)/$(id -g)  ($(id -un 2>/dev/null || echo ?))"
  awk '/^CapEff/{print "  CapEff:    "$2}' /proc/self/status
  if [ -c /dev/fuse ]; then
    echo "  /dev/fuse: 字符设备存在（$(stat -c '%A %t:%T' /dev/fuse 2>/dev/null)）"
    if [ -r /dev/fuse ] && [ -w /dev/fuse ]; then echo "  /dev/fuse: 可读写（open 可达）"; else echo "  /dev/fuse: 不可读写"; fi
  else
    echo "  /dev/fuse: (不存在)"
  fi
  echo
  echo "== 产物 =="
  for f in "$BIN_HOST" "$BIN_ANDROID"; do
    if [ -f "$f" ]; then
      printf '  %-70s %s bytes  %s\n' "$f" "$(stat -c%s "$f")" "$(file -b "$f" | cut -c1-60)"
    else
      printf '  %-70s (缺)\n' "$f"
    fi
  done
  echo
  echo "== mount 可行性 =="
  local p
  p="$(cmd_probe 2>&1)"
  echo "  $p"
  case "$p" in
    *mounted=1*) echo "  → 本环境可 mount（start.js 会 [deep] fuse=on）" ;;
    *) echo "  → 本环境不可 mount（CapEff=0 / 无 CAP_SYS_ADMIN；start.js 会 [deep] fuse=skip）" ;;
  esac
  return 0
}

# ---------------------------------------------------------------- evidence
ev() {
  local name="$1"; shift
  local out="$OUTDIR/$name.txt"
  { echo "### $name"; echo "### cmd: $*"; echo; } > "$out"
  "$@" >> "$out" 2>&1
  local rc=$?
  echo "### exit=$rc" >> "$out"
  log "$name → $(basename "$out") (exit=$rc)"
  return $rc
}

cmd_evidence() {
  need_bin
  mkdir -p "$OUTDIR"
  rm -f "$OUTDIR"/*.txt "$OUTDIR"/*.jsonl "$OUTDIR"/summary.json

  banner "1/5 纯策略自检（读放行 / 写拒绝 EACCES / 越界拒绝 ENOENT / control 可写）"
  DSHAGO_FUSE_READ_ALLOW="$(default_read_allow)" \
  DSHAGO_FUSE_WRITE_ALLOW="$(default_write_allow)" \
  DSHAGO_FUSE_CONTROL_DIR="$CONTROL_DIR" \
    "$BIN_HOST" --selftest --backing "$BACKING" > "$OUTDIR/selftest.json" 2> "$OUTDIR/selftest.txt"
  log "selftest → $(tail -1 "$OUTDIR/selftest.json")"

  banner "2/5 读放行（backing 内 + /dev 设备 + control/ 均在 READ_ALLOW）"
  local allow_json="$OUTDIR/read-allow.jsonl"
  # 直接跑 print-config 之外的策略核对：用 selftest 的 7 条 + 打印 READ/WRITE 白名单逐条
  DSHAGO_FUSE_READ_ALLOW="$(default_read_allow)" \
  DSHAGO_FUSE_WRITE_ALLOW="$(default_write_allow)" \
    "$BIN_HOST" --print-config --backing "$BACKING" > "$OUTDIR/read-allow.txt" 2>&1
  log "read-allow → read-allow.txt（白名单逐条）"

  banner "3/5 写拒绝（/etc/... 不在 WRITE_ALLOW → EACCES=13）"
  DSHAGO_FUSE_READ_ALLOW="$(default_read_allow)" \
  DSHAGO_FUSE_WRITE_ALLOW="$(default_write_allow)" \
    "$BIN_HOST" --selftest --backing "$BACKING" 2>&1 | grep -E 'write-deny|errno=13' > "$OUTDIR/write-deny.txt"
  log "write-deny → write-deny.txt（errno=13 证据）"

  banner "4/5 越界拒绝（/root/.ssh/... 不在 READ_ALLOW → ENOENT=2）"
  DSHAGO_FUSE_READ_ALLOW="$(default_read_allow)" \
  DSHAGO_FUSE_WRITE_ALLOW="$(default_write_allow)" \
    "$BIN_HOST" --selftest --backing "$BACKING" 2>&1 | grep -E 'read-deny|errno=2' > "$OUTDIR/out-of-bounds.txt"
  log "out-of-bounds → out-of-bounds.txt（errno=2 证据）"

  banner "5/5 挂载实测 + 卸载清理（本容器 CapEff=0 → EPERM 记录；产物/静态验证照常）"
  rm -rf "$VIEW"
  ev probe-mount "$BIN_HOST" --probe-mount --mount "$VIEW" --backing "$BACKING"
  rm -rf "$VIEW" 2>/dev/null
  ev probe-mount-tmp "$BIN_HOST" --probe-mount --mount /tmp/dshago-fuse-view --backing "$BACKING"
  rm -rf /tmp/dshago-fuse-view 2>/dev/null
  ev probe-mount-sudo sudo -n "$BIN_HOST" --probe-mount --mount "${VIEW}-sudo" --backing "$BACKING"
  rm -rf "${VIEW}-sudo" 2>/dev/null
  # agent 可读写（OS 层）：control/ 目录可写 + policy.json 可追加（不改变内容）
  {
    echo "### control/ writable check"
    [ -w "$CONTROL_DIR" ] && echo "control/ writable=yes" || echo "control/ writable=no"
    [ -w "$CONTROL_DIR/policy.json" ] && echo "policy.json writable=yes" || echo "policy.json writable=no"
    echo "### policy 决策：control/policy.json write"
    DSHAGO_FUSE_CONTROL_DIR="$CONTROL_DIR" \
    DSHAGO_FUSE_READ_ALLOW="$(default_read_allow)" \
    DSHAGO_FUSE_WRITE_ALLOW="$(default_write_allow)" \
      "$BIN_HOST" --selftest --backing "$BACKING" --quiet 2>&1 | grep -E 'control-writable'
    echo "### 实际写一次 control/ 下临时文件（证明 backing FS 可写，FUSE 层不会挡 agent）"
    local probe_file="$CONTROL_DIR/.fuse-write-probe.tmp"
    printf 'fuse-write-ok\n' > "$probe_file" 2>&1 && { echo "write $probe_file ok=$(cat "$probe_file")"; rm -f "$probe_file"; echo "cleanup ok"; }
  } > "$OUTDIR/agent-writable.txt" 2>&1
  log "agent-writable → agent-writable.txt"

  # 汇总
  python3 - "$OUTDIR" <<'PYEOF'
import json, os, sys
d = sys.argv[1]
summary = {}
sf = os.path.join(d, 'selftest.json')
if os.path.exists(sf):
    try: summary['selftest'] = json.load(open(sf))
    except Exception as e: summary['selftest'] = {'error': str(e)}
for name in ('probe-mount', 'probe-mount-tmp', 'probe-mount-sudo'):
    t = os.path.join(d, name + '.txt')
    if os.path.exists(t):
        txt = open(t).read()
        summary[name] = 'mounted=1' in txt
json.dump(summary, open(os.path.join(d, 'summary.json'), 'w'), indent=2, ensure_ascii=False)
print(json.dumps(summary, indent=2, ensure_ascii=False))
PYEOF
  log "原始证据都在 $OUTDIR/"
}

case "${1:-}" in
  build) shift; cmd_build "$@" ;;
  selftest) shift; cmd_selftest "$@" ;;
  probe) shift; cmd_probe "$@" ;;
  run) shift; cmd_run "$@" ;;
  evidence) shift; cmd_evidence "$@" ;;
  info) shift; cmd_info "$@" ;;
  ""|-h|--help) usage ;;
  *) die "未知子命令: $1（见 --help）" ;;
esac
