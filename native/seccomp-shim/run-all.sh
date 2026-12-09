#!/usr/bin/env bash
#
# run-all.sh — 一键复现全部实测，并把真实输出同时落到 test-output/ 与 stdout。
#
# 依赖本机现有环境（不做任何安装）：
#   /opt/node26/bin/node（aarch64 glibc node）
#   gcc / clang / ld.lld、/tmp/android-sysroot、/tmp/ndk-builtins
#   server/prebuilt/bionic-node/bin/node（bionic node）+ /system/bin/linker64
#
# 注意：容器里 `&` 起的后台进程会随 bash 调用结束被杀，所以这里全部前台串行执行。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
OUTDIR="$HERE/test-output"
NODE="${NODE:-/opt/node26/bin/node}"
ANDROID_ROOT="/data/user/0/org.cortex.terminal/files/cortex${REPO_ROOT}"
BN="$ANDROID_ROOT/server/prebuilt/bionic-node/bin/node"
LINKER=/system/bin/linker64

mkdir -p "$OUTDIR" "$HERE/build"

section() { printf '\n\n########## %s ##########\n' "$*"; }
capture() { # capture <name> <cmd...>
  local name="$1"; shift
  section "$name"
  { "$@" ; echo "[exit=$?]"; } 2>&1 | tee "$OUTDIR/$name.txt"
}
apk_capture() { # 用 Android linker + bionic node 跑 JS
  local name="$1" script="$2"
  section "$name (bionic node via linker64)"
  { env -u LD_LIBRARY_PATH -u LD_PRELOAD "$LINKER" "$BN" "$ANDROID_ROOT/native/seccomp-shim/test/$script"; echo "[exit=$?]"; } 2>&1 | tee "$OUTDIR/$name.txt"
}

capture "00-environment" bash -c '
  echo "uname: $(uname -srm)"; echo "node: $('"$NODE"' -v) ($('"$NODE"' -p "process.arch"))"
  echo "gcc:  $(gcc --version | head -1)"; echo "clang: $(clang --version | head -1)"
  echo "LD_PRELOAD=${LD_PRELOAD:-<unset>}"
  echo "--- /proc/self/status（bash 进程）---"; grep -E "^(Seccomp|Seccomp_filters|NoNewPrivs):" /proc/self/status
  echo "--- kernel seccomp actions ---"; cat /proc/sys/kernel/seccomp/actions_avail
'
capture "01-build-host-glibc" bash "$HERE/build-host-glibc.sh"
capture "02-build-android-arm64" bash "$HERE/build-android-arm64.sh"
capture "03-probe-static-filter" bash -c 'cd '"$HERE"' && gcc -O2 -Wall -o build/probe-static-filter test/probe-static-filter.c && ./build/probe-static-filter'
capture "04-probe-raw-syscall-static" bash -c 'cd '"$HERE"' && gcc -O2 -static -Wall -o build/probe-raw-syscall test/probe-raw-syscall.c && ./build/probe-raw-syscall'
capture "05-probe-glibc-vs-raw" bash -c 'cd '"$HERE"' && gcc -O2 -Wall -o build/probe-glibc-vs-raw test/probe-glibc-vs-raw.c -ldl && ./build/probe-glibc-vs-raw'
capture "06-host-01-deny-execve" "$NODE" "$HERE/test/host-01-deny-execve.js"
capture "07-host-02-inherit" "$NODE" "$HERE/test/host-02-inherit.js"
capture "08-host-03-unknown-and-kill" "$NODE" "$HERE/test/host-03-unknown-and-kill.js"
capture "09-host-04-cannot-path-filter" "$NODE" "$HERE/test/host-04-cannot-path-filter.js"
capture "10-host-05-threadpool" "$NODE" "$HERE/test/host-05-threadpool.js"
apk_capture "11-android-01-deny-execve" android-01-deny-execve.js
apk_capture "12-android-02-inherit" android-02-inherit.js

section "汇总"
for f in "$OUTDIR"/*.txt; do printf '  %-34s %s\n' "$(basename "$f")" "$(grep -c . "$f") lines"; done
echo
echo "全部输出已保存到: $OUTDIR"
