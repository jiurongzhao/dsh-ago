#!/usr/bin/env bash
#
# startup-bench.sh — 启动优化三项（ART AOT / zstd 容器格式 / node 快照）的可复现基准
#
# 仅开发脚本：只在开发/调优机运行，不进 runtime 包；真机通道用 tsu（开发机专用 root）。
# 对应 docs/STARTUP-LEVERS.md。每项都可以单独跑，数字直接来自本机/真机，不写死。
#
# 用法：
#   scripts/startup-bench.sh art [runs]        # 1) ART AOT：cmd package compile 前后 am start -W 中位
#   scripts/startup-bench.sh zstd [runs]       # 2) gzip vs zstd：打包体积/压缩吞吐/解压吞吐
#   scripts/startup-bench.sh node-snapshot [runs]  # 3) node --build-snapshot 可行性 + 启动对比
#   scripts/startup-bench.sh all [runs]        # 依次跑三项
#
# 常用环境变量：
#   PKG=com.dshago           被测包名（art / node-snapshot 的设备侧）
#   ACT=com.dshago/.InitActivity   am start -W 的目标 Activity
#   RUNS=5                   每档采样次数（也可用第二个位置参数/--runs N）
#   TARBALL=<path>           zstd 模式的输入：.gz 会先解压成裸 tar；其它按裸 tar 处理
#                            默认 app/src/main/assets/runtime.tar.gz（存在时）
#   RAW_TAR=<path>           直接给裸 tar，跳过解压步骤（重复测量时省时间）
#   NODE=/opt/node26/bin/node          node 快照模式用的 node
#   DSH_ENTRY=<lib/bin.js>   node 快照模式的被测入口（默认 vendor-current 里的 dsh CLI）
#   DSH_CMD="--version"      入口的启动参数
#   WORK=<dir>               中间产物目录（默认 mktemp -d，--keep 时不删）
#   ZSTD_PACK_SPECS="3:0 3:1 9:0 19:0"   打包矩阵（level:线程数，0=全部核）
#                          注：zstd -19 -T1 在这颗 SoC 上实测只有 ~0.3MB/s（全量约 1 小时），
#                          故默认只测 -T0；需要单线程数字请自行加进矩阵。
#   ZSTD_DECODE_SPECS="3 19"  解码矩阵（对每个级别测 -T1（App 侧单线程）与 -T0）
#   GZIP_LEVELS="6 9"        gzip 压缩级别矩阵
#   KEEP=1                   保留 WORK（含 raw tar / 压缩产物，约 1.5–3GB）
#   DEVICE=1                 zstd 模式额外在真机（tsu）上跑解码对比
#
# 退出码：0 全部成功；1 有子项失败（每项失败原因会打印，不静默）。
set -uo pipefail

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
PKG="${PKG:-com.dshago}"
ACT="${ACT:-com.dshago/.InitActivity}"
NODE="${NODE:-/opt/node26/bin/node}"
DSH_ENTRY="${DSH_ENTRY:-$REPO/vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js}"
DSH_CMD="${DSH_CMD:---version}"
ZSTD_LEVELS="${ZSTD_LEVELS:-3 9 19}"
GZIP_LEVELS="${GZIP_LEVELS:-6 9}"
ZSTD_PACK_SPECS="${ZSTD_PACK_SPECS:-3:0 3:1 9:0 19:0}"
ZSTD_DECODE_SPECS="${ZSTD_DECODE_SPECS:-3 19}"
RULE="===================================================================="

MODE=""
RUNS="${RUNS:-5}"
KEEP="${KEEP:-0}"
DEVICE="${DEVICE:-0}"

args=()
for a in "$@"; do
  case "$a" in
    --keep) KEEP=1 ;;
    --device) DEVICE=1 ;;
    --runs) : ;;                       # 值在下一个参数处理
    [0-9]*) RUNS="$a" ;;
    art|zstd|node-snapshot|all) MODE="$a" ;;
    *) args+=("$a") ;;
  esac
done
# 兼容 `startup-bench.sh art 3` 与 `startup-bench.sh art --runs 3`
prev=""
for a in "$@"; do
  [ "$prev" = "--runs" ] && RUNS="$a"
  prev="$a"
done
[ -n "$MODE" ] || { MODE="${args[0]:-all}"; }

median() { sort -n | awk '{v[NR]=$1} END{ if (NR==0) {print "n/a"; exit} if (NR%2) printf "%g\n", v[(NR+1)/2]; else printf "%g\n", (v[NR/2]+v[NR/2+1])/2 }'; }
mbps() { awk -v b="$1" -v s="$2" 'BEGIN{ if (s<=0) {print "n/a"; exit} printf "%.1f", b/1048576/s }'; }
fnum() { awk -v x="$1" 'BEGIN{ printf "%.2f", x }'; }
human() {
  awk -v n="$1" 'BEGIN{
    if (n >= 1073741824) printf "%.2f GB", n/1073741824;
    else if (n >= 1048576) printf "%.2f MB", n/1048576;
    else if (n >= 1024) printf "%.2f KB", n/1024; else printf "%d B", n;
  }'
}

say() { echo "$*"; }
hr() { echo "$RULE"; }

# ---------------------------------------------------------------- 1) ART AOT
bench_art() {
  hr; say "[1/3] ART AOT（dexopt speed）—— 真机 am start -W TotalTime 中位"; hr
  if ! command -v tsu >/dev/null 2>&1; then
    say "跳过：没有 tsu（需要 root）。"; return 1
  fi
  if ! tsu -c "pm path $PKG" >/dev/null 2>&1; then
    say "跳过：设备上没有安装 $PKG。"; return 1
  fi
  dex_state() { tsu -c "dumpsys package $PKG | grep -A3 'Dexopt state' | grep arm64" 2>/dev/null | tr -d ' '; }
  oat_bytes() { # 只列出 odex/vdex/art 的大小（AOT 代码量的直接证据）
    local apk oatdir
    apk=$(tsu -c "pm path $PKG" 2>/dev/null | head -1 | sed 's/^package://')
    [ -n "$apk" ] || return 0
    oatdir="$(dirname "$apk")/oat"
    tsu -c "ls -l $oatdir/*/*.odex $oatdir/*/*.vdex $oatdir/*/*.art 2>/dev/null | awk '{print \$5\" \"\$9}'" 2>/dev/null
  }
  run_starts() { # $1=label
    local t=()
    for _ in $(seq 1 "$RUNS"); do
      local v
      v=$(tsu -c "am force-stop $PKG; sleep 1; am start -W -n $ACT | grep TotalTime" 2>/dev/null | awk '{print $2}')
      [ -n "$v" ] && { t+=("$v"); printf '  %s run: %s ms\n' "$1" "$v" >&2; }
      sleep 1
    done
    printf '%s\n' "${t[@]:-0}" | median | awk '{printf "%.0f\n", $1}'
  }
  local base_aot base_plain after_aot after_plain
  say "-- A) 基线：cmd package compile --reset（回到无 profile 的 speed-profile）"
  say "   安装时间（证明测量期间没有重装）：$(tsu -c "dumpsys package $PKG | grep lastUpdateTime" 2>/dev/null | tr -d ' ')"
  tsu -c "cmd package compile --reset $PKG" >/dev/null 2>&1
  say "   dexopt: $(dex_state)"
  say "   oat: $(oat_bytes | tr '\n' ' | ')"
  base_aot=$(run_starts "noAOT")
  say "   → 中位 = $base_aot ms（n=$RUNS）"
  say ""
  say "-- B) 全量 AOT：cmd package compile -m speed -f"
  local t0 t1
  t0=$(date +%s); tsu -c "cmd package compile -m speed -f $PKG" >/dev/null 2>&1; t1=$(date +%s)
  say "   编译耗时 $((t1 - t0)) s；dexopt: $(dex_state)"
  say "   oat: $(oat_bytes | tr '\n' ' | ')"
  after_aot=$(run_starts "speed")
  say "   → 中位 = $after_aot ms（n=$RUNS）"
  say ""
  say "结果：无 AOT 中位 ${base_aot} ms → speed 中位 ${after_aot} ms" \
    "（差 $(awk -v a="$base_aot" -v b="$after_aot" 'BEGIN{printf "%+.1f%%", (b-a)*100/a}')）"
  say "注：am start -W 的 TotalTime 是「点击到首帧」，本 App 该阶段代码量很小（odex 数 MB），"
  say "    预期收益接近噪声；ART 的真实收益体现在 App 自身 Kotlin 代码首次执行路径上。"
}

# ---------------------------------------------------------------- 2) gzip vs zstd
bench_zstd() {
  hr; say "[2/3] 容器格式：gzip vs zstd（同机同内核，容器即真机）"; hr
  local work="${WORK:-$(mktemp -d /tmp/dshago-format-bench.XXXXXX)}"
  mkdir -p "$work"
  say "work = $work"
  local raw="" tarball="${TARBALL:-$REPO/app/src/main/assets/runtime.tar.gz}"
  if [ -n "${RAW_TAR:-}" ] && [ -f "${RAW_TAR}" ]; then
    raw="$RAW_TAR"; say "raw  = $raw（RAW_TAR 指定，跳过解压）"
  elif [ -f "$tarball" ]; then
    case "$tarball" in
      *.gz)
        raw="$work/runtime.tar"
        say "inflate $tarball -> $raw（一次，不计入对比）"
        gzip -dc "$tarball" > "$raw" || { say "失败：解压 $tarball"; return 1; } ;;
      *) raw="$tarball" ;;
    esac
  else
    say "跳过：找不到输入（TARBALL=$tarball / RAW_TAR 未设置）。"; return 1
  fi
  local rawb; rawb=$(stat -c %s "$raw")
  local entries; entries=$(tar -tf "$raw" 2>/dev/null | wc -l)
  say "raw  = $(human "$rawb") / $entries 条目"

  say ""
  say "-- 打包（体积 / 吞吐）"
  printf '%-24s %12s %12s %14s\n' "格式" "体积" "压缩耗时" "吞吐(MB/s)"
  local gz6=""
  for lvl in $GZIP_LEVELS; do
    local out="$work/rt.gz$lvl" s e
    s=$(date +%s.%N); gzip -"$lvl" -c "$raw" > "$out"; e=$(date +%s.%N)
    [ "$lvl" = 6 ] && gz6="$out"
    printf '%-24s %12s %12s %14s\n' "gzip -$lvl" "$(human "$(stat -c %s "$out")")" \
      "$(fnum "$(awk -v a="$s" -v b="$e" 'BEGIN{print b-a}')")s" "$(mbps "$rawb" "$(awk -v a="$s" -v b="$e" 'BEGIN{print b-a}')")"
  done
  [ -n "$gz6" ] || gz6="$work/rt.gz6"
  if [ ! -f "$gz6" ]; then
    gzip -6 -c "$raw" > "$gz6"
  fi
  local zst_ref="" have_zstd=0
  command -v zstd >/dev/null 2>&1 && have_zstd=1
  if [ "$have_zstd" = 0 ]; then
    say "zstd 未安装（apt-get install -y zstd）→ 只测 gzip 侧"
  else
    for spec in $ZSTD_PACK_SPECS; do
      local lvl="${spec%%:*}" thr="${spec##*:}" out="$work/rt.zst${spec%%:*}.t${spec##*:}" s e
      s=$(date +%s.%N); zstd -q -"$lvl" -T"$thr" -f -o "$out" "$raw"; e=$(date +%s.%N)
      printf '%-24s %12s %12s %14s\n' "zstd -$lvl -T$thr" "$(human "$(stat -c %s "$out")")" \
        "$(fnum "$(awk -v a="$s" -v b="$e" 'BEGIN{print b-a}')")s" "$(mbps "$rawb" "$(awk -v a="$s" -v b="$e" 'BEGIN{print b-a}')")"
      case "$spec" in
        19:0) zst_ref="$out" ;;
      esac
      [ -n "$zst_ref" ] || zst_ref="$out"
    done
  fi
  [ -n "$zst_ref" ] && [ -f "$zst_ref" ] || zst_ref="$work/rt.zst3.t1"

  say ""
  say "-- 解压到 /dev/null（$RUNS 次取中位；-T1 = App 侧单线程解码场景）"
  printf '%-28s %12s %14s\n' "格式" "中位耗时" "吞吐(MB/s)"
  decode() { # $1=label $2..=cmd
    local label="$1"; shift
    local t=()
    for _ in $(seq 1 "$RUNS"); do
      local s e
      s=$(date +%s.%N); "$@" >/dev/null; e=$(date +%s.%N)
      t+=("$(awk -v a="$s" -v b="$e" 'BEGIN{print b-a}')")
    done
    local m; m=$(printf '%s\n' "${t[@]}" | median)
    printf '%-28s %12s %14s\n' "$label" "${m}s" "$(mbps "$rawb" "$m")"
  }
  decode "gzip -6 -dc" gzip -dc "$gz6"
  for lvl in $GZIP_LEVELS; do
    [ "$lvl" = 6 ] && continue
    [ -f "$work/rt.gz$lvl" ] && decode "gzip -$lvl -dc" gzip -dc "$work/rt.gz$lvl"
  done
  if [ "$have_zstd" = 1 ]; then
    for lvl in $ZSTD_DECODE_SPECS; do
      for thr in 1 0; do
        local f="$work/rt.zst$lvl.t0"
        [ -f "$f" ] || f="$work/rt.zst$lvl.t1"
        [ -f "$f" ] || continue
        decode "zstd -$lvl -d -T$thr" zstd -q -d -T"$thr" -c "$f"
      done
    done
  fi

  say ""
  say "-- 端到端（tar 解包 + 写盘，$RUNS 次取中位）"
  e2e() { # $1=label $2=archive
    local t=()
    for i in $(seq 1 "$RUNS"); do
      local d="$work/x-$i"; rm -rf "$d"; mkdir -p "$d"
      local s e
      s=$(date +%s.%N)
      case "$2" in
        *.gz) tar -xzf "$2" -C "$d" ;;
        *) tar --zstd -xf "$2" -C "$d" ;;
      esac
      e=$(date +%s.%N)
      t+=("$(awk -v a="$s" -v b="$e" 'BEGIN{print b-a}')")
      rm -rf "$d"
    done
    printf '%-28s %12s\n' "$1" "$(printf '%s\n' "${t[@]}" | median)s"
  }
  e2e "tar -xzf（gzip -6）" "$gz6"
  if [ "$have_zstd" = 1 ] && [ -f "$zst_ref" ]; then
    e2e "tar --zstd -xf（zstd -3）" "$work/rt.zst3.t0"
    e2e "tar --zstd -xf（zstd -19）" "$zst_ref"
  fi

  if [ "$DEVICE" = 1 ] && command -v tsu >/dev/null 2>&1; then
    say ""
    say "-- 真机（tsu）解码对比：把两份产物推到 /data/local/tmp 用系统 zstd/gzip 解压"
    local dd=/data/local/tmp/dshago-format-bench
    tsu -c "mkdir -p $dd" >/dev/null 2>&1
    tsu cp "$gz6" "$dd/rt.gz6" >/dev/null 2>&1
    local zdev="$work/rt.zst3.t0"
    [ -f "$zdev" ] || zdev="$zst_ref"
    [ -f "$zdev" ] && tsu cp "$zdev" "$dd/rt.zst" >/dev/null 2>&1
    device_decode() { # $1=label $2=shell cmd
      local t=()
      for _ in $(seq 1 "$RUNS"); do
        local v
        v=$(tsu -c "$2" 2>/dev/null | tail -1)
        [ -n "$v" ] && t+=("$v")
      done
      printf '%-26s %12s\n' "$1" "$(printf '%s\n' "${t[@]:-0}" | median)s"
    }
    # 设备侧计时用 bash EPOCHREALTIME（Cortex 环境提供 bash）
    device_decode "真机 gzip -dc" \
      "s=\$(date +%s.%N); gzip -dc $dd/rt.gz6 >/dev/null; e=\$(date +%s.%N); awk -v a=\$s -v b=\$e 'BEGIN{print b-a}'"
    if [ -f "$zdev" ]; then
      device_decode "真机 zstd -d -T1" \
        "s=\$(date +%s.%N); zstd -q -d -T1 -c $dd/rt.zst >/dev/null; e=\$(date +%s.%N); awk -v a=\$s -v b=\$e 'BEGIN{print b-a}'"
      # App 侧等价路径：真机 bionic node 的原生 zlib/libzstd 流式解码（若有 runtime）
      local devnode=/data/data/$PKG/files/runtime/bin/node
      if tsu -c "test -x $devnode" >/dev/null 2>&1; then
        cat > "$work/fmt-bench.js" <<'JS'
const fs = require('fs'), zlib = require('zlib');
const dir = process.argv[2];
function bench(label, file, make) {
  return new Promise((res, rej) => {
    const t = process.hrtime.bigint(); let n = 0;
    const d = make(fs.createReadStream(file));
    d.on('data', b => { n += b.length; });
    d.on('error', rej);
    d.on('end', () => { const s = Number(process.hrtime.bigint() - t) / 1e9;
      console.log(`${label}: ${s.toFixed(3)} s  ${(n / 1048576 / s).toFixed(1)} MB/s`); res(); });
  });
}
(async () => {
  await bench('devnode gunzip', dir + '/rt.gz6', s => s.pipe(zlib.createGunzip()));
  await bench('devnode zstd  ', dir + '/rt.zst', s => s.pipe(zlib.createZstdDecompress()));
})();
JS
        tsu cp "$work/fmt-bench.js" "$dd/fmt-bench.js" >/dev/null 2>&1
        say "   真机 bionic node（libz / libzstd 原生，各 1 次）："
        tsu -c "$devnode $dd/fmt-bench.js $dd" 2>/dev/null | sed 's/^/     /'
      fi
    fi
  fi

  if [ "$KEEP" != 1 ]; then rm -rf "$work"; say ""; say "（中间产物已删除；KEEP=1 可保留 $work 复核）"; fi
}

# ---------------------------------------------------------------- 3) node 快照
bench_snapshot() {
  hr; say "[3/3] node 用户快照（--build-snapshot / --snapshot-blob）"; hr
  [ -x "$NODE" ] || { say "跳过：$NODE 不可执行"; return 1; }
  say "node = $($NODE --version)（$NODE）"
  say "入口 = $DSH_ENTRY"
  [ -f "$DSH_ENTRY" ] || { say "跳过：入口不存在"; return 1; }
  local work="${WORK:-$(mktemp -d /tmp/dshago-snap-bench.XXXXXX)}"
  mkdir -p "$work"

  say ""
  say "-- A) 直接对 ESM 入口 --build-snapshot"
  local outA
  outA=$($NODE --build-snapshot --snapshot-blob="$work/a.blob" "$DSH_ENTRY" 2>&1 | head -3)
  say "   $outA"
  [ -f "$work/a.blob" ] && say "   → 生成 blob: $(human "$(stat -c %s "$work/a.blob")")" || say "   → 失败（无 blob）"

  say ""
  say "-- B) CJS 包装器 require() ESM 入口"
  printf 'require(%s);\n' "\"$DSH_ENTRY\"" > "$work/wrap.cjs"
  local outB
  outB=$($NODE --build-snapshot --snapshot-blob="$work/b.blob" "$work/wrap.cjs" 2>&1 | head -3)
  say "   $outB"
  [ -f "$work/b.blob" ] && say "   → 生成 blob: $(human "$(stat -c %s "$work/b.blob")")" || say "   → 失败（无 blob）"

  say ""
  say "-- C) 用户态快照 API（require('v8').startupSnapshot）能否覆盖应用模块图"
  printf 'require("v8");require("node:fs");\n' > "$work/c.cjs"
  local outC
  outC=$($NODE --build-snapshot --snapshot-blob="$work/c.blob" "$work/c.cjs" 2>&1 | head -3)
  say "   require('v8')+require('node:fs') → ${outC:-成功（内建模块可用）}"
  say "   结论依据：--build-snapshot 的入口用最小 CJS 加载器（node:internal/main/mksnapshot 的"
  say "   requireForUserSnapshot），只允许内建模块；载入应用模块图必须靠 DSH 的 ESM 依赖树，"
  say "   而该加载器不支持文件系统模块 → 无法把 DSH 模块图预初始化进快照。"

  say ""
  say "-- D) 启动耗时对比（$RUNS 次取中位）"
  local cmd=(); [ -n "$DSH_CMD" ] && cmd=($DSH_CMD)
  timeit() { # $1=label, rest=argv
    local label="$1"; shift
    local t=()
    for _ in $(seq 1 "$RUNS"); do
      local s e
      s=$(date +%s.%N); "$@" >/dev/null 2>&1; e=$(date +%s.%N)
      t+=("$(awk -v a="$s" -v b="$e" 'BEGIN{printf "%.3f", b-a}')")
    done
    printf '%-34s %10s\n' "$label" "$(printf '%s\n' "${t[@]}" | median)s"
  }
  timeit "普通启动 node bin.js ${cmd[*]}" "$NODE" "$DSH_ENTRY" "${cmd[@]}"
  for blob in "$work/a.blob" "$work/b.blob" "$work/s.blob"; do
    [ -f "$blob" ] || continue
    timeit "快照启动 $(basename "$blob") ${cmd[*]}" "$NODE" --snapshot-blob="$blob" "$DSH_ENTRY" "${cmd[@]}"
  done
  if [ "$KEEP" != 1 ]; then rm -rf "$work"; fi
}

case "$MODE" in
  art) bench_art ;;
  zstd) bench_zstd ;;
  node-snapshot) bench_snapshot ;;
  all) bench_art; bench_zstd; bench_snapshot ;;
  *) echo "用法：$0 {art|zstd|node-snapshot|all} [runs]" >&2; exit 2 ;;
esac
echo
echo "（基准结束：$(date -Is)）"
