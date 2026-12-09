#!/usr/bin/env bash
#
# e2e-runtime-update.sh — 「App 内更新 runtime」真机端到端验收脚本
#
# 本机限制（实测）：
#   - 云手机不接受合成输入：`input tap/swipe/keyevent` 退出码 0 但界面不变
#     → 所有 UI 动作必须用 intent 触发（UpdateActivity 支持 --es action check|apply）。
#   - 容器路径 pm 读不到：APK 必须先 cp 到 /data/local/tmp。
#   - curl 是 /system/bin/curl（Android bionic 7.64.1），写容器路径（/tmp、/home）会 rc=23；
#     本脚本一律用 shell 重定向，不用 curl -o。
#
# 前置：
#   1) 测试载荷 + 本地清单源已经就绪（scripts/make-test-runtime.sh --build --manifest --serve）
#   2) 被测 APK 已构建（默认取 /home/sfghhb/apkbuild-ru/com.dshago.apk）
#
# 用法：
#   bash scripts/e2e-runtime-update.sh install                 # 只装 APK
#   bash scripts/e2e-runtime-update.sh check                   # 触发 check，打印 logcat 结论
#   bash scripts/e2e-runtime-update.sh apply                   # 触发 apply，等待并打印结论
#   bash scripts/e2e-runtime-update.sh badsha                  # 用坏 sha256 清单触发失败路径
#   bash scripts/e2e-runtime-update.sh state                   # 打印设备侧状态
#   bash scripts/e2e-runtime-update.sh all                     # install → check → apply → state
#
# 环境变量：
#   APK=<path>             被测 APK（默认 /home/sfghhb/apkbuild-ru/com.dshago.apk）
#   MANIFEST_URL=<url>     清单地址（默认 http://127.0.0.1:18080/manifest.json）
#   BAD_MANIFEST=<url>     坏清单地址（默认 http://127.0.0.1:18080/manifest-bad.json）
#   WAIT_APPLY_S=<sec>     apply 等待上限（默认 240）
#
set -uo pipefail

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
APK="${APK:-/home/sfghhb/apkbuild-ru/com.dshago.apk}"
MANIFEST_URL="${MANIFEST_URL:-http://127.0.0.1:18080/manifest.json}"
BAD_MANIFEST="${BAD_MANIFEST:-http://127.0.0.1:18080/manifest-bad.json}"
WAIT_APPLY_S="${WAIT_APPLY_S:-240}"
PKG="com.dshago"
DEV_APK="/data/local/tmp/dshago-e2e.apk"

say() { printf '\n==> %s\n' "$*"; }
dev() { tsu -c "$1" 2>&1; }
probe8080() { dev 'curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8080/ 2>/dev/null'; }

require_root() {
  tsu -c 'id' >/dev/null 2>&1 || { echo "错误：真机 root（tsu）不可用" >&2; exit 1; }
}

# logcat 抓 [update] 行（tag=dshago）
update_lines() {
  dev "logcat -d -t 4000 -s dshago 2>/dev/null" | grep -E '\[update\]' || true
}

wait_log() { # wait_log <pattern> <timeout_s>
  local pattern="$1" timeout="${2:-30}" i=0
  while [ "$i" -lt "$timeout" ]; do
    if update_lines | grep -qE "$pattern"; then return 0; fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

cmd_state() {
  say "设备侧状态"
  echo "-- 8080 HTTP 码：$(probe8080)"
  echo "-- files/runtime.version：$(dev 'cat /data/user/0/com.dshago/files/runtime.version 2>/dev/null' || echo '(缺失)')"
  echo "-- readlink files/runtime：$(dev 'readlink /data/user/0/com.dshago/files/runtime 2>/dev/null' || echo '(真实目录)')"
  echo "-- runtime 目录："
  dev 'ls -la /data/user/0/com.dshago/files/ | grep -E "runtime"'
  echo "-- dsh.pid：$(dev 'cat /data/user/0/com.dshago/files/dsh.pid 2>/dev/null')"
  echo "-- node cmdline："
  dev 'pid=$(cat /data/user/0/com.dshago/files/dsh.pid 2>/dev/null); tr "\0" " " < /proc/$pid/cmdline 2>/dev/null; echo'
  echo "-- 数据版本（dsh package.json）："
  dev 'grep -m1 "\"version\"" /data/user/0/com.dshago/files/runtime/vendor-current/node_modules/@deepseek-ai/dsh/package.json 2>/dev/null'
  echo "-- .dsh 状态目录："
  dev 'ls -la /data/user/0/com.dshago/files/runtime/.dsh 2>/dev/null | head -8'
}

cmd_install() {
  say "安装 APK：$APK"
  [ -f "$APK" ] || { echo "错误：APK 不存在：$APK" >&2; exit 1; }
  stat -c '-- 本地 APK：%n %s 字节' "$APK"
  dev "cp '$APK' '$DEV_APK' && chmod 644 '$DEV_APK'"
  local out
  out="$(dev "pm install -r --user 0 '$DEV_APK'")"
  printf '%s\n' "$out" | sed 's/^/  [pm] /'
  printf '%s' "$out" | grep -q '^Success' || { echo "错误：pm install 未返回 Success" >&2; exit 1; }
  dev "dumpsys package $PKG | grep -E 'versionName|lastUpdateTime' | head -3"
  say "启动 InitActivity（等 8080 就绪）"
  dev "am start -W -n $PKG/.InitActivity" >/dev/null 2>&1 || true
  sleep 4
  echo "-- 8080 HTTP 码：$(probe8080)"
}

# trigger <action check|apply> <manifest_url>
cmd_trigger() {
  local action="$1" url="${2:-$MANIFEST_URL}"
  say "触发 UpdateActivity action=$action manifest_url=$url"
  dev "logcat -c" >/dev/null 2>&1 || true
  dev "am start -W -n $PKG/.UpdateActivity --es action '$action' --es manifest_url '$url'" 2>&1 | tail -2
}

cmd_check() {
  cmd_trigger check
  if wait_log '\[update\] check ' 40; then
    say "check 结果"
    update_lines | grep -E '\[update\] (intent|manifest_url|check )' | tail -5
  else
    echo "错误：40s 内没等到 [update] check 日志" >&2
    update_lines | tail -10
    exit 1
  fi
}

cmd_apply() {
  cmd_trigger apply
  echo "-- apply 中（上限 ${WAIT_APPLY_S}s，进度日志每 5%/阶段一条）"
  if wait_log '\[update\] apply ok=' "$WAIT_APPLY_S"; then
    say "apply 结果"
    update_lines | grep -E '\[update\] (check |apply ok=|apply cost=|node )' | tail -8
    sleep 2
    cmd_state
  else
    echo "错误：${WAIT_APPLY_S}s 内没等到 [update] apply ok= 日志" >&2
    update_lines | tail -20
    exit 1
  fi
}

cmd_badsha() {
  cmd_trigger apply "$BAD_MANIFEST"
  echo "-- 坏 sha256 路径（上限 ${WAIT_APPLY_S}s）"
  if wait_log '\[update\] apply ok=' "$WAIT_APPLY_S"; then
    say "失败路径结果（期望 ok=false，runtime 不切换）"
    update_lines | grep -E '\[update\] (check |apply ok=)' | tail -5
    cmd_state
  else
    echo "错误：没等到 apply 结论" >&2
    update_lines | tail -20
    exit 1
  fi
}

require_root
case "${1:-}" in
  install) cmd_install ;;
  check) cmd_check ;;
  apply) cmd_apply ;;
  badsha) cmd_badsha ;;
  state) cmd_state ;;
  all) cmd_install; cmd_check; cmd_apply; cmd_state ;;
  *) echo "用法：$0 {install|check|apply|badsha|state|all}" >&2; exit 2 ;;
esac
