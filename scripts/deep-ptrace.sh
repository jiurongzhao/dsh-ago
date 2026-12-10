#!/usr/bin/env bash
# deep-ptrace.sh — 刀 C4：ptrace 路径级 supervisor（openat/openat2/connect/execve/execveat）的
#                 构建/运行/自检/取证/可行性探测
#
# 子命令:
#   build [--android]        编译 host glibc 产物（默认）或 android-arm64 交叉产物
#   selftest                 自检：能不能 attach + 改寄存器 + 把 EACCES 交付给目标
#   run [选项] -- CMD [ARG]  带策略启动子进程（不做取证整理，直接看原始输出）
#   evidence                 跑完整验收矩阵，原始日志 → native/ptrace-supervisor/test-output/
#   bench [N]                开销：每 syscall 停一次的代价 + node 启动开销
#   info                     环境可行性：ptrace_scope / CapEff / uid / SELinux / 产物
#
# run 选项:
#   --read P    读白名单前缀（':' 或 ';' 分隔，可重复）
#   --write P   写意图白名单前缀（不配 = 一律拒写）
#   --exec P    可执行文件白名单前缀（不配 = 不限制）
#   --connect S connect 白名单（host:port / host / :port / *:port / /unix/path，可重复）
#   --mode M    enforce（默认）| audit（只审计不拒）
#   --audit F   审计 JSONL 文件（不给则只打 stderr）
#   --allow-audit  审计里连放行也记
#   --quiet     不打逐条 stderr 日志
#
# 语义（一句话）: **配了哪类才管哪类**；READ 配了就默认拒读（命中前缀才放行）；写意图必须命中
# WRITE，WRITE 没配就一律拒写。路径按「realpath 规范路径优先」判定，字面命中而规范路径不命中
# 记 symlink-escape；任何解析失败一律 fail-open 并留审计。
#
# 本容器（Cortex 终端壳）实测注意:
#   * 被 exec 的目标走的是容器的多级 exec（libcortex-exec.so），tracee 看到的 ELF 路径是
#     ${CORTEX_ROOT} 前缀的规范形式，所以白名单里要同时给「宿主写法」和「tracee 写法」；
#     本脚本用 alias_forms() 自动补全（真机/正常 Linux 上两者相同，不会多出条目）。
#   * 容器里所有 syscall-stop 都是 sig=5 且没有 0x80 位（不遵守 PTRACE_O_TRACESYSGOOD），
#     supervisor 有自适应判据，真内核仍然走 0x80 快路径。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../native/ptrace-supervisor" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
BIN_HOST="$HERE/build/ptrace-supervisor"
BIN_ANDROID="$HERE/build/android-arm64/ptrace-supervisor"
TEST_DIR="$HERE/test"
OUTDIR="$HERE/test-output"
NODE="${NODE:-/opt/node26/bin/node}"
PORT_OK="${DSHAGO_PORT_OK:-45997}"
PORT_NO="${DSHAGO_PORT_NO:-45996}"
# 容器虚拟根：tracee 侧路径 = ${CORTEX_ROOT}${宿主路径}（仅本容器存在该别名）
CORTEX_ROOT="${CORTEX_ROOT:-/data/user/0/org.cortex.terminal/files/cortex}"
[ -d "$CORTEX_ROOT" ] || CORTEX_ROOT=""

log() { printf '[deep-ptrace] %s\n' "$*" >&2; }
die() { printf '[deep-ptrace] ERROR: %s\n' "$*" >&2; exit 1; }

usage() { sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; }

# 宿主写法 + tracee 写法（容器虚拟根别名）；真机上这两者通常相同。
alias_forms() {
  local p out=()
  for p in "$@"; do
    out+=("$p")
    [ -n "$CORTEX_ROOT" ] && out+=("${CORTEX_ROOT}${p}")
  done
  local IFS=':'; printf '%s' "${out[*]}"
}

banner() { printf '\n\033[1;36m===== %s =====\033[0m\n' "$*"; }

need_bin_android() {
  [ -x "$BIN_ANDROID" ] || die "缺 Android 产物：$BIN_ANDROID（先跑 scripts/deep-ptrace.sh build --android）"
}

need_bin() {
  [ -x "$BIN_HOST" ] || die "缺 host 产物：$BIN_HOST（先跑 scripts/deep-ptrace.sh build）"
}

# 目标文件是否已构建（静态取证目标）
need_target() {
  [ -x "$TEST_DIR/$1" ] || die "缺取证目标：$TEST_DIR/$1（先跑 scripts/deep-ptrace.sh build）"
}

# ---------------------------------------------------------------- build
cmd_build() {
  local android=0
  case "${1:-}" in --android) android=1 ;; esac
  if [ "$android" = 1 ]; then
    log "交叉编译 android-arm64"
    "$HERE/build-android-arm64.sh"
  else
    log "编译 host glibc 产物 + 静态取证目标"
    "$HERE/build-host-glibc.sh"
  fi
}

# ---------------------------------------------------------------- selftest
cmd_selftest() {
  need_bin
  local path="${1:-${TMPDIR:-/tmp}/dshago-ptrace-selftest.tmp}"
  "$BIN_HOST" --selftest "$path"
  local rc=$?
  [ $rc -eq 0 ] && log "自检通过：可 attach、可改寄存器、拒绝以 EACCES(13) 交付" \
                || log "自检未通过（exit=$rc）：本环境 supervisor 不可用，start.js 会安静 skip"
  return $rc
}

# ---------------------------------------------------------------- run
cmd_run() {
  need_bin
  local -a args=()
  local audit="" quiet=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --read) args+=(--read "$2"); shift 2 ;;
      --write) args+=(--write "$2"); shift 2 ;;
      --exec) args+=(--exec "$2"); shift 2 ;;
      --connect) args+=(--connect "$2"); shift 2 ;;
      --connect-mode) args+=(--connect-mode "$2"); shift 2 ;;
      --fastpath) args+=(--fastpath "$2"); shift 2 ;;
      --mode) args+=(--mode "$2"); shift 2 ;;
      --audit) audit="$2"; args+=(--audit "$2"); shift 2 ;;
      --allow-audit) args+=(--audit-allow 1); shift ;;
      --quiet) quiet=1; args+=(--quiet); shift ;;
      --verbose) args+=(--verbose); shift ;;
      --) shift; break ;;
      -h|--help) usage; return 0 ;;
      *) die "未知参数: $1" ;;
    esac
  done
  [ $# -gt 0 ] || die "缺少 -- CMD"
  [ "$quiet" = 1 ] || log "启动: ${args[*]} -- $*"
  "$BIN_HOST" "${args[@]}" -- "$@"
  local rc=$?
  [ -n "$audit" ] && log "审计: $audit（$(wc -l <"$audit" 2>/dev/null || echo 0) 行）"
  log "退出码=$rc"
  return $rc
}

# ---------------------------------------------------------------- info
# ---------------------------------------------------------------- bionic 本地复现
# 为什么需要它：容器对「动态 ELF 的 exec」会强行套 glibc ld-linux（并加 LD_PRELOAD hook），
# android/bionic 产物因此永远起不来，真机专属问题（bionic linker 行为、libc 差异）在本地
# 无法复现。用静态启动器（静态 ELF 不走 hook）+ 真 /system/bin/linker64 就能跑真的 bionic。
# 需要：/system/bin/linker64（Android 设备/本容器都有）；非 Android 环境直接说不可用。
cmd_bionic() {
  need_bin_android
  [ -x /system/bin/linker64 ] || die "没有 /system/bin/linker64：本机不是 Android 环境，bionic 复现不可用"
  local launcher="$OUTDIR/execlaunch-static"
  mkdir -p "$OUTDIR"
  cat > "$OUTDIR/execlaunch-static.c" <<'EOF'
/* 静态启动器：execv(argv[1], &argv[1])；顺手清掉容器注入的 LD_*（会让 bionic 找错 libc）。 */
#include <unistd.h>
#include <stdlib.h>
#include <stdio.h>
int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s <prog> [args...]\n", argv[0]); return 2; }
  unsetenv("LD_LIBRARY_PATH");
  unsetenv("LD_PRELOAD");
  execv(argv[1], &argv[1]);
  perror("execv");
  return 127;
}
EOF
  [ -x "$launcher" ] || { gcc -static -O2 -o "$launcher" "$OUTDIR/execlaunch-static.c" || die "静态启动器编译失败"; }
  # bionic 进程看的是**真实**文件系统（没有容器的路径虚拟化），所以给它的路径要带 $CORTEX_ROOT
  local real_bin="$BIN_ANDROID"
  [ -n "$CORTEX_ROOT" ] && real_bin="${CORTEX_ROOT}${BIN_ANDROID}"
  local real_tmp="${CORTEX_ROOT}/tmp"
  [ -n "$CORTEX_ROOT" ] || real_tmp="/tmp"
  if [ "${1:-}" = "--" ]; then
    shift
    log "bionic 执行：${1:-?}（在真 /system/bin/linker64 下）"
    "$launcher" /system/bin/linker64 "$real_bin" "$@"
    return $?
  fi
  log "bionic 自检：$real_bin"
  "$launcher" /system/bin/linker64 "$real_bin" --selftest "$real_tmp/dshago-ptrace-bionic-selftest.tmp"
}

cmd_info() {
  local ok=0
  echo "== 环境 =="
  echo "  uname:        $(uname -sr)  arch=$(uname -m)"
  echo "  uid/gid:      $(id -u)/$(id -g)  ($(id -un 2>/dev/null || echo ?))"
  if [ -r /proc/self/status ]; then
    awk '/^CapEff/{print "  CapEff:       "$2}' /proc/self/status
    awk '/^Seccomp/{print "  Seccomp:      "$2}' /proc/self/status
  fi
  if [ -e /proc/sys/kernel/yama/ptrace_scope ]; then
    echo "  yama scope:   $(cat /proc/sys/kernel/yama/ptrace_scope)（>0 会限制非父子 attach）"
  else
    echo "  yama scope:   (无 /proc/sys/kernel/yama/ptrace_scope —— 内核未开 yama 或本容器视图不可见)"
  fi
  echo "  SELinux:      $(command -v getenforce >/dev/null && getenforce 2>/dev/null || echo '(无 getenforce)')"
  echo "  /proc/pid/mem: $([ -r /proc/self/mem ] && echo 可读 || echo 不可读)"
  echo "  SYS_ptrace:   $(grep -m1 '__NR_ptrace' /usr/include/asm-generic/unistd.h 2>/dev/null | awk '{print $3}' || echo '?')（supervisor 一律走 syscall()，不走 libc ptrace 包装）"
  echo
  echo "== 产物 =="
  for f in "$BIN_HOST" "$BIN_ANDROID"; do
    if [ -f "$f" ]; then
      printf '  %-70s %s bytes  %s\n' "$f" "$(stat -c%s "$f")" "$(file -b "$f" | cut -c1-60)"
    else
      printf '  %-70s (缺)\n' "$f"
    fi
  done
  for t in target-openat target-openat2 target-connect target-threads; do
    printf '  %-70s %s\n' "$TEST_DIR/$t" "$([ -x "$TEST_DIR/$t" ] && echo 就绪 || echo '(缺，先 build)')"
  done
  echo
  echo "== 自检 =="
  "$BIN_HOST" --selftest "${TMPDIR:-/tmp}/dshago-ptrace-selftest.tmp" || ok=$?
  [ $ok -eq 0 ] && echo "  → 本环境可用（start.js 会 [deep] ptrace=on）" || echo "  → 本环境不可用（start.js 会 [deep] ptrace=skip）"
  return 0
}

# ---------------------------------------------------------------- bench
cmd_bench() {
  need_bin
  local n="${1:-20000}"
  local bench_c="/tmp/dshago-ptrace-bench-open.c" bench_bin="/tmp/dshago-ptrace-bench-open"
  cat > "$bench_c" <<'EOF'
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>
static double ms(void){ struct timespec ts; clock_gettime(CLOCK_MONOTONIC,&ts); return ts.tv_sec*1000.0+ts.tv_nsec/1e6; }
int main(int argc,char**argv){ const char*p=argc>1?argv[1]:"/etc/hostname"; int n=argc>2?atoi(argv[2]):20000;
  double t0=ms(); int ok=0; for(int i=0;i<n;i++){ int fd=open(p,O_RDONLY); if(fd>=0){close(fd);ok++;} }
  printf("opens=%d ok=%d loop_ms=%.1f us_per_open=%.1f\n",n,ok,ms()-t0,(ms()-t0)*1000.0/n); return 0; }
EOF
  gcc -O2 -static -o "$bench_bin" "$bench_c" || { log "bench 编译失败"; return 1; }
  local AL; AL="$(alias_forms "$TEST_DIR")"
  local READ_FAST="/etc:/tmp:$AL"
  local READ_DENY="$AL:/tmp"
  best_of() { local best=999999 i t0 t1 ms; for ((i=0;i<9;i++)); do t0=$(date +%s%N); "$@" >/dev/null 2>&1; t1=$(date +%s%N); ms=$(( (t1-t0)/1000000 )); [ "$ms" -lt "$best" ] && best=$ms; done; echo "$best"; }
  # supervisor 自报的 stop 次数（stderr 的 done 行）：快路径 vs 回退路径的「停多少次」证据。
  stops_of() {
    "$@" 2>&1 >/dev/null | grep -o 'stops=[0-9]* seccomp_events=[0-9]* fastpath=[a-z]*' | tail -1
  }
  banner "固定开销（/bin/true 启动，9 次取最小）"
  echo "  baseline   : $(best_of /bin/true) ms"
  echo "  fastpath   : $(best_of "$BIN_HOST" --quiet -- /bin/true) ms"
  echo "  syscall    : $(DSHAGO_PTRACE_FASTPATH=0 best_of "$BIN_HOST" --quiet -- /bin/true) ms"
  banner "openat 微基准（$n 次，程序内计时；us/次越低越好）"
  echo "  baseline       : $("$bench_bin" /etc/hostname "$n")"
  echo "  fast allow     : $("$BIN_HOST" --quiet --read "$READ_FAST" -- "$bench_bin" /etc/hostname "$n")"
  echo "  syscall allow  : $(DSHAGO_PTRACE_FASTPATH=0 "$BIN_HOST" --quiet --read "$READ_FAST" -- "$bench_bin" /etc/hostname "$n")"
  echo "  fast deny      : $("$BIN_HOST" --quiet --read "$READ_DENY" -- "$bench_bin" /etc/hostname "$n")"
  echo "  syscall deny   : $(DSHAGO_PTRACE_FASTPATH=0 "$BIN_HOST" --quiet --read "$READ_DENY" -- "$bench_bin" /etc/hostname "$n")"
  banner "stop 次数（同一 workload=$n 次 openat，supervisor 自报）"
  echo "  fast allow     : $(stops_of "$BIN_HOST" --read "$READ_FAST" -- "$bench_bin" /etc/hostname "$n")"
  echo "  syscall allow  : $(DSHAGO_PTRACE_FASTPATH=0 stops_of "$BIN_HOST" --read "$READ_FAST" -- "$bench_bin" /etc/hostname "$n")"
  echo "  fast deny      : $(stops_of "$BIN_HOST" --read "$READ_DENY" -- "$bench_bin" /etc/hostname "$n")"
  echo "  syscall deny   : $(DSHAGO_PTRACE_FASTPATH=0 stops_of "$BIN_HOST" --read "$READ_DENY" -- "$bench_bin" /etc/hostname "$n")"
  if [ -x "$NODE" ]; then
    local NODE_READ="${CORTEX_ROOT}:/opt:/usr:/system:/data:/dev:/proc:/sys:/tmp:/etc"
    local NODE_WRITE="${CORTEX_ROOT}/tmp:/tmp:/dev/null"
    banner "node 启动开销（node -e 1，9 次取最小）"
    echo "  baseline   : $(best_of "$NODE" -e 1) ms"
    echo "  fastpath   : $(best_of "$BIN_HOST" --quiet --read "$NODE_READ" --write "$NODE_WRITE" -- "$NODE" -e 1) ms"
    echo "  syscall    : $(DSHAGO_PTRACE_FASTPATH=0 best_of "$BIN_HOST" --quiet --read "$NODE_READ" --write "$NODE_WRITE" -- "$NODE" -e 1) ms"
    echo "  fast stops : $(stops_of "$BIN_HOST" --read "$NODE_READ" --write "$NODE_WRITE" -- "$NODE" -e 1)"
    echo "  syscall stops: $(DSHAGO_PTRACE_FASTPATH=0 stops_of "$BIN_HOST" --read "$NODE_READ" --write "$NODE_WRITE" -- "$NODE" -e 1)"
  fi
}

# ---------------------------------------------------------------- evidence
ev() { # ev <名字> <stdout 文件> <命令行...>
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
  for t in target-openat target-openat2 target-connect target-threads; do need_target "$t"; done
  mkdir -p "$OUTDIR"
  rm -f "$OUTDIR"/*.txt "$OUTDIR"/*.jsonl "$OUTDIR"/summary.json
  local B="$BIN_HOST" T="$TEST_DIR"
  local AL; AL="$(alias_forms "$T")"
  # tracee 侧（容器别名）的库/工具目录：让 sh/cat 这类动态目标能起来
  local RT="${CORTEX_ROOT:+$CORTEX_ROOT/usr/lib:$CORTEX_ROOT/usr/lib/aarch64-linux-gnu:$CORTEX_ROOT/usr/local/lib/aarch64-linux-gnu:$CORTEX_ROOT/lib:$CORTEX_ROOT/lib64:$CORTEX_ROOT/bin:$CORTEX_ROOT/usr/bin:/usr/lib:/usr/bin:/system}"
  # node 的 loader/系统库路径：**不给 $CORTEX_ROOT 本身**（在容器里它就等于虚拟根 "/"，
  # 等于全盘放行，那样这条 node 证据就是假的）。逐目录给，两条别名都带上。
  local LOADER
  LOADER="$(alias_forms /opt):$(alias_forms /usr):$(alias_forms /system):$(alias_forms /data):$(alias_forms /dev):$(alias_forms /proc):$(alias_forms /sys):$(alias_forms /tmp):$(alias_forms /etc)"

  local CR="${CORTEX_ROOT:-}"
  banner "1/18 自检（JSON 里 fastpath= 是快路径是否真的启用）"
  ev selftest "$B" --selftest "${TMPDIR:-/tmp}/dshago-ptrace-selftest.tmp"

  banner "2/18 拒绝读（静态目标自报 errno）"
  ev deny-open "$B" --audit "$OUTDIR/deny-open.jsonl" --read "$AL:/tmp" -- "$T/target-openat" /etc/hostname r

  banner "3/18 允许读（同一目标、白名单加 /etc）"
  ev allow-open "$B" --audit "$OUTDIR/allow-open.jsonl" --read "$AL:/etc:/tmp" -- "$T/target-openat" /etc/hostname r

  banner "4/18 read 精确匹配（'=/etc/hostname' 只放行这一个文件）"
  ev read-exact-allow "$B" --audit "$OUTDIR/read-exact-allow.jsonl" --read "$AL:/tmp" --read "=/etc/hostname" \
    -- "$T/target-openat" /etc/hostname r
  ev read-exact-deny "$B" --audit "$OUTDIR/read-exact-deny.jsonl" --read "$AL:/tmp" --read "=/etc/hostname" \
    -- "$T/target-openat" /etc/shadow r

  banner "5/18 openat2(437) 拒绝"
  ev deny-openat2 "$B" --audit "$OUTDIR/deny-openat2.jsonl" --read "$AL:/tmp" -- "$T/target-openat2" /etc/hostname

  banner "6/18 写意图拒绝（WRITE 未配则一律拒写）"
  ev deny-write "$B" --audit "$OUTDIR/deny-write.jsonl" --read "$AL:/tmp" -- "$T/target-openat" /tmp/dshago-ptrace-should-not-exist.tmp w

  banner "7/18 write 精确匹配（'=.../tmp/xxx' 只放行这一个文件；改名即拒）"
  # 容器里真实 /tmp 对 uid=1000 不可写，所以写测试放在 $CORTEX_ROOT/tmp（同一容器的可写虚拟根）。
  local WEX="$CR/tmp/dshago-ptrace-exact-write.tmp"
  rm -f "$WEX"
  ev write-exact-allow "$B" --audit "$OUTDIR/write-exact-allow.jsonl" --read "$AL" --write "=$WEX" \
    -- "$T/target-openat" "$WEX" w
  rm -f "$WEX"
  ev write-exact-deny "$B" --audit "$OUTDIR/write-exact-deny.jsonl" --read "$AL" --write "=$CR/tmp/other-name.tmp" \
    -- "$T/target-openat" "$WEX" w
  rm -f "$WEX"

  banner "8/18 符号链接逃逸（白名单内软链指向白名单外）"
  ln -sfn /etc/hostname "$T/escape-link"
  ev symlink-escape "$B" --audit "$OUTDIR/symlink-escape.jsonl" --read "$AL:/tmp" -- "$T/target-openat" "$T/escape-link" r

  banner "9/18 子进程/后代跟随（sh -c 起静态目标，命中后代那次 open）"
  ev child-follow "$B" --audit "$OUTDIR/child-follow.jsonl" --read "$AL:/tmp:$RT" -- /bin/sh -c "$T/target-openat /etc/hostname r"

  banner "10/18 多线程跟随（4 个 pthread 各自 open）"
  ev threads "$B" --audit "$OUTDIR/threads.jsonl" --read "$AL:/tmp" -- "$T/target-threads" /etc/hostname 4

  banner "11/18 connect 允许/拒绝（本地监听 $PORT_OK / $PORT_NO；白名单 ⇒ enforce）"
  # 监听用静态目标自带 socket 逻辑太绕，这里用 node 起一个一次性 listener（端口避开 3080/8080）
  "$NODE" -e "const n=require('net');const s=n.createServer(c=>c.end());s.listen($PORT_OK,'127.0.0.1',()=>setTimeout(()=>process.exit(0),4500));" &
  local listener=$!
  sleep 0.7
  ev connect-allow "$B" --audit "$OUTDIR/connect-allow.jsonl" --connect "127.0.0.1:$PORT_OK" -- "$T/target-connect" 127.0.0.1 "$PORT_OK"
  ev connect-deny "$B" --audit "$OUTDIR/connect-deny.jsonl" --connect "127.0.0.1:$PORT_OK" -- "$T/target-connect" 127.0.0.1 "$PORT_NO"

  banner "12/18 connect audit（只审计不拦：未在白名单的端口照样放行）"
  ev connect-audit "$B" --audit "$OUTDIR/connect-audit.jsonl" --connect-audit --connect "127.0.0.1:$PORT_OK" \
    -- "$T/target-connect" 127.0.0.1 "$PORT_NO"

  banner "13/18 connect enforce（DSHAGO_PTRACE_CONNECT=enforce + ALLOW 白名单：拦未列端口）"
  ev connect-enforce-allow env DSHAGO_PTRACE_CONNECT=enforce DSHAGO_PTRACE_CONNECT_ALLOW="127.0.0.1:$PORT_OK" \
    "$B" --audit "$OUTDIR/connect-enforce-allow.jsonl" -- "$T/target-connect" 127.0.0.1 "$PORT_OK"
  ev connect-enforce-deny env DSHAGO_PTRACE_CONNECT=enforce DSHAGO_PTRACE_CONNECT_ALLOW="127.0.0.1:$PORT_OK" \
    "$B" --audit "$OUTDIR/connect-enforce-deny.jsonl" -- "$T/target-connect" 127.0.0.1 "$PORT_NO"
  kill "$listener" 2>/dev/null
  wait "$listener" 2>/dev/null

  banner "14/18 exec 精确匹配（'=目标路径' 放行；不在表里则 exec 被拒）"
  ev exec-exact-allow "$B" --audit "$OUTDIR/exec-exact-allow.jsonl" \
    --read "$AL:/etc:/tmp:$RT" --exec "=$T/target-openat" -- /bin/sh -c "$T/target-openat /etc/hostname r"
  ev exec-exact-deny "$B" --audit "$OUTDIR/exec-exact-deny.jsonl" \
    --read "$AL:/etc:/tmp:$RT" --exec "=/nonexistent/dshago-not-allowlisted" -- /bin/sh -c "$T/target-openat /etc/hostname r"

  banner "15/18 fastpath vs syscall（同一拒绝用例两条路径都要 EACCES；stops 数看 done 行）"
  ev fastpath-deny-open "$B" --read "$AL:/tmp" -- "$T/target-openat" /etc/hostname r
  ev syscall-deny-open env DSHAGO_PTRACE_FASTPATH=0 "$B" --read "$AL:/tmp" -- "$T/target-openat" /etc/hostname r
  ev fastpath-deny-connect "$B" --connect "127.0.0.1:$PORT_OK" -- "$T/target-connect" 127.0.0.1 "$PORT_NO"
  ev syscall-deny-connect env DSHAGO_PTRACE_FASTPATH=0 "$B" --connect "127.0.0.1:$PORT_OK" -- "$T/target-connect" 127.0.0.1 "$PORT_NO"

  banner "16/18 空设备回归（WRITE 未配置 ⇒ 写一律拒，但 /dev/null 必须放行）"
  # 这条专门盯 bionic 那个必崩坑：真机 linker 启动时要写 /dev/null，
  # 若内建豁免被删掉，这条会变成 exit=13/139（而不是 0）。
  ev dev-null-allow "$B" --audit "$OUTDIR/dev-null-allow.jsonl" --read "$(alias_forms "$T")" -- "$T/target-openat" /dev/null w

  banner "17/18 node 真实目标 + 开销"
  if [ -x "$NODE" ]; then
    ev node-baseline "$NODE" -e 'console.log("node-ok", process.version)'
    # 真目标 × 严格白名单：node 本体起来、且**越界写真的被拒**（node 自己抓 errno 打印）
    ev node-supervised "$B" --audit "$OUTDIR/node-supervised.jsonl" \
      --read "$LOADER" --write "$(alias_forms /tmp):/dev/null" --connect "127.0.0.1:*" \
      -- "$NODE" -e 'const fs=require("fs");console.log("node-ok", process.version);try{fs.writeFileSync("/etc/dshago-ptrace-should-not-exist.tmp","x");console.log("node-write=WROTE(坏)")}catch(e){console.log("node-write-blocked",e.code)}'
    # 裸 svc 静态目标（不经 libc）：证明拦的是内核 syscall 入口，不是 libc 包装
    # 注意：容器 exec hook 会在 exec 之后再开一次**目标 ELF 自身**（多级 exec），
    # 所以 READ 必须包含目标自己所在目录，否则目标以 127（cannot open target ELF）死掉。
    ev static-deny "$B" --audit "$OUTDIR/static-deny.jsonl" --read "$(alias_forms "$T"):$(alias_forms /tmp)" \
      -- "$T/target-svc" /etc/hostname
  fi
  local NODE_READ_N="$(alias_forms /opt | cut -d: -f1):/opt:/usr:/system:/data:/dev:/proc:/sys:/tmp:/etc"
  ev fastpath-node-start "$B" --read "$NODE_READ_N" --write "$(alias_forms /tmp):/dev/null" -- "$NODE" -e 1
  ev syscall-node-start env DSHAGO_PTRACE_FASTPATH=0 "$B" --read "$NODE_READ_N" --write "$(alias_forms /tmp):/dev/null" -- "$NODE" -e 1
  cmd_bench 5000 > "$OUTDIR/bench.txt" 2>&1 || log "bench 未跑完（不阻塞，见 bench.txt）"

  banner "18/18 真 bionic 复现（Android 10 / /system/bin/linker64；无 Android 环境则跳过）"
  if [ -x /system/bin/linker64 ] && [ -x "$BIN_ANDROID" ]; then
    cmd_bionic > "$OUTDIR/bionic-selftest.txt" 2>&1
    local brc=$?
    log "bionic-selftest → bionic-selftest.txt（exit=$brc，末行 JSON：$(tail -1 "$OUTDIR/bionic-selftest.txt" | cut -c1-120)）"
  else
    log "跳过 bionic 复现（没有 /system/bin/linker64 或 android 产物）"
  fi

  # 汇总
  python3 - "$OUTDIR" <<'PYEOF'
import json, os, sys, glob
d = sys.argv[1]
summary = {}
for f in sorted(glob.glob(os.path.join(d, '*.jsonl'))):
    rows = []
    for line in open(f):
        line = line.strip()
        if line:
            try: rows.append(json.loads(line))
            except Exception: pass
    name = os.path.basename(f)[:-6]
    summary[name] = {
        'lines': len(rows),
        'deny': sum(1 for r in rows if r['decision'] == 'deny'),
        'allow': sum(1 for r in rows if r['decision'] == 'allow'),
        'bootstrap': sum(1 for r in rows if r.get('reason') == 'pre-exec-bootstrap'),
        'failopen': sum(1 for r in rows if r.get('rule') == 'fail-open'),
        'pids': sorted({r['pid'] for r in rows}),
        'syscalls': sorted({r['syscall'] for r in rows}),
        'rules': sorted({r['rule'] for r in rows if r['rule'] not in ('none', 'fail-open')}),
    }
json.dump(summary, open(os.path.join(d, 'summary.json'), 'w'), indent=2, ensure_ascii=False)
print(json.dumps(summary, indent=2, ensure_ascii=False))
PYEOF
  log "原始证据都在 $OUTDIR/"
}

case "${1:-}" in
  build) shift; cmd_build "$@" ;;
  selftest) shift; cmd_selftest "$@" ;;
  run) shift; cmd_run "$@" ;;
  evidence) shift; cmd_evidence "$@" ;;
  bench) shift; cmd_bench "$@" ;;
  bionic) shift; cmd_bionic "$@" ;;
  info) shift; cmd_info "$@" ;;
  ""|-h|--help) usage ;;
  *) die "未知子命令: $1（见 --help）" ;;
esac
