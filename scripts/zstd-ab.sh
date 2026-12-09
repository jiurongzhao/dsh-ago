#!/usr/bin/env bash
#
# zstd-ab.sh —— App 首启解压 A/B 测量辅助（真机；不装 APK、不清 App 数据）
#
# 用途：比较「首启解压运行环境」的耗时。FirstRunInitializer 会打一行 logcat：
#   [init] 解压完成 <N>ms（<format>，<entries> 条目）
# 本脚本对当前已安装的 APK 重复 RUNS 轮：
#   am force-stop → 删 files/runtime 与 files/.initialized → logcat -c →
#   am start InitActivity → 轮询 logcat 抓「解压完成」行 → 取中位数。
# 只删 files/runtime 与 .initialized（首启解压的输入/标记），不动 App 其它数据。
#
# 典型 A/B 流程（A/B 两个 APK 由 scripts/manual-build.sh 用不同 ASSETS_DIR 产出）：
#   # A：gzip（默认 assets = runtime.tar.gz）
#   BUILD_DIR=/home/sfghhb/apkbuild-zstd     OUT_APK=/home/sfghhb/apkbuild-zstd/com.dshago.apk \
#     bash scripts/manual-build.sh
#   # B：zstd（只含 runtime.tar.zst 的 assets 目录）
#   ASSETS_DIR=/tmp/assets-zstd BUILD_DIR=/home/sfghhb/apkbuild-zstd-ab \
#     OUT_APK=/home/sfghhb/apkbuild-zstd-ab/com.dshago-zst.apk bash scripts/manual-build.sh
#   # 分别安装后各跑 3 轮取中位（安装/切换 APK 由 lead 用设备槽执行）：
#   LABEL=gzip bash scripts/zstd-ab.sh 3
#   LABEL=zstd bash scripts/zstd-ab.sh 3
#
# 用法：
#   bash scripts/zstd-ab.sh [RUNS]
#
# 环境变量：
#   PKG=com.dshago            应用包名
#   ACT=.InitActivity         启动 Activity
#   RUNS=3                    轮数（命令行参数优先）
#   WAIT_S=300                每轮等待解压日志的上限秒数（1.1GB 解压 + 同步可能要几十秒）
#   FILES_DIR=/data/data/$PKG/files   App 私有 files 目录（root 可访问）
#   LOG_TAG=dshago            logcat tag（FirstRunInitializer.TAG）
#
# 设备通道：优先 adb（adb shell），无 adb 时退回 root shell `tsu -c`。
# 前提：设备 root（删 /data/data 下文件需要），App 已安装当前待测 APK。
set -euo pipefail

PKG="${PKG:-com.dshago}"
ACT="${ACT:-.InitActivity}"
RUNS="${RUNS:-3}"
WAIT_S="${WAIT_S:-300}"
FILES_DIR="${FILES_DIR:-/data/data/$PKG/files}"
LOG_TAG="${LOG_TAG:-dshago}"
LABEL="${LABEL:-current}"
[ $# -ge 1 ] && RUNS="$1"

say()  { printf '\033[1m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die()  { printf '\033[31m错误：%s\033[0m\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- 设备通道
if command -v adb >/dev/null 2>&1 && adb devices 2>/dev/null | awk 'NR>1 && $2=="device"{f=1} END{exit !f}'; then
  MODE=adb
  dev() { adb shell "$1"; }
elif command -v tsu >/dev/null 2>&1; then
  MODE=tsu
  dev() { tsu -c "$1"; }
else
  die "没有可用设备通道（需要 adb 或 tsu）"
fi
say "设备通道：$MODE；包名：$PKG；轮数：$RUNS；标签：$LABEL"

# ---------------------------------------------------------------- 前置检查
dev "id" | grep -q 'uid=0' || die "设备 shell 不是 root（删 $FILES_DIR 需要 root）"
dev "pm path $PKG" | grep -q 'package:' || die "$PKG 未安装"
PKG_PATH="$(dev "pm path $PKG" | head -1 | cut -d: -f2)"
info "当前安装：$PKG_PATH"
APK_SHA="$(dev "sha256sum '$PKG_PATH'" 2>/dev/null | awk '{print $1}' || true)"
[ -n "$APK_SHA" ] && info "APK sha256：$APK_SHA"
info "App 版本：$(dev "dumpsys package $PKG" | grep -m1 -E 'versionName=' | tr -d ' ' || true)"

# 取一行「解压完成」日志： [init] 解压完成 1234ms（zstd，71433 条目）
grab_line() {
  dev "logcat -d -s $LOG_TAG:V 2>/dev/null" \
    | grep -o '\[init\] 解压完成 [0-9]*ms（[^）]*，[0-9]* 条目）' \
    | tail -1 || true
}

ms_of()   { sed -E 's/.*解压完成 ([0-9]+)ms.*/\1/'   <<<"$1"; }
fmt_of()  { sed -E 's/.*（([^，]+)，.*/\1/'          <<<"$1"; }
ent_of()  { sed -E 's/.*，([0-9]+) 条目.*/\1/'       <<<"$1"; }

# ---------------------------------------------------------------- 逐轮测量
LINES=()
MS=()
for i in $(seq 1 "$RUNS"); do
  say "第 $i/$RUNS 轮（$LABEL）"
  dev "am force-stop $PKG" >/dev/null 2>&1 || true
  # force-stop 不会杀掉 App 用 ProcessBuilder 起的侧车 node 子进程（会被 init 收养）：
  # 不显式清理的话它继续占着 7070/8080，下一轮 InitActivity 探测到 8080 已就绪就直接进 UI、
  # 根本不触发解压 → 抓不到「解压完成」日志（2026-12-09 真机踩过）。
  dev "for p in \$(pgrep -f 'files/runtime.*start[.]js') \$(pgrep -f 'files/runtime.*lib/bin[.]js'); do kill -9 \$p 2>/dev/null; done" >/dev/null 2>&1 || true
  for _w in 1 2 3 4 5; do
    if dev "ss -ltn 2>/dev/null | grep -qE ':(7070|8080) '" >/dev/null 2>&1; then sleep 1; else break; fi
  done
  dev "rm -rf '$FILES_DIR/runtime'; rm -f '$FILES_DIR/.initialized'" || die "清 runtime/.initialized 失败"
  dev "logcat -c" >/dev/null 2>&1 || true
  info "已清 files/runtime 与 .initialized；启动 $PKG/$ACT"
  dev "am start -W -n $PKG/$ACT" >/dev/null || die "am start 失败"
  line=""
  deadline=$((SECONDS + WAIT_S))
  while [ "$SECONDS" -lt "$deadline" ]; do
    line="$(grab_line)"
    [ -n "$line" ] && break
    sleep 2
  done
  [ -n "$line" ] || die "第 $i 轮 ${WAIT_S}s 内未抓到「[init] 解压完成 …」日志"
  ms="$(ms_of "$line")"
  LINES+=("$line")
  MS+=("$ms")
  info "$line"
done

# ---------------------------------------------------------------- 汇总
say "结果汇总（$LABEL）"
fmt="${LINES[-1]}"; fmt="$(fmt_of "$fmt")"; ent="$(ent_of "${LINES[-1]}")"
info "格式：$fmt；条目数：$ent"
sorted="$(printf '%s\n' "${MS[@]}" | sort -n)"
median="$(printf '%s\n' "$sorted" | awk '{a[NR]=$1} END{print (NR%2)?a[(NR+1)/2]:int((a[NR/2]+a[NR/2+1])/2)}')"
printf '    %-12s %10s ms\n' "$LABEL median" "$median"
printf '    %-12s %s\n' "runs" "${MS[*]}"

if [ "$MODE" = tsu ]; then
  info "日志已随本轮采集（不额外保留）"
fi
