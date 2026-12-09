#!/usr/bin/env bash
# deep-cgroup.sh — cgroup v1 (pids / memory / cpu) + rlimit (nofile / nproc / as)
# 深绑定一个进程树；幂等、可附加(--attach)、可清理(--clean)、可打印当前值。
#
# 子命令:
#   print                                  打印组存在性 / 限制值 / 当前用量
#   create                                 创建 cgroup 组目录（幂等，mkdir -p）
#   limits [--pids N] [--mem 64M] [--memsw 64M] [--cpu 50%]
#          [--nofile N] [--nproc N] [--as 256M]    写入 cgroup 限制（幂等，值相同不重写）
#   run [limits 选项] [--keep] -- CMD [ARG...]
#                                          创建组+设限，把整棵新进程树放进组并运行 CMD
#   attach PID [--tree]                    把 PID（默认含其全部后代）移入各组
#   clean                                  把残留任务移回控制器根并删除组目录
#
# 无 root 模式:
#   --rlimit-only attach PID [--tree]      只对 PID 树 prlimit（nofile/nproc/as），
#                                           不建 cgroup、不探测控制器、不要求 root。
#                                           降限（≤ 现有值）对自己的同 uid 进程/子进程无需特权，
#                                           所以 deep 档在无 root 时仍能生效；跨 uid 才需降级通道。
#                                           `--rlimit-only PID`（省略 attach）等价。
#                                           注意：本脚本自身是 bash 脚本且依赖 `prlimit`。
#                                           Android 真机两者都没有（只有 /system/bin/sh 的 mksh，
#                                           没有 prlimit 二进制）→ 那条路上 server/start.js 不调本脚本，
#                                           改用 `sh -c 'ulimit …; exec "$0" "$@"'` 在 dsh 子进程 exec 前设限
#                                           （见 server/start.js 的 planRlimitExecution/buildShRlimitWrapper
#                                            与 control/deep-gaps-report.md §2.6）。
#
# 全局: -g/--name NAME  组名（默认 $DSH_CGROUP_NAME 或 dsh-cgroup）
#
# 权限: 本环境 uid0 也可能没有 CAP_SYS_ADMIN(CapEff=0)，直接写 cgroupfs 会 EPERM。
#       每个写操作先试直接写，失败后按 DSH_CGROUP_PRIV=auto|direct|tsu|sudo|su
#       自动降级（auto 依次探测 direct → tsu → sudo → su，用 mkdir+rmdir 探针实测）。
#
# env 覆盖: DSH_CGROUP_PRIV, DSH_CGROUP_NAME, DSH_CGROUP_PIDS_DIR,
#           DSH_CGROUP_MEMORY_DIR, DSH_CGROUP_CPU_DIR
set -uo pipefail

NAME=${DSH_CGROUP_NAME:-dsh-cgroup}
PIDS_MAX=""; MEM_MAX=""; MEMSW_MAX=""; CPU_PCT=""; NOFILE=""; NPROC=""; AS_LIMIT=""
KEEP=0; TREE_ONLY_LEADER=0; ATTACH_TREE=1; RLIMIT_ONLY=0
SUB=""; CMD=()
PRIV_MODE=""
PRIV_OPS=0
declare -A CTRL=() GROUPDIR=()

log()  { printf '[deep-cgroup] %s\n' "$*" >&2; }
die()  { printf '[deep-cgroup] ERROR: %s\n' "$*" >&2; exit 1; }
now_ms(){ date +%s%3N; }
sq()   { printf "'%s'" "${1//\'/\'\\\'\'}"; }

usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "$0"; exit "${1:-0}"; }

# ---------------------------------------------------------------- 控制器发现
find_controllers() {
  local base cand real
  for base in /sys/fs/cgroup /dev; do
    [ -d "$base" ] || continue
    for cand in "$base"/*; do
      [ -d "$cand" ] || continue
      real=$(readlink -f "$cand")
      if [ -z "${CTRL[pids]:-}" ] && [ -f "$real/pids.max" ]; then CTRL[pids]=$real; fi
      if [ -z "${CTRL[memory]:-}" ] && [ -f "$real/memory.limit_in_bytes" ]; then CTRL[memory]=$real; fi
      if [ -z "${CTRL[cpu]:-}" ] && [ -f "$real/cpu.cfs_quota_us" ]; then CTRL[cpu]=$real; fi
    done
  done
  [ -n "${DSH_CGROUP_PIDS_DIR:-}" ]   && CTRL[pids]=$DSH_CGROUP_PIDS_DIR
  [ -n "${DSH_CGROUP_MEMORY_DIR:-}" ] && CTRL[memory]=$DSH_CGROUP_MEMORY_DIR
  [ -n "${DSH_CGROUP_CPU_DIR:-}" ]    && CTRL[cpu]=$DSH_CGROUP_CPU_DIR
  for c in pids memory cpu; do
    [ -n "${CTRL[$c]:-}" ] || die "找不到 $c 控制器挂载点（cgroup v1 未挂载？）"
    GROUPDIR[$c]="${CTRL[$c]}/$NAME"
  done
}

# ---------------------------------------------------------------- 权限降级
priv_probe_mode() { # $1=direct|tsu|sudo|su
  local mode=$1 probe snippet
  probe="${CTRL[pids]}/.dshcg-probe-$$"
  snippet="mkdir -p $(sq "$probe") && rmdir $(sq "$probe")"
  case $mode in
    direct) bash -c "$snippet" ;;
    tsu)    command -v tsu  >/dev/null || return 1; tsu -c "$snippet" ;;
    sudo)   command -v sudo >/dev/null || return 1; sudo -n bash -c "$snippet" ;;
    su)     command -v su   >/dev/null || return 1; su -c "$snippet" ;;
    *) return 1 ;;
  esac >/dev/null 2>&1
}

select_priv() {
  local want=${DSH_CGROUP_PRIV:-auto} m
  if [ "$want" != auto ]; then
    if priv_probe_mode "$want"; then PRIV_MODE=$want; else
      log "warn: DSH_CGROUP_PRIV=$want 探针失败，仍按该模式尝试（写入可能失败）"
      PRIV_MODE=$want
    fi
    return
  fi
  for m in direct tsu sudo su; do
    if priv_probe_mode "$m"; then PRIV_MODE=$m; break; fi
  done
  [ -n "$PRIV_MODE" ] || PRIV_MODE=none
  [ "$PRIV_MODE" = none ] && log "warn: 无可用写权限通道（direct/tsu/sudo/su 全部失败）"
}

priv_sh() {
  PRIV_OPS=$((PRIV_OPS+1))
  case $PRIV_MODE in
    direct) bash -c "$1" ;;
    tsu)    tsu -c "$1" ;;
    sudo)   sudo -n bash -c "$1" ;;
    su)     su -c "$1" ;;
    *)      return 127 ;;
  esac
}

# 先试直接写（无特权通道时省一次 fork），失败再降级
cg_mkdir() { local d=$1; mkdir -p "$d" 2>/dev/null && return 0; priv_sh "mkdir -p $(sq "$d")"; }
cg_rmdir() { local d=$1; rmdir "$d" 2>/dev/null && return 0; priv_sh "rmdir $(sq "$d")"; }
cg_read()  { cat "$1" 2>/dev/null; }

cg_write() { # file value
  local f=$1 v=$2
  ( printf '%s\n' "$v" >"$f" ) 2>/dev/null && return 0
  priv_sh "printf '%s\\n' $(sq "$v") > $(sq "$f")"
}

cg_write_pids() { # file pid...
  local f=$1; shift
  [ $# -gt 0 ] || return 0
  ( printf '%s\n' "$@" >"$f" ) 2>/dev/null && return 0
  local q="" p; for p in "$@"; do q+=" $(sq "$p")"; done
  priv_sh "printf '%s\\n'$q > $(sq "$f")"
}

# ---------------------------------------------------------------- 工具
parse_size() { # 64M -> 67108864
  local v=$1 n suf
  n=$(printf '%s' "$v" | tr -cd '0-9'); suf=$(printf '%s' "$v" | tr -d '0-9')
  [ -n "$n" ] || return 1
  case ${suf^^} in
    ''|B)   printf '%s' "$n" ;;
    K|KB)   printf '%s' $((n*1024)) ;;
    M|MB)   printf '%s' $((n*1024*1024)) ;;
    G|GB)   printf '%s' $((n*1024*1024*1024)) ;;
    *)      return 1 ;;
  esac
}

proc_tree() { # 打印 PID 及其全部后代（含自身）
  local root=$1
  awk 'FNR==1{ f=FILENAME; sub("/proc/","",f); sub("/stat","",f);
              i=index($0,")"); rest=substr($0,i+2); split(rest,a," "); print a[2], f }' \
      /proc/[0-9]*/stat 2>/dev/null | \
  awk -v root="$root" '{ par[$2]=$1 }
    END{ if (!(root in par) && root!="") { print root; exit }
         print root; n=1; q[1]=root
         for (i=1;i<=n;i++) for (p in par) if (par[p]==q[i]) { print p; q[++n]=p } }'
}

set_val() { # file target [label]
  local f=$1 tgt=$2 cur
  cur=$(cg_read "$f")
  if [ "$cur" = "$tgt" ]; then printf '  = %-26s %s (unchanged)\n' "${f##*/}" "$tgt"; return 0; fi
  if cg_write "$f" "$tgt"; then printf '  ~ %-26s %s -> %s\n' "${f##*/}" "${cur:-<empty>}" "$tgt"; return 0; fi
  printf '  ! %-26s write failed (%s)\n' "${f##*/}" "$f" >&2; return 1
}

# ---------------------------------------------------------------- 子命令
cmd_create() {
  local c fail=0
  for c in pids memory cpu; do
    if [ -d "${GROUPDIR[$c]}" ]; then printf '  = %s (exists)\n' "${GROUPDIR[$c]}"
    elif cg_mkdir "${GROUPDIR[$c]}"; then printf '  + %s\n' "${GROUPDIR[$c]}"
    else printf '  ! mkdir failed: %s\n' "${GROUPDIR[$c]}" >&2; fail=1; fi
  done
  return $fail
}

apply_limits() {
  local fail=0 period quota pct
  [ -d "${GROUPDIR[pids]}" ] && [ -n "$PIDS_MAX" ] && { set_val "${GROUPDIR[pids]}/pids.max" "$PIDS_MAX" || fail=1; }
  if [ -n "$MEM_MAX" ]; then
    set_val "${GROUPDIR[memory]}/memory.limit_in_bytes" "$(parse_size "$MEM_MAX" || die "bad --mem $MEM_MAX")" || fail=1
  fi
  if [ -n "$MEMSW_MAX" ]; then  # memory+swap 上限（有 swap/zram 的设备必须一起限，否则匿名页被换出而不 OOM）
    set_val "${GROUPDIR[memory]}/memory.memsw.limit_in_bytes" "$(parse_size "$MEMSW_MAX" || die "bad --memsw $MEMSW_MAX")" || fail=1
  fi
  if [ -n "$CPU_PCT" ]; then
    pct=${CPU_PCT%\%}
    period=$(cg_read "${CTRL[cpu]}/cpu.cfs_period_us"); period=${period:-100000}
    set_val "${GROUPDIR[cpu]}/cpu.cfs_period_us" "$period" || fail=1
    quota=$(( pct * period / 100 ))
    set_val "${GROUPDIR[cpu]}/cpu.cfs_quota_us" "$quota" || fail=1
  fi
  return $fail
}

build_prlimit_args() {
  PRLIMIT_ARGS=()
  [ -n "$NOFILE" ] && PRLIMIT_ARGS+=(--nofile="$NOFILE:$NOFILE")
  [ -n "$NPROC" ]  && PRLIMIT_ARGS+=(--nproc="$NPROC:$NPROC")
  if [ -n "$AS_LIMIT" ]; then
    local b; b=$(parse_size "$AS_LIMIT") || die "bad --as $AS_LIMIT"
    PRLIMIT_ARGS+=(--as="$b:$b")
  fi
}

attach_pids() { # pid...  写入三个控制器的 cgroup.procs
  local c p ok=0 bad=0
  [ $# -gt 0 ] || return 1
  for c in pids memory cpu; do
    for p in "$@"; do
      [ -d "/proc/$p" ] || { bad=$((bad+1)); continue; }
      if cg_write_pids "${GROUPDIR[$c]}/cgroup.procs" "$p"; then ok=$((ok+1)); else bad=$((bad+1)); fi
    done
  done
  return 0
}

apply_prlimit_pid() { # pid  给已存在进程树打 rlimit（降限无需特权；跨用户需降级通道）
  local p=$1 q=""
  [ ${#PRLIMIT_ARGS[@]} -gt 0 ] || return 0
  prlimit --pid "$p" "${PRLIMIT_ARGS[@]}" 2>/dev/null && return 0
  for a in "${PRLIMIT_ARGS[@]}"; do q+=" $(sq "$a")"; done
  priv_sh "prlimit --pid $(sq "$p")$q"
}

verify_membership() { # pid
  local p=$1 line
  line=$(cg_read "/proc/$p/cgroup" | tr '\n' ' ')
  printf '  /proc/%s/cgroup: %s\n' "$p" "${line:-<none>}"
  case "$line" in *"/$NAME"*) return 0 ;; *) return 1 ;; esac
}

cmd_attach() {
  local pid=$1 pids rc=0
  [ -d "/proc/$pid" ] || die "PID $pid 不存在"
  if [ "$ATTACH_TREE" = 1 ]; then
    pids=$(proc_tree "$pid")
  else
    pids=$pid
  fi
  printf '  attach tree: %s\n' "$(printf '%s' "$pids" | tr '\n' ' ')"
  attach_pids $pids
  if [ ${#PRLIMIT_ARGS[@]} -gt 0 ]; then
    local p; for p in $pids; do apply_prlimit_pid "$p" || log "warn: prlimit --pid $p 失败"; done
    printf '  prlimit applied: %s\n' "${PRLIMIT_ARGS[*]}"
  fi
  verify_membership "$pid" || rc=1
  return $rc
}

cmd_run() {
  [ ${#CMD[@]} -gt 0 ] || die "run: 缺少命令（用法: run [limits] -- CMD [ARG...]）"
  local t0 tcreate tlimits tattach t1 rundir gpid="" pid rc=0 i
  t0=$(now_ms); cmd_create >/dev/null || die "创建 cgroup 组失败"; t1=$(now_ms); tcreate=$((t1-t0))
  t0=$(now_ms); apply_limits || log "warn: 部分 cgroup 限制写入失败（见上）"; t1=$(now_ms); tlimits=$((t1-t0))

  rundir=$(mktemp -d "${TMPDIR:-/tmp}/deep-cgroup-run.XXXXXX")
  cat > "$rundir/gate.sh" <<'GATE'
#!/usr/bin/env bash
set -u
printf '%s\n' "$$" > "$DCG_RUN/pid"
while [ ! -e "$DCG_RUN/go" ]; do sleep 0.02; done
exec "$@"
GATE
  chmod +x "$rundir/gate.sh"
  export DCG_RUN=$rundir

  # 先把 gate 进程起在组外，拿到 PID 后移入组，再放行 -> 整棵树（含后续 bash 子进程）都在组内
  if [ ${#PRLIMIT_ARGS[@]} -gt 0 ]; then
    prlimit "${PRLIMIT_ARGS[@]}" -- "$rundir/gate.sh" "${CMD[@]}" & pid=$!
  else
    "$rundir/gate.sh" "${CMD[@]}" & pid=$!
  fi

  t0=$(now_ms)
  for i in $(seq 1 500); do
    gpid=$(cg_read "$rundir/pid"); [ -n "$gpid" ] && break; sleep 0.01
  done
  [ -n "$gpid" ] || die "gate 进程未上报 PID"
  attach_pids "$gpid"
  verify_membership "$gpid" || log "warn: gate PID 未出现在组内"
  t1=$(now_ms); tattach=$((t1-t0))

  : > "$rundir/go"
  wait "$pid"; rc=$?
  printf '\n[exit] %s\n' "$rc"
  printf '[timing_ms] create=%s limits=%s attach=%s priv_ops=%s\n' "$tcreate" "$tlimits" "$tattach" "$PRIV_OPS"
  cmd_print
  rm -rf "$rundir"
  if [ "$KEEP" = 1 ]; then log "保留组（--keep）：$NAME"; else cmd_clean; fi
  return $rc
}

cmd_print() {
  local c f v
  for c in pids memory cpu; do
    printf '## controller=%s group=%s\n' "$c" "${GROUPDIR[$c]}"
    if [ ! -d "${GROUPDIR[$c]}" ]; then printf '  (组不存在)\n'; continue; fi
    case $c in
      pids)   for f in pids.max pids.current pids.events; do [ -f "${GROUPDIR[$c]}/$f" ] && printf '  %-24s %s\n' "$f" "$(cg_read "${GROUPDIR[$c]}/$f" | tr '\n' ' ')"; done ;;
      memory) for f in memory.limit_in_bytes memory.usage_in_bytes memory.max_usage_in_bytes memory.failcnt \
                      memory.memsw.limit_in_bytes memory.memsw.usage_in_bytes memory.memsw.max_usage_in_bytes memory.memsw.failcnt \
                      memory.oom_control memory.swap.events; do
                [ -f "${GROUPDIR[$c]}/$f" ] && printf '  %-24s %s\n' "$f" "$(cg_read "${GROUPDIR[$c]}/$f" | tr '\n' ' | ')"; done ;;
      cpu)    for f in cpu.cfs_period_us cpu.cfs_quota_us cpu.stat cpuacct.usage; do
                [ -f "${GROUPDIR[$c]}/$f" ] && printf '  %-24s %s\n' "$f" "$(cg_read "${GROUPDIR[$c]}/$f" | tr '\n' ' ')"; done ;;
    esac
    v=$(cg_read "${GROUPDIR[$c]}/cgroup.procs" | tr '\n' ' ')
    printf '  %-24s %s\n' "cgroup.procs" "${v:-<empty>}"
  done
  printf '## rlimits(this shell): nofile=%s nproc=%s as=%s\n' \
    "$(ulimit -n)" "$(ulimit -u)" "$(ulimit -v)"
  printf '## priv_mode=%s priv_ops=%s\n' "$PRIV_MODE" "$PRIV_OPS"
}

cmd_clean() {
  local c g tasks p removed=0
  for c in pids memory cpu; do
    g=${GROUPDIR[$c]}
    if [ ! -d "$g" ]; then printf '  - %s (none)\n' "$g"; continue; fi
    tasks=$(cg_read "$g/cgroup.procs")
    if [ -n "$tasks" ]; then
      log "组 $g 仍有任务，移回控制器根: $(printf '%s' "$tasks" | tr '\n' ' ')"
      for p in $tasks; do cg_write_pids "${CTRL[$c]}/cgroup.procs" "$p" || log "warn: 移出 $p 失败"; done
    fi
    if cg_rmdir "$g"; then printf '  x %s (removed)\n' "$g"; removed=$((removed+1))
    else printf '  ! %s (remove failed, 残留任务?)\n' "$g" >&2; fi
  done
  printf '  removed=%s\n' "$removed"
}

# ---------------------------------------------------------------- rlimit-only（无 root / 无 cgroup）
# 只做一件事：对目标 pid 树逐进程 prlimit。不建组、不读写 cgroupfs、不做特权探测
# （因此不需要 root，也不会触发 tsu/sudo/su）。降限对自己或自己的子进程（同 uid）合法。
cmd_rlimit_only() {
  local pid=$1 pids p ok=0 bad=0 rc=0 f
  [ -n "$pid" ] || die "rlimit-only: 需要目标 PID（用法: deep-cgroup.sh --rlimit-only attach PID [--tree]）"
  [ -d "/proc/$pid" ] || die "rlimit-only: PID $pid 不存在"
  [ ${#PRLIMIT_ARGS[@]} -gt 0 ] || die "rlimit-only: 未给 rlimit 选项（--nofile/--nproc/--as 至少一个）"
  if [ "$ATTACH_TREE" = 1 ]; then pids=$(proc_tree "$pid"); else pids=$pid; fi
  printf '[rlimit-only] pid=%s uid=%s tree_size=%s\n' "$pid" "$(id -u)" "$(printf '%s\n' "$pids" | grep -c .)" >&2
  for p in $pids; do
    [ -d "/proc/$p" ] || continue
    if apply_prlimit_pid "$p"; then ok=$((ok+1)); else bad=$((bad+1)); log "warn: prlimit --pid $p 失败"; fi
  done
  # 取证：直接读每个 pid 的 /proc/<pid>/limits（内核侧真值，不依赖 prlimit 自报）
  for p in $pids; do
    [ -r "/proc/$p/limits" ] || continue
    while IFS= read -r f; do printf '[rlimit-only] pid=%s %s\n' "$p" "$f" >&2
    done < <(grep -E 'Max open files|Max processes|Max address space' "/proc/$p/limits")
  done
  printf '[rlimit-only] applied %s（ok=%s fail=%s，cgroup=none root=not-required）\n' \
    "${PRLIMIT_ARGS[*]}" "$ok" "$bad" >&2
  [ "$ok" -gt 0 ] || rc=1
  return $rc
}

# ---------------------------------------------------------------- 参数解析
while [ $# -gt 0 ]; do
  case $1 in
    -g|--name) NAME=$2; shift 2 ;;
    --name=*)  NAME=${1#*=}; shift ;;
    --pids)    PIDS_MAX=$2; shift 2 ;;
    --mem)     MEM_MAX=$2; shift 2 ;;
    --memsw)   MEMSW_MAX=$2; shift 2 ;;
    --cpu)     CPU_PCT=$2; shift 2 ;;
    --nofile)  NOFILE=$2; shift 2 ;;
    --nproc)   NPROC=$2; shift 2 ;;
    --as)      AS_LIMIT=$2; shift 2 ;;
    --keep)    KEEP=1; shift ;;
    --tree)    ATTACH_TREE=1; shift ;;
    --no-tree) ATTACH_TREE=0; shift ;;
    --rlimit-only) RLIMIT_ONLY=1; shift ;;
    --)        shift; CMD=("$@"); break ;;
    -h|--help) usage 0 ;;
    create|limits|run|attach|print|clean)
      [ -z "$SUB" ] && SUB=$1 || CMD+=("$1"); shift
      if [ "$SUB" = attach ] && [ ${#CMD[@]} -eq 0 ] && [ $# -gt 0 ]; then CMD=("$1"); shift; fi ;;
    *) CMD+=("$1"); shift ;;
  esac
done

# rlimit-only 允许 `--rlimit-only PID` 这种省略 attach 的写法（PID 直接进 CMD）
if [ "$RLIMIT_ONLY" = 1 ] && [ -z "$SUB" ] && [ ${#CMD[@]} -gt 0 ]; then SUB=attach; fi
[ -n "$SUB" ] || usage 1

if [ "$RLIMIT_ONLY" = 1 ]; then
  build_prlimit_args
  case $SUB in
    attach) cmd_rlimit_only "${CMD[0]:-}"; exit $? ;;
    *)      die "--rlimit-only 只能配 attach（或直接给 PID），不能配 $SUB（该模式不建 cgroup）" ;;
  esac
fi

find_controllers
select_priv
build_prlimit_args

case $SUB in
  create) cmd_create ;;
  limits) apply_limits ;;
  run)    cmd_run ;;
  attach) [ ${#CMD[@]} -gt 0 ] || die "attach 需要 PID"; cmd_attach "${CMD[0]}" ;;
  print)  cmd_print ;;
  clean)  cmd_clean ;;
  *)      usage 1 ;;
esac
