#!/usr/bin/env bash
# android-so-runtime.sh — 在容器的 Android 运行时（/system/bin/linker64 + bionic node）里
# 检验 native/preload/build/android-arm64/libdshago_preload.so 能否被 LD_PRELOAD 加载。
#
# 三次运行：
#   0) 不设 LD_PRELOAD            —— 基线
#   1) LD_PRELOAD=不存在的路径     —— 对照：判断 bionic linker 对待 LD_PRELOAD 的态度
#   2) LD_PRELOAD=本库 Android 产物 —— 正式检验
# 结论由 2) 的 read /etc/hostname 是否为 EACCES + 子进程 Seccomp 是否 >0 决定。
#
# 注意：bionic loader 只认 cortex 别名树（/data/user/0/org.cortex.terminal/files/cortex/…），
# 不认 /home/… 与 /tmp，所以 node/脚本/so 的路径都用别名拼。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_REAL="$(cd "$HERE/../../.." && pwd)"
CORTEX_ROOT="/data/user/0/org.cortex.terminal/files/cortex"
REPO="$CORTEX_ROOT$REPO_REAL"
BN="$REPO/server/prebuilt/bionic-node/bin/node"
SO="$REPO/native/preload/build/android-arm64/libdshago_preload.so"
JS="$REPO/native/preload/test/android-so-runtime.js"
LINKER=/system/bin/linker64

echo "linker:      $LINKER"
echo "bionic node: $BN"
echo "so:          $SO"
ls -l "$SO" 2>&1 | sed 's/^/  /'

run() { # run <label> <env...> -- <linker> ...
  local label="$1"; shift
  echo
  echo "--- $label ---"
  env -u LD_LIBRARY_PATH "$@" 2>&1
  echo "rc=$?"
}

run "0) 无 LD_PRELOAD（基线）" -u LD_PRELOAD "$LINKER" "$BN" "$JS"
run "1) LD_PRELOAD=不存在的路径（对照）" LD_PRELOAD=/nonexistent/libnope.so "$LINKER" "$BN" "$JS"
run "2) LD_PRELOAD=本库 android-arm64 产物" LD_PRELOAD="$SO" DSHAGO_READ_DENY=/etc/hostname DSHAGO_STATS=1 \
    "$LINKER" "$BN" "$JS"
