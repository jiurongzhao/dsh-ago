#!/system/bin/sh
# sandbox-exec.sh — per-session 沙箱执行器（task-34；task-38 单命令开销优化）。
#
# 由 control/hook.mjs 在 executeToolBatch 包装里注入：只对 **deep-research / pro**
# 档位会话的 bash/shell/terminal 工具调用生效；instant/thinking 完全不经过本脚本。
#
# hook 改写的命令形如：
#   exec '<hook dir>/sandbox-exec.sh' --tier 'deep-research' --session 'session-…' \
#        --fallback-raw '<原命令>' '<base64(原命令)>'
#
# 本脚本做四件事（任何一步失败都只记日志、继续执行原命令，绝不吞掉命令）：
#   1. rlimit（仅 deep-research/pro）：ulimit -n 8192；ulimit -p 4096（Android mksh
#      的 -p = RLIMIT_NPROC；不支持 -p 的 shell 回退 -u）。子进程继承，整棵命令树受限。
#   2. cgroup（仅 deep-research/pro）：**首次**用 su -c 在 cgroup v1 建 dsh-<session>
#      组（pids 512 / memory 1G / cpu 50%），把本脚本 $$ 写入各 cgroup.procs 后
#      `chmod 666` 该文件（= 缓存标记）；**后续**命令直接 `echo $$ > cgroup.procs`
#      免 su。无 su / 无 cgroup / 写失败 → 只记日志，退回 rlimit-only（fail-open）。
#   3. 可选 ptrace：DSHAGO_SANDBOX_PTRACE=1 且 native/ptrace-supervisor 产物存在、
#      自检通过时，用 supervisor --mode audit 包一层（失败自动退回直接执行）。
#   4. 执行 /system/bin/sh -c <解码后的命令>，把 session/tier/mode/cgroup/exit/
#      命令摘要追加到审计 JSONL（路径见 DSHAGO_SANDBOX_AUDIT / resolve_audit_file）。
#
# 环境变量：
#   DSHAGO_SANDBOX_SHELL        执行命令的 shell（默认 /system/bin/sh，不存在则 /bin/sh）
#   DSHAGO_SANDBOX_AUDIT        审计 JSONL 路径（默认 runtime 根 .dsh/session-sandbox-audit.jsonl，
#                               不可写则 $HOME/.dsh，再 /tmp；写失败只记日志，不阻塞命令）
#   DSHAGO_SANDBOX_CGROUP_ROOT  cgroup v1 挂载根（默认 /sys/fs/cgroup）
#   DSHAGO_SANDBOX_PTRACE       1 = 尝试用 ptrace supervisor 包命令（默认 0）
#   DSHAGO_SANDBOX_NOPTRACE_SELFTEST 1 = 跳过 supervisor 自检（默认 0）
#
# 用法：sandbox-exec.sh --tier <tier> --session <sid> [--fallback-raw <cmd>] <base64cmd>
set -u

# 零子 shell 定位自身与 runtime 根（hook 传绝对路径 $0；参数展开，无 cd/pwd/dirname）。
case $0 in
  */*) SELF_DIR=${0%/*} ;;
  *)   SELF_DIR=. ;;
esac
RUNTIME_ROOT=${SELF_DIR%/*}
[ -n "$RUNTIME_ROOT" ] || RUNTIME_ROOT=.

CG_ROOT=${DSHAGO_SANDBOX_CGROUP_ROOT:-/sys/fs/cgroup}
SHELL_BIN=${DSHAGO_SANDBOX_SHELL:-/system/bin/sh}
PTRACE_ENABLE=${DSHAGO_SANDBOX_PTRACE:-0}

TIER=""
SESSION="unknown"
PAYLOAD=""
FALLBACK_RAW=""
DECODE="base64"

log() { printf '[session-sandbox] %s\n' "$*" >&2; }

# 审计路径：DSHAGO_SANDBOX_AUDIT 显式值权威；否则 runtime 根 .dsh/（App 数据目录），
# 再 $HOME/.dsh，最后 /tmp。目录只在这一次 mkdir -p（audit_append 不再重复 mkdir），
# 不可写就试下一个候选——写失败只记 stderr，绝不阻塞命令执行。
AUDIT_FILE=""
if [ -n "${DSHAGO_SANDBOX_AUDIT:-}" ]; then
  AUDIT_FILE=$DSHAGO_SANDBOX_AUDIT
else
  for _cand in \
    "$RUNTIME_ROOT/.dsh/session-sandbox-audit.jsonl" \
    "${HOME:-/tmp}/.dsh/session-sandbox-audit.jsonl" \
    "/tmp/session-sandbox-audit.jsonl"; do
    _audit_dir=${_cand%/*}
    if mkdir -p "$_audit_dir" 2>/dev/null && [ -w "$_audit_dir" ]; then
      AUDIT_FILE=$_cand
      break
    fi
  done
  [ -n "$AUDIT_FILE" ] || AUDIT_FILE=/tmp/session-sandbox-audit.jsonl
fi

while [ $# -gt 0 ]; do
  case $1 in
    --tier)
      if [ $# -ge 2 ]; then TIER=$2; shift 2; else shift; fi ;;
    --session)
      if [ $# -ge 2 ]; then SESSION=$2; shift 2; else shift; fi ;;
    --fallback-raw)
      if [ $# -ge 2 ]; then FALLBACK_RAW=$2; shift 2; else shift; fi ;;
    --)
      shift
      if [ $# -gt 0 ]; then PAYLOAD=$1; shift; fi
      break ;;
    -h|--help)
      sed -n '2,38p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'
      exit 0 ;;
    -*)
      shift ;;
    *)
      PAYLOAD=$1
      shift ;;
  esac
done

# ---------------------------------------------------------------- JSON 小工具
# CMD 是唯一来自用户命令的内容，做 JSON 转义 + 240 字符截断（单 sed + 单 cut）。
# session/tier/cgroup 均为内部受控值（hook 注入），不做逐字段 fork 转义。
# 注意：audit_append 必须在解码段（含 127 早退）之前定义，否则早退路径找不到函数。
audit_append() { # exit_code mode
  _rc=$1
  _mode=$2
  _ts=$(date +%s 2>/dev/null || printf 0)
  _esc=$(printf '%s' "$CMD" | cut -c1-240 | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/[[:cntrl:]]/ /g')
  if ! printf '{"ts":%s,"session":"%s","tier":"%s","mode":"%s","cgroup":"%s","pid":%s,"exit":%s,"decode":"%s","cmd":"%s"}\n' \
    "$_ts" "$SESSION" "$TIER" "$_mode" "${GROUP:-none}" "$$" "$_rc" "$DECODE" "$_esc" \
    >>"$AUDIT_FILE" 2>/dev/null; then
    log "审计写入失败：$AUDIT_FILE（继续，不阻塞命令）"
  fi
}

# ---------------------------------------------------------------- 1) rlimit（按需：仅 sandbox 档）
RLIMIT_NOTE="nofile=8192,nproc=4096"
case "$TIER" in
  deep-research|pro)
    ulimit -n 8192 2>/dev/null || { RLIMIT_NOTE="nofile=8192(fail),nproc=4096"; log "ulimit -n 8192 失败（继续执行）"; }
    if ! ulimit -p 4096 2>/dev/null; then
      ulimit -u 4096 2>/dev/null || { RLIMIT_NOTE="$RLIMIT_NOTE(nproc-fail)"; log "ulimit -p/-u 4096 均失败（继续执行）"; }
    fi
    ;;
  *) : ;;
esac

# ---------------------------------------------------------------- 2) 解码命令（单次 base64）
CMD=""
if [ -n "$PAYLOAD" ]; then
  CMD=$(printf '%s\n' "$PAYLOAD" | base64 -d 2>/dev/null) || CMD=""
fi
if [ -z "$CMD" ]; then
  if [ -n "$FALLBACK_RAW" ]; then
    CMD=$FALLBACK_RAW
    DECODE="fallback-raw"
    log "base64 解码失败/为空：回退原命令执行（fallback）"
  else
    log "base64 解码失败且没有 --fallback-raw：无法执行命令，退出 127"
    audit_append 127 "fallback-no-command"
    exit 127
  fi
fi

# ---------------------------------------------------------------- 3) cgroup
GROUP="none"
CG_MODE="none"
safe_name() {
  _v=$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_')
  [ -n "$_v" ] || _v=unknown
  printf '%s' "$_v"
}

cgroup_apply() {
  GROUP=$(safe_name "dsh-$SESSION")
  _p="$CG_ROOT/pids/$GROUP"
  _m="$CG_ROOT/memory/$GROUP"
  _c="$CG_ROOT/cpu/$GROUP"

  # 快速路径（免 su）：上次 su 已把 cgroup.procs chmod 666（缓存标记），
  # 非 root 也能直接写自己的 pid。
  if [ -w "$_p/cgroup.procs" ] && [ -w "$_m/cgroup.procs" ] && [ -w "$_c/cgroup.procs" ]; then
    if printf '%s' "$$" >"$_p/cgroup.procs" 2>/dev/null \
       && printf '%s' "$$" >"$_m/cgroup.procs" 2>/dev/null \
       && printf '%s' "$$" >"$_c/cgroup.procs" 2>/dev/null; then
      [ ! -w "$CG_ROOT/cpuacct/$GROUP/cgroup.procs" ] || \
        printf '%s' "$$" >"$CG_ROOT/cpuacct/$GROUP/cgroup.procs" 2>/dev/null
      CG_MODE="cgroup"
      return 0
    fi
    # 直写失败 → 落到慢路径重试（自愈）
  fi

  if [ ! -d "$CG_ROOT/pids" ] || [ ! -d "$CG_ROOT/memory" ] || [ ! -d "$CG_ROOT/cpu" ]; then
    CG_MODE="cgroup-no-controllers"
    log "cgroup v1 控制器缺失（$CG_ROOT/{pids,memory,cpu}）：跳过 cgroup，保留 rlimit"
    return 0
  fi
  if ! command -v su >/dev/null 2>&1; then
    CG_MODE="cgroup-no-su"
    log "无 su：跳过 cgroup（无 root 降级），保留 rlimit"
    return 0
  fi

  # 慢路径（仅首次/缓存失效）：su -c 建组、设限、写入 $$ 后 chmod 666 缓存。
  _cg_cmd=$(printf '%s' \
    "mkdir -p $CG_ROOT/pids/$GROUP $CG_ROOT/memory/$GROUP $CG_ROOT/cpu/$GROUP || exit 1; " \
    "printf '%s' 512 > $CG_ROOT/pids/$GROUP/pids.max || exit 1; " \
    "printf '%s' 1073741824 > $CG_ROOT/memory/$GROUP/memory.limit_in_bytes || exit 1; " \
    "printf '%s' 100000 > $CG_ROOT/cpu/$GROUP/cpu.cfs_period_us || exit 1; " \
    "printf '%s' 50000 > $CG_ROOT/cpu/$GROUP/cpu.cfs_quota_us || exit 1; " \
    "printf '%s' $$ > $CG_ROOT/pids/$GROUP/cgroup.procs || exit 1; " \
    "printf '%s' $$ > $CG_ROOT/memory/$GROUP/cgroup.procs || exit 1; " \
    "printf '%s' $$ > $CG_ROOT/cpu/$GROUP/cgroup.procs || exit 1; " \
    "chmod 666 $CG_ROOT/pids/$GROUP/cgroup.procs $CG_ROOT/memory/$GROUP/cgroup.procs $CG_ROOT/cpu/$GROUP/cgroup.procs || exit 1; " \
    "mkdir -p $CG_ROOT/cpuacct/$GROUP 2>/dev/null && printf '%s' $$ > $CG_ROOT/cpuacct/$GROUP/cgroup.procs 2>/dev/null && chmod 666 $CG_ROOT/cpuacct/$GROUP/cgroup.procs 2>/dev/null; " \
    "true")
  if su -c "$_cg_cmd" </dev/null >/dev/null 2>&1; then
    CG_MODE="cgroup"
  else
    CG_MODE="cgroup-fail"
    log "su -c 建 cgroup $GROUP 失败（继续执行，保留 rlimit）"
  fi
  return 0
}

case "$TIER" in
  deep-research|pro) cgroup_apply ;;
  *) : ;;
esac

# ---------------------------------------------------------------- 4) shell / ptrace
if [ ! -x "$SHELL_BIN" ]; then
  SHELL_BIN=/bin/sh
  log "/system/bin/sh 不存在，退回 /bin/sh"
fi

MODE="direct"
if [ "$TIER" = "deep-research" ] || [ "$TIER" = "pro" ]; then
  case "$CG_MODE" in
    cgroup) MODE="sandbox" ;;
    *) MODE="sandbox-rlimit" ;;
  esac
fi

WRAP_PTRACE=0
SUPERVISOR=""
if [ "$PTRACE_ENABLE" = "1" ]; then
  for _p in \
    "$SELF_DIR/../native/ptrace-supervisor/build/android-arm64/ptrace-supervisor" \
    "$SELF_DIR/../native/ptrace-supervisor/build/ptrace-supervisor"; do
    if [ -x "$_p" ]; then SUPERVISOR=$_p; break; fi
  done
  if [ -n "$SUPERVISOR" ]; then
    if [ "${DSHAGO_SANDBOX_NOPTRACE_SELFTEST:-0}" = "1" ] || "$SUPERVISOR" --selftest >/dev/null 2>&1; then
      WRAP_PTRACE=1
    else
      log "ptrace-supervisor 自检失败：退回直接执行"
    fi
  else
    log "DSHAGO_SANDBOX_PTRACE=1 但找不到 ptrace-supervisor 产物：退回直接执行"
  fi
fi

if [ "$WRAP_PTRACE" = "1" ]; then
  MODE="$MODE+ptrace"
  PTRACE_AUDIT=${DSHAGO_SANDBOX_PTRACE_AUDIT:-/dev/null}
  "$SUPERVISOR" --mode audit --quiet --audit "$PTRACE_AUDIT" -- "$SHELL_BIN" -c "$CMD"
  RC=$?
else
  "$SHELL_BIN" -c "$CMD"
  RC=$?
fi

# ---------------------------------------------------------------- 5) 审计（单次 >>；cgroup 目录保留作缓存，不再 rmdir）
audit_append "$RC" "$MODE"
exit "$RC"
