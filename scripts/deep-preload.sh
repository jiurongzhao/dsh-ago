#!/usr/bin/env bash
# deep-preload.sh — 刀 C3：LD_PRELOAD 路径/host/exec 策略 + 子进程 seccomp denylist 的构建/运行/取证
#
# 子命令:
#   build [--android]        编译 host glibc 库与探针（默认）或 android-arm64 交叉产物
#   fixture                  造测试用 fixture（允许目录/拒绝目录/软链）
#   stage                    把 .so 暂存到 ld.so 真正接受的目录（见下方「为什么」）
#   run [选项] -- CMD [ARG]  带策略启动子进程，打印生效证据 + 拒绝日志
#   evidence                 跑完整验收矩阵，原始日志 → native/preload/test-output/
#   bench [N]                开销：libc 拦截 vs 裸 svc 的 openat 成本
#
# run 选项:
#   --allow-read P  --allow-write P  --deny-read P  --deny-write P     （可重复）
#   --allow-connect H:P  --deny-connect H:P                           （可重复）
#   --allow-exec P   --deny-exec P                                    （可重复）
#   --seccomp LIST | --no-seccomp     内核 syscall denylist（默认库内 DEFAULT）
#   --stats  --verbose  --audit-allow  --audit FILE  --tag TAG
#
# 为什么需要 stage（本容器实测）:
#   把 .so 放在 /home/... 或 /tmp 时，本机 ld.so 直接报
#     "ERROR: ld.so: object '/…/libdshago_preload.so' from LD_PRELOAD cannot be preloaded
#      (cannot open shared object file): ignored."
#   同一文件复制到 $HOME（/data/user/0/org.cortex.terminal/files/** 下）就能正常 preload。
#   这是 Cortex 容器的 loader/挂载限制，与库本身无关；所以脚本把产物暂存到
#   ${DSHAGO_STAGE:-$HOME/.dshago-preload} 并用暂存路径设置 LD_PRELOAD。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../native/preload" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
SO_REPO="$HERE/build/libdshago_preload.so"
SO_ANDROID="$HERE/build/android-arm64/libdshago_preload.so"
STAGE_DIR="${DSHAGO_STAGE:-$HOME/.dshago-preload}"
SO_STAGE="$STAGE_DIR/libdshago_preload.so"
NODE="${NODE:-/opt/node26/bin/node}"
OUTDIR="$HERE/test-output"
FIX="${DSHAGO_FIXTURE:-$HOME/.dshago-preload/fixture}"
PORT_OK="${DSHAGO_PORT_OK:-45999}"
PORT_NO="${DSHAGO_PORT_NO:-45998}"

log()  { printf '[deep-preload] %s\n' "$*" >&2; }
die()  { printf '[deep-preload] ERROR: %s\n' "$*" >&2; exit 1; }

READ_ALLOW=(); READ_DENY=(); WRITE_ALLOW=(); WRITE_DENY=()
CONNECT_ALLOW=(); CONNECT_DENY=(); EXEC_ALLOW=(); EXEC_DENY=()
SECCOMP=""; SECCOMP_SET=0; STATS=0; VERBOSE=0; AUDIT_ALLOW=0; AUDIT_FILE=""; TAG=""
CMD=()
PRELOAD=""

join_colon() { local IFS=:; printf '%s' "$*"; }
join_comma() { local IFS=,; printf '%s' "$*"; }
p() { printf '%s\n' "$HERE/build/probe_$1"; }

parse_opts() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --) shift; CMD=("$@"); break ;;
      --allow-read)   READ_ALLOW+=("$2"); shift 2 ;;
      --deny-read)    READ_DENY+=("$2"); shift 2 ;;
      --allow-write)  WRITE_ALLOW+=("$2"); shift 2 ;;
      --deny-write)   WRITE_DENY+=("$2"); shift 2 ;;
      --allow-connect) CONNECT_ALLOW+=("$2"); shift 2 ;;
      --deny-connect)  CONNECT_DENY+=("$2"); shift 2 ;;
      --allow-exec)   EXEC_ALLOW+=("$2"); shift 2 ;;
      --deny-exec)    EXEC_DENY+=("$2"); shift 2 ;;
      --seccomp)      SECCOMP="$2"; SECCOMP_SET=1; shift 2 ;;
      --no-seccomp)   SECCOMP="none"; SECCOMP_SET=1; shift ;;
      --stats)        STATS=1; shift ;;
      --verbose)      VERBOSE=1; shift ;;
      --audit-allow)  AUDIT_ALLOW=1; shift ;;
      --audit)        AUDIT_FILE="$2"; shift 2 ;;
      --tag)          TAG="$2"; shift 2 ;;
      -h|--help)      usage; exit 0 ;;
      *) die "未知选项: $1" ;;
    esac
  done
}

usage() { sed -n '3,24p' "$0" | sed 's/^# \{0,1\}//'; }

# 生成策略环境变量（子进程靠 env 继承，无需再传参）
policy_env() {
  local e=()
  [ ${#READ_ALLOW[@]}   -gt 0 ] && e+=("DSHAGO_READ_ALLOW=$(join_colon "${READ_ALLOW[@]}")")
  [ ${#READ_DENY[@]}    -gt 0 ] && e+=("DSHAGO_READ_DENY=$(join_colon "${READ_DENY[@]}")")
  [ ${#WRITE_ALLOW[@]}  -gt 0 ] && e+=("DSHAGO_WRITE_ALLOW=$(join_colon "${WRITE_ALLOW[@]}")")
  [ ${#WRITE_DENY[@]}   -gt 0 ] && e+=("DSHAGO_WRITE_DENY=$(join_colon "${WRITE_DENY[@]}")")
  [ ${#CONNECT_ALLOW[@]} -gt 0 ] && e+=("DSHAGO_CONNECT_ALLOW=$(join_comma "${CONNECT_ALLOW[@]}")")
  [ ${#CONNECT_DENY[@]}  -gt 0 ] && e+=("DSHAGO_CONNECT_DENY=$(join_comma "${CONNECT_DENY[@]}")")
  [ ${#EXEC_ALLOW[@]}   -gt 0 ] && e+=("DSHAGO_EXEC_ALLOW=$(join_colon "${EXEC_ALLOW[@]}")")
  [ ${#EXEC_DENY[@]}    -gt 0 ] && e+=("DSHAGO_EXEC_DENY=$(join_colon "${EXEC_DENY[@]}")")
  [ "$SECCOMP_SET" = 1 ] && e+=("DSHAGO_SECCOMP=$SECCOMP")
  [ "$STATS" = 1 ] && e+=("DSHAGO_STATS=1")
  [ "$VERBOSE" = 1 ] && e+=("DSHAGO_VERBOSE=1")
  [ "$AUDIT_ALLOW" = 1 ] && e+=("DSHAGO_AUDIT_ALLOW=1")
  [ -n "$AUDIT_FILE" ] && e+=("DSHAGO_AUDIT_FILE=$AUDIT_FILE")
  [ -n "$TAG" ] && e+=("DSHAGO_TAG=$TAG")
  printf '%s\n' "${e[@]}"
}

print_policy() {
  printf 'policy: read_allow=%s read_deny=%s write_allow=%s write_deny=%s\n' \
    "$(join_colon "${READ_ALLOW[@]:-}")" "$(join_colon "${READ_DENY[@]:-}")" \
    "$(join_colon "${WRITE_ALLOW[@]:-}")" "$(join_colon "${WRITE_DENY[@]:-}")"
  printf 'policy: connect_allow=%s connect_deny=%s exec_allow=%s exec_deny=%s seccomp=%s\n' \
    "$(join_comma "${CONNECT_ALLOW[@]:-}")" "$(join_comma "${CONNECT_DENY[@]:-}")" \
    "$(join_colon "${EXEC_ALLOW[@]:-}")" "$(join_colon "${EXEC_DENY[@]:-}")" \
    "${SECCOMP:-<builtin-default>}"
}

do_build() {
  if [ "${1:-}" = "--android" ]; then
    bash "$HERE/build-android-arm64.sh"
  else
    bash "$HERE/build-host-glibc.sh"
  fi
}

# 把 .so 暂存到 ld.so 能加载的位置，并做 canary 验证
do_stage() {
  local canary
  canary_loadable() { # $1 = so 路径
    local out
    out=$(LD_PRELOAD="$1" DSHAGO_STATS=1 DSHAGO_SECCOMP=none /bin/true 2>&1 || true)
    if printf '%s' "$out" | grep -q 'cannot be preloaded'; then
      printf '%s' "$out" | head -1
      return 1
    fi
    printf '%s' "$out" | grep -q '^\[deep-preload\] STATS'
  }
  [ -f "$SO_REPO" ] || do_build
  mkdir -p "$STAGE_DIR"
  cp -f "$SO_REPO" "$SO_STAGE"
  chmod 755 "$SO_STAGE"
  if canary_loadable "$SO_STAGE"; then
    log "stage OK: $SO_STAGE（canary 已确认 ld.so 能加载本库）"
  else
    log "WARN: 暂存路径 preload 失败，回退仓库路径 $SO_REPO"
    SO_STAGE="$SO_REPO"
    canary_loadable "$SO_STAGE" || die "LD_PRELOAD 无法加载本库"
  fi
  if [ -n "${LD_PRELOAD:-}" ] && [ "${LD_PRELOAD#*libdshago_preload}" = "$LD_PRELOAD" ]; then
    PRELOAD="$SO_STAGE:$LD_PRELOAD"
  else
    PRELOAD="$SO_STAGE"
  fi
}

do_run() {
  parse_opts "$@"
  [ ${#CMD[@]} -gt 0 ] || die "run 需要 -- CMD [ARG...]"
  do_stage
  local envs=()
  while IFS= read -r l; do [ -n "$l" ] && envs+=("$l"); done < <(policy_env)
  echo "== deep-preload run =="
  echo "so: $PRELOAD"
  print_policy
  local audit="${AUDIT_FILE:-$STAGE_DIR/audit-$(date +%s)-$$.log}"
  envs+=("DSHAGO_AUDIT_FILE=$audit")
  echo "audit: $audit"
  echo "cmd: ${CMD[*]}"
  echo "--- 子进程输出 ---"
  env LD_PRELOAD="$PRELOAD" "${envs[@]}" "${CMD[@]}"
  local rc=$?
  echo "--- 拒绝/放行审计（$audit）---"
  if [ -f "$audit" ]; then grep -h '^\[deep-preload\]' "$audit" || echo "(无)"; else echo "(无 audit 文件)"; fi
  echo "--- 退出码: $rc ---"
  return $rc
}

# ────────────────────────────────────────────────────────── evidence

cap() { # cap NAME -- CMD...
  local name="$1"; shift
  [ "${1:-}" = "--" ] && shift
  local f="$OUTDIR/$name.txt"
  {
    echo "# $name"
    echo "# date: $(date -Is)"
    echo "# cmd: $*"
    echo "# ------------------------------------------------------------"
    ( "$@" ) 2>&1
    echo "# exit: $?"
  } > "$f"
  log "log → ${f#$REPO_ROOT/}"
}

mkfixture() {
  rm -rf "$FIX"; mkdir -p "$FIX/allow" "$FIX/deny"
  echo "ALLOWED-CONTENT" > "$FIX/allow/ok.txt"
  echo "DENY-TARGET-CONTENT" > "$FIX/deny/secret.txt"
  ln -sfn /etc/hostname "$FIX/allow/symlink-to-etc-hostname"
}

start_listener() {
  python3 - "$PORT_OK" <<'PY' >/dev/null 2>&1 &
import socket,sys
port=int(sys.argv[1])
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR,1)
s.bind(("127.0.0.1",port)); s.listen(64)
while True:
    try:
        c,_a=s.accept(); c.close()
    except Exception:
        break
PY
  LISTENER=$!
  sleep 0.5
}

do_evidence() {
  mkdir -p "$OUTDIR"; rm -f "$OUTDIR"/*.txt "$OUTDIR"/*.log
  mkfixture
  do_build > "$OUTDIR/01-build-host-glibc.txt" 2>&1 || log "host build 失败（见 01-*）"
  bash "$HERE/build-android-arm64.sh" > "$OUTDIR/02-build-android-arm64.txt" 2>&1 || log "android 构建失败（见 02-*）"
  do_stage
  start_listener
  {
    echo "so(preload)=$PRELOAD"
    echo "uname: $(uname -srm)"
    echo "uid:   $(id)"
    echo "node:  $($NODE -v 2>/dev/null) ($($NODE -p 'process.arch' 2>/dev/null))"
    echo "fixture: $FIX"
    echo "ld.so 限制: 仓库//tmp 路径无法 preload（cannot open shared object file），暂存目录 $STAGE_DIR 可"
    grep -E 'Seccomp|NoNewPrivs' /proc/self/status | sed 's/^/  /'
  } > "$OUTDIR/00-environment.txt"

  # 1) 白名单模式（只允许 fixture）
  cap 03-allowlist-bash -- env LD_PRELOAD="$PRELOAD" DSHAGO_SECCOMP=none DSHAGO_TAG=ev-allow \
      DSHAGO_READ_ALLOW="$FIX/allow" DSHAGO_WRITE_ALLOW="$FIX/allow:/dev/tty" DSHAGO_AUDIT_ALLOW=1 \
      DSHAGO_AUDIT_FILE="$OUTDIR/03-audit.log" \
      bash -c "echo '[1] bash: cat /etc/hostname（越界读）'; cat /etc/hostname; echo \"cat rc=\$?\"; \
               echo '[2] bash: cat $FIX/allow/ok.txt（允许读）'; cat $FIX/allow/ok.txt; echo \"cat rc=\$?\"; \
               echo '[3] bash: cat $FIX/allow/symlink-to-etc-hostname（软链指向 /etc/hostname）'; \
               cat $FIX/allow/symlink-to-etc-hostname; echo \"cat rc=\$?\"; \
               echo '[4] bash: echo x > /etc/dshago-probe（越界写）'; echo x > /etc/dshago-probe; echo \"write rc=\$?\"; \
               echo '[5] bash: echo x > $FIX/allow/out.txt（允许写）'; echo x > $FIX/allow/out.txt; echo \"write rc=\$?\""

  cap 04-allowlist-probe-libc -- env LD_PRELOAD="$PRELOAD" DSHAGO_SECCOMP=none DSHAGO_TAG=ev-allow \
      DSHAGO_READ_ALLOW="$FIX/allow" DSHAGO_WRITE_ALLOW="$FIX/allow:/dev/tty" \
      DSHAGO_CONNECT_ALLOW="127.0.0.1:$PORT_OK" DSHAGO_AUDIT_ALLOW=1 DSHAGO_STATS=1 \
      DSHAGO_AUDIT_FILE="$OUTDIR/04-audit.log" \
      bash -c "$(p libc) read /etc/hostname; \
               $(p libc) read $FIX/allow/ok.txt; \
               $(p libc) fopen /etc/hostname; \
               $(p libc) stat /etc/hostname; \
               $(p libc) write /etc/dshago-probe; \
               $(p libc) write $FIX/allow/out.txt; \
               $(p libc) connect 127.0.0.1 $PORT_NO; \
               $(p libc) connect 127.0.0.1 $PORT_OK"

  # 2) 黑名单模式（保留系统可用，只切目标）
  cap 05-denylist-mode -- env LD_PRELOAD="$PRELOAD" DSHAGO_SECCOMP=none DSHAGO_TAG=ev-deny \
      DSHAGO_READ_DENY=/etc/hostname DSHAGO_WRITE_DENY=/etc/dshago-probe DSHAGO_CONNECT_DENY="127.0.0.1:$PORT_NO" \
      DSHAGO_AUDIT_ALLOW=1 DSHAGO_STATS=1 DSHAGO_AUDIT_FILE="$OUTDIR/05-audit.log" \
      bash -c "$(p libc) read /etc/hostname; $(p libc) read /etc/hosts; \
               $(p libc) write /etc/dshago-probe; \
               $(p libc) connect 127.0.0.1 $PORT_NO; \
               echo '[对照] 127.0.0.1:'$PORT_OK' 不在 deny 列表'; $(p libc) connect 127.0.0.1 $PORT_OK"

  # 3) 子进程 / 孙进程覆盖
  cap 06-child-grandchild -- env LD_PRELOAD="$PRELOAD" DSHAGO_SECCOMP=none DSHAGO_TAG=ev-child \
      DSHAGO_READ_ALLOW="$FIX/allow" DSHAGO_AUDIT_ALLOW=1 DSHAGO_STATS=1 \
      DSHAGO_AUDIT_FILE="$OUTDIR/06-audit.log" \
      bash -c "echo '[child] bash -> cat /etc/hostname'; cat /etc/hostname; echo \"rc=\$?\"; \
               echo '[grandchild] bash -> bash -> sh -> cat /etc/hostname'; bash -c 'sh -c \"cat /etc/hostname\"'; echo \"rc=\$?\"; \
               echo '[grandchild] bash -> bash -> cat 允许路径'; bash -c \"cat $FIX/allow/ok.txt\"; echo \"rc=\$?\""

  # 4) node 覆盖 + 复用 native/seccomp-shim 的 addon
  if [ -x "$NODE" ]; then
    cap 07-node-coverage -- env LD_PRELOAD="$PRELOAD" DSHAGO_TAG=ev-node DSHAGO_FIXTURE="$FIX" \
        DSHAGO_VERBOSE=1 DSHAGO_READ_DENY=/etc/hostname DSHAGO_WRITE_DENY="$FIX/deny" DSHAGO_STATS=1 \
        DSHAGO_AUDIT_FILE="$OUTDIR/07-audit.log" \
        "$NODE" "$HERE/test/node-preload.js"
  else
    echo "node 不可用: $NODE" > "$OUTDIR/07-node-coverage.txt"
  fi

  # 5) connect 策略（本地监听：允许放行 vs 拒绝）
  cap 08-connect-policy -- env LD_PRELOAD="$PRELOAD" DSHAGO_SECCOMP=none DSHAGO_TAG=ev-conn \
      DSHAGO_CONNECT_ALLOW="127.0.0.1:$PORT_OK" DSHAGO_CONNECT_DENY="127.0.0.1:$PORT_NO" \
      DSHAGO_AUDIT_ALLOW=1 DSHAGO_AUDIT_FILE="$OUTDIR/08-audit.log" \
      bash -c "echo '[allowed] 127.0.0.1:$PORT_OK（有监听）'; $(p libc) connect 127.0.0.1 $PORT_OK; \
               echo '[denied]  127.0.0.1:$PORT_NO（策略拒绝，不是 ECONNREFUSED）'; $(p libc) connect 127.0.0.1 $PORT_NO; \
               echo '[denied]  127.0.0.1:45997（不在白名单）'; $(p libc) connect 127.0.0.1 45997"

  # 6) seccomp：基线 / 默认 denylist / 自定义
  cap 09-seccomp-baseline -- env LD_PRELOAD="$SO_STAGE" DSHAGO_SECCOMP=none DSHAGO_TAG=ev-nosec \
      bash -c "echo '[baseline] seccomp=none：裸 mount/ptrace 走真实内核'; $(p raw) status; \
               $(p raw) mount; $(p raw) ptrace; \
               echo '[baseline] 裸 openat /etc/hostname（无路径策略）'; $(p raw) openat /etc/hostname"

  cap 10-seccomp-denylist -- env LD_PRELOAD="$SO_STAGE" DSHAGO_VERBOSE=1 DSHAGO_TAG=ev-sec \
      bash -c "echo '[seccomp=builtin] 裸 mount/ptrace 应 -EACCES'; $(p raw) status; $(p raw) mount; $(p raw) ptrace; \
               echo '[child] bash -> probe_raw mount（filter 继承）'; bash -c '$(p raw) mount'; echo \"rc=\$?\"; \
               echo '[bypass] 裸 openat /etc/hostname（seccomp 只有 syscall 号，openat 未在 denylist）'; \
               $(p raw) openat /etc/hostname; $(p raw) status; \
               echo '[static] LD_PRELOAD 不生效的静态探针：openat 仍成功、裸 mount 被内核拒（filter 继承）'; \
               $HERE/build/probe_raw.static openat /etc/hostname; $HERE/build/probe_raw.static mount"

  cap 11-seccomp-custom -- env LD_PRELOAD="$SO_STAGE" DSHAGO_VERBOSE=1 DSHAGO_TAG=ev-secopen \
      DSHAGO_SECCOMP="mount,ptrace,openat" \
      bash -c "echo '[seccomp=mount,ptrace,openat]：内核只能按 syscall 号一刀切'; \
               echo '[1] 进程内 openat（read 内建 + 重定向，不 exec）'; \
               read -r _x < /etc/hostname; echo \"read rc=\$?\"; \
               echo '[2] 连新进程都起不来：新程序的 loader 自己也要 openat'; \
               cat /etc/hostname; echo \"cat rc=\$?\""

  # 7) 静态二进制
  cap 12-static-binary -- env LD_PRELOAD="$PRELOAD" DSHAGO_SECCOMP=none DSHAGO_TAG=ev-static \
      DSHAGO_READ_DENY=/etc/hostname \
      bash -c "echo '[static] LD_PRELOAD 对静态程序无效（构造函数都不跑）'; \
               $HERE/build/probe_raw.static openat /etc/hostname; \
               echo '[dynamic] 同一策略下动态探针被拦'; $(p libc) read /etc/hostname"

  # 7b) exec 策略（黑名单；白名单同一代码路径）
  cap 16-exec-policy -- env LD_PRELOAD="$PRELOAD" DSHAGO_SECCOMP=none DSHAGO_TAG=ev-exec \
      DSHAGO_EXEC_DENY=/usr/bin/cat DSHAGO_AUDIT_ALLOW=1 DSHAGO_STATS=1 \
      DSHAGO_AUDIT_FILE="$OUTDIR/16-audit.log" \
      bash -c "echo '[1] /usr/bin/cat 在 DSHAGO_EXEC_DENY'; cat /etc/hosts; echo \"cat rc=\$?\"; \
               echo '[2] 同一 shell 里的其它程序不受影响'; ls /etc/hosts; echo \"ls rc=\$?\""

  # 7c) 端到端：DSH 本体在 preload（含 32 条 seccomp denylist）下能否正常跑
  local DSH_BIN="$REPO_ROOT/vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js"
  if [ -f "$DSH_BIN" ]; then
    cap 17-dsh-smoke -- env LD_PRELOAD="$PRELOAD" DSHAGO_READ_DENY=/etc/hostname DSHAGO_VERBOSE=1 DSHAGO_STATS=1 \
        "$NODE" "$DSH_BIN" --version
  else
    echo "[deep-preload] 跳过 17：未找到 $DSH_BIN" > "$OUTDIR/17-dsh-smoke.txt"
  fi

  # 8) 开销
  cap 13-overhead -- do_bench "${DSHAGO_BENCH_N:-200000}"

  kill "$LISTENER" 2>/dev/null; wait "$LISTENER" 2>/dev/null

  # 9) Android 侧：arm64 交叉产物在容器 Android 运行时里的实际表现
  local CORTEX_ROOT="/data/user/0/org.cortex.terminal/files/cortex"
  local AROOT="$CORTEX_ROOT$REPO_ROOT"
  if [ -x /system/bin/linker64 ] && [ -f "$AROOT/server/prebuilt/bionic-node/bin/node" ]; then
    cap 14-android-so-runtime -- bash "$HERE/test/android-so-runtime.sh"
    cap 15-android-seccomp-shim -- env SHIM="$AROOT/native/seccomp-shim/build/android-arm64/seccomp_shim.node" \
        /system/bin/linker64 "$AROOT/server/prebuilt/bionic-node/bin/node" \
        "$AROOT/native/preload/test/android-seccomp-shim.js"
  else
    echo "[deep-preload] 跳过 14/15：容器缺少 /system/bin/linker64 或 bionic node" > "$OUTDIR/14-android-so-runtime.txt"
  fi

  {
    echo '# deep-preload evidence 汇总（native/preload/test-output/）'
    echo
    for f in "$OUTDIR"/*.txt "$OUTDIR"/*.log; do
      [ -f "$f" ] || continue
      printf '%-34s %5s 行\n' "$(basename "$f")" "$(wc -l < "$f")"
    done
  } > "$OUTDIR/README.txt"
  log "evidence 完成：${OUTDIR#$REPO_ROOT/}"
}

do_bench() {
  local n="${1:-200000}"
  do_stage
  mkfixture
  local f="$FIX/allow/ok.txt"
  local hook="${LD_PRELOAD:-}"
  printf '== openat 开销（各 %s 次，目标 %s）==\n' "$n" "$f"
  echo '-- 经 libc 符号（被本库拦截；DSHAGO_RESOLVE=canonical 默认）--'
  LD_PRELOAD="$SO_STAGE" DSHAGO_SECCOMP=none DSHAGO_TAG=bench \
      DSHAGO_READ_ALLOW="$FIX/allow" "$HERE/build/probe_bench" libc "$f" "$n"
  echo '-- 经 libc 符号（本库拦截；DSHAGO_RESOLVE=lexical，跳过 realpath）--'
  LD_PRELOAD="$SO_STAGE" DSHAGO_SECCOMP=none DSHAGO_TAG=bench DSHAGO_RESOLVE=lexical \
      DSHAGO_READ_ALLOW="$FIX/allow" "$HERE/build/probe_bench" libc "$f" "$n"
  echo '-- 经 libc 符号（不加载本库；仍受容器 libcortex-hook 影响）--'
  "$HERE/build/probe_bench" libc "$f" "$n"
  echo '-- 只跑 realpath（本库 canonical 模式的解析成本）--'
  LD_PRELOAD="$SO_STAGE" DSHAGO_SECCOMP=none DSHAGO_TAG=bench \
      "$HERE/build/probe_bench" realpath "$f" "$n"
  echo '-- 裸 svc openat（无任何拦截，真实 syscall 成本）--'
  "$HERE/build/probe_bench" raw "$f" "$n"
  # 4 种模式「按轮次轮转顺序」整块计时：每块 BLOCK 次只取 2 次 date，
  # 避免 per-run 调 date 的 ~2.5ms 噪声盖住真实差异；顺序轮转抵消系统漂移。
  local BLOCK="${DSHAGO_BENCH_BLOCK:-20}" ROUNDS="${DSHAGO_BENCH_ROUNDS:-5}" r k mode
  echo "== 启动开销（每种 $((BLOCK*ROUNDS)) 次 /bin/true，$ROUNDS 轮 × 每轮 $BLOCK 次，顺序轮转；基线已含容器 hook）=="
  local b=0 h=0 pn=0 pb=0 t0 t1 i
  for ((r=0;r<ROUNDS;r++)); do
    for ((k=0;k<4;k++)); do
      mode=$(( (k + r) % 4 ))
      t0=$(date +%s%N)
      for ((i=0;i<BLOCK;i++)); do
        case $mode in
          0) /bin/true ;;
          1) LD_PRELOAD="$hook" /bin/true ;;
          2) LD_PRELOAD="$SO_STAGE" DSHAGO_SECCOMP=none /bin/true ;;
          3) LD_PRELOAD="$SO_STAGE" /bin/true ;;
        esac
      done
      t1=$(date +%s%N)
      case $mode in
        0) b=$((b+t1-t0)) ;; 1) h=$((h+t1-t0)) ;;
        2) pn=$((pn+t1-t0)) ;; 3) pb=$((pb+t1-t0)) ;;
      esac
    done
  done
  local n=$((BLOCK*ROUNDS))
  printf '%-28s: %6d us/次\n' "baseline"            $(( b/n/1000 ))
  printf '%-28s: %6d us/次  (Δ vs baseline %+d us)\n' "baseline+hook(显式)"      $(( h/n/1000 ))  $(( (h-b)/n/1000 ))
  printf '%-28s: %6d us/次  (Δ vs baseline %+d us)\n' "preload(seccomp=none)"    $(( pn/n/1000 )) $(( (pn-b)/n/1000 ))
  printf '%-28s: %6d us/次  (Δ vs baseline %+d us)\n' "preload(seccomp=builtin)" $(( pb/n/1000 )) $(( (pb-b)/n/1000 ))
}

main() {
  local sub="${1:-}"; shift || true
  case "$sub" in
    build) do_build "$@" ;;
    stage) do_stage ;;
    fixture) mkfixture && log "fixture: $FIX" ;;
    run)   do_run "$@" ;;
    evidence) parse_opts "$@"; do_evidence ;;
    bench) do_bench "$@" ;;
    ""|-h|--help) usage ;;
    *) die "未知子命令: $sub" ;;
  esac
}
main "$@"
