#!/usr/bin/env bash
# scripts/update-kernel.sh —— dsh-ago Chromium 内核（Cromite）更新脚本
#
# 用途：按 kernel/manifest.json 检查并升级设备上已安装的 Chromium/Cromite 内核，
#       不需要重新打包、重新安装 dsh-ago 的 APK 本体。
#
# 用法：
#   bash scripts/update-kernel.sh --check        # 只检查：已装 vs 清单
#   bash scripts/update-kernel.sh --apply        # 下载 → 校验 → 静默安装 → 复查
#   bash scripts/update-kernel.sh --apply --no-install   # 只下载 + 校验（联调/小额验证）
#   bash scripts/update-kernel.sh --rollback     # 用暂存的上一版 APK 回滚
#   bash scripts/update-kernel.sh --apply --force        # 忽略缓存，强制重新下载
#
# 环境变量：
#   KERNEL_MANIFEST=<path>  覆盖清单路径（默认 <repo>/kernel/manifest.json）
#   KERNEL_STAGE_DIR=<dir>  覆盖 APK 暂存目录；必须是 **Android 侧可见** 的路径
#                           （默认 /data/local/tmp/dsh-ago/kernel-cache，见下面 STAGE 说明）
#   KERNEL_URL=<url>        覆盖下载地址（优先于清单里的 url）
#   KERNEL_ROOT_CMD=<name>  覆盖 root 执行器（默认 tsu，其次 su）
#
# 为什么默认落在 /data/local/tmp/dsh-ago：pm 运行在 Android 的挂载命名空间里，
# 读不到本容器的 /tmp、/home（实测 `su -c "pm install -r --user 0 /tmp/fake.apk"`
# 报 "Unable to open file: /tmp/fake.apk, Consider using a file under /data/local/tmp/"），
# 所以待安装 APK 必须先落到 Android 可见目录。
#
# 退出码：0 成功；非 0 失败（下载 / 体积校验 / sha256 校验 / 安装 / 复查任一步失败）。

set -u
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"

MANIFEST="${KERNEL_MANIFEST:-$ROOT/kernel/manifest.json}"
CACHE_DIR="${KERNEL_STAGE_DIR:-}"
URL_OVERRIDE="${KERNEL_URL:-}"
ROOT_CMD=""
log_FILE=""
LOG_FILE=""
NOW="$(date +%Y%m%d-%H%M%S)"

MODE=""
NO_INSTALL=0
FORCE=0

# 清单字段（load_manifest 填充）
PKG=""
LATEST=""
CHANNEL=""
M_URL=""
M_SIZE=""
M_SHA=""

# ---------------------------------------------------------------- 日志与错误

log() {
  local line="[$(date '+%F %T')] $*"
  echo "$line"
  if [ -n "$LOG_FILE" ]; then
    echo "$line" >> "$LOG_FILE"
  fi
}

warn() {
  log "警告：$*"
}

fail() {
  log "错误：$*"
  exit 1
}

init_log() {
  local logs="$ROOT/logs"
  mkdir -p "$logs" 2>/dev/null || return 0
  LOG_FILE="$logs/update-kernel-$NOW.log"
  log "日志文件：$LOG_FILE"
}

human_size() {
  awk -v n="${1:-0}" 'BEGIN { printf "%.1f MiB", n / 1048576 }'
}

usage() {
  cat <<'EOF'
用法：
  bash scripts/update-kernel.sh --check
  bash scripts/update-kernel.sh --apply [--no-install] [--force]
  bash scripts/update-kernel.sh --rollback

选项：
  --check         对比「已安装内核版本」与「清单版本」，输出三行结论（不下载）
  --apply         下载 APK → 校验 size/sha256 → tsu pm install -r → 复查版本
  --rollback      用暂存的上一版 APK 重装回滚（带 -d 允许降级）
  --no-install    只做下载 + 校验，不执行安装（联调用；不会改动设备）
  --force         忽略已下载缓存，强制重新下载
  --manifest <p>  指定清单文件（默认 <repo>/kernel/manifest.json）
  --cache <dir>   指定 APK 暂存目录（默认 /data/local/tmp/dsh-ago/kernel-cache）
  --url <url>     指定下载地址（优先于清单里的 url）
  -h, --help      显示本帮助
EOF
}

# ---------------------------------------------------------------- 基础工具

need_tool() {
  command -v "$1" >/dev/null 2>&1 || fail "缺少依赖工具：$1"
}

# root 执行器：容器里的 su 对 pm 会 Permission Denial，真机 root 用 tsu。
detect_root_cmd() {
  if [ -n "${KERNEL_ROOT_CMD:-}" ]; then
    command -v "$KERNEL_ROOT_CMD" >/dev/null 2>&1 \
      || fail "KERNEL_ROOT_CMD 指定的命令不存在：$KERNEL_ROOT_CMD"
    ROOT_CMD="$KERNEL_ROOT_CMD"
  else
    local c
    for c in tsu su; do
      if command -v "$c" >/dev/null 2>&1; then
        ROOT_CMD="$c"
        break
      fi
    done
  fi
  [ -n "$ROOT_CMD" ] || fail "找不到 root 执行器（需要 tsu 或 su）"
  "$ROOT_CMD" -c "id" >/dev/null 2>&1 || fail "root 执行器不可用：$ROOT_CMD -c id 失败"
}

# 读取清单字段：mf <字段名>
mf() {
  node -e '
    const fs = require("fs");
    const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const v = j[process.argv[2]];
    process.stdout.write(v === undefined || v === null ? "" : String(v));
  ' "$MANIFEST" "$1"
}

load_manifest() {
  [ -f "$MANIFEST" ] || fail "清单文件不存在：$MANIFEST"
  need_tool node
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$MANIFEST" >/dev/null 2>&1 \
    || fail "清单不是合法 JSON：$MANIFEST"
  PKG="$(mf package)"
  LATEST="$(mf version)"
  CHANNEL="$(mf channel)"
  M_URL="$(mf url)"
  M_SIZE="$(mf size)"
  M_SHA="$(mf sha256)"
  [ -n "$PKG" ] || fail "清单缺少 package 字段：$MANIFEST"
  [ -n "$LATEST" ] || fail "清单缺少 version 字段：$MANIFEST"
  [ -n "$M_URL" ] || fail "清单缺少 url 字段：$MANIFEST"
}

# 版本比较：version_cmp <a> <b> → -1 / 0 / 1
version_cmp() {
  node -e '
    const parts = (v) => String(v).split(/[^0-9A-Za-z]+/).filter(Boolean);
    const a = parts(process.argv[1]);
    const b = parts(process.argv[2]);
    const n = Math.max(a.length, b.length);
    let r = 0;
    for (let i = 0; i < n && r === 0; i += 1) {
      const x = a[i];
      const y = b[i];
      if (x === undefined) { r = -1; break; }
      if (y === undefined) { r = 1; break; }
      const nx = /^[0-9]+$/.test(x);
      const ny = /^[0-9]+$/.test(y);
      if (nx && ny) { if (+x !== +y) r = +x < +y ? -1 : 1; }
      else if (x !== y) r = x < y ? -1 : 1;
    }
    process.stdout.write(String(r));
  ' "$1" "$2"
}

# 已安装版本：输出 "<版本>\t<来源>"；未装该包时退回系统 WebView 的版本。
installed_version() {
  local out ver wvname
  out="$("$ROOT_CMD" -c "dumpsys package $PKG 2>/dev/null" 2>/dev/null || true)"
  ver="$(printf '%s\n' "$out" | sed -n 's/^ *versionName=\(.*\)$/\1/p' | head -1 | tr -d '\r\n ')"
  if [ -n "$ver" ]; then
    printf '%s\t%s\n' "$ver" "package:$PKG"
    return 0
  fi
  # 清单包没装：退回当前系统 WebView（dumpsys webviewupdate 的 Current WebView package）
  out="$("$ROOT_CMD" -c "dumpsys webviewupdate 2>/dev/null" 2>/dev/null || true)"
  ver="$(printf '%s\n' "$out" | sed -n 's/.*Current WebView package.*(\([^,]*\), *\([^)]*\)).*/\2/p' | head -1 | tr -d '\r\n ')"
  wvname="$(printf '%s\n' "$out" | sed -n 's/.*Current WebView package.*(\([^,]*\), *\([^)]*\)).*/\1/p' | head -1 | tr -d '\r\n ')"
  if [ -n "$ver" ]; then
    printf '%s\t%s\n' "$ver" "system-webview:${wvname:-com.android.webview}"
    return 0
  fi
  printf '%s\t%s\n' "" "not-found"
}

# 暂存目录：优先 Android 可见路径（pm 必须能读到 APK）。
resolve_cache_dir() {
  if [ -n "$CACHE_DIR" ]; then
    mkdir -p "$CACHE_DIR" 2>/dev/null || fail "无法创建暂存目录：$CACHE_DIR"
    return 0
  fi
  local d
  for d in /data/local/tmp/dsh-ago /data/local/tmp; do
    if [ -d "$d" ] && [ -w "$d" ]; then
      CACHE_DIR="$d/kernel-cache"
      mkdir -p "$CACHE_DIR" 2>/dev/null || fail "无法创建暂存目录：$CACHE_DIR"
      return 0
    fi
  done
  CACHE_DIR="$ROOT/.kernel-cache"
  mkdir -p "$CACHE_DIR" 2>/dev/null || fail "无法创建暂存目录：$CACHE_DIR"
  warn "未找到 Android 可见暂存目录，改用 $CACHE_DIR（pm 可能读不到，安装会失败；可用 KERNEL_STAGE_DIR 指定）"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    node -e '
      const c = require("crypto"), f = require("fs");
      const h = c.createHash("sha256");
      h.update(f.readFileSync(process.argv[1]));
      process.stdout.write(h.digest("hex"));
    ' "$1"
  fi
}

file_size() {
  wc -c < "$1" | tr -d ' \n'
}

# 校验文件：体积 + （清单给了就）sha256。失败返回 1。
verify_file() {
  local f="$1" actual sha
  [ -f "$f" ] || { log "校验失败：文件不存在 $f"; return 1; }
  actual="$(file_size "$f")"
  if [ -n "$M_SIZE" ] && [ "$M_SIZE" != "0" ] && [ "$actual" != "$M_SIZE" ]; then
    log "体积校验失败：期望 $M_SIZE 字节（$(human_size "$M_SIZE")），实际 $actual 字节（$(human_size "$actual")）"
    return 1
  fi
  log "体积校验通过：$actual 字节（$(human_size "$actual")）"
  if [ -n "$M_SHA" ]; then
    sha="$(sha256_of "$f")"
    if [ "$sha" != "$M_SHA" ]; then
      log "sha256 校验失败："
      log "  期望：$M_SHA"
      log "  实际：$sha"
      return 1
    fi
    log "sha256 校验通过：$sha"
  else
    warn "清单未提供 sha256，跳过哈希校验（只校验体积）"
  fi
  return 0
}

# 下载候选地址：KERNEL_URL 覆盖 > 清单 url > mirrors[]
url_list() {
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const out = [];
    const push = (u) => { if (u && !out.includes(u)) out.push(u); };
    push(process.env.KERNEL_URL || "");
    push(j.url || "");
    for (const m of (j.mirrors || [])) push(m);
    process.stdout.write(out.join("\n"));
  ' "$MANIFEST"
}

# 下载到 dest（断点续传到 dest.part，成功后原子改名）
download_one() {
  local url="$1" dest="$2" part="$2.part" attempt rc
  for attempt in 1 2 3; do
    log "第 $attempt/3 次下载（curl -L -C - 断点续传）：$url"
    curl -L -C - --retry 2 --retry-delay 3 --connect-timeout 20 --max-time 7200 \
      -o "$part" \
      -w "  [curl] HTTP=%{http_code} 本次下载=%{size_download}B 用时=%{time_total}s\n" \
      "$url"
    rc=$?
    [ "$rc" -eq 0 ] || log "  [curl] 退出码 $rc（可能被中断，保留 .part 以便续传）"
    # 只有 curl 成功才认这个文件：失败时 .part 往往非空（半截包），
    # 原先「非空就 mv 成目标并视为成功」会把残缺 APK 当下载完成。
    if [ "$rc" -eq 0 ] && [ -s "$part" ]; then
      mv -f "$part" "$dest" || return 1
      chmod 644 "$dest" 2>/dev/null || true
      log "下载结束：$dest（$(file_size "$dest") 字节）"
      return 0
    fi
    log "本次未拿到数据（$part 为空），2s 后重试"
    sleep 2
  done
  return 1
}

# 安装 APK：install_apk <apk> <额外参数，可空>
install_apk() {
  local apk="$1" extra="${2:-}" out rc
  log "执行静默安装：$ROOT_CMD -c \"pm install -r ${extra:+$extra }--user 0 $apk\""
  out="$("$ROOT_CMD" -c "pm install -r ${extra:+$extra }--user 0 $apk" 2>&1)"
  rc=$?
  printf '%s\n' "$out" | sed 's/^/  [pm] /'
  if [ "$rc" -ne 0 ]; then
    log "安装失败：pm install 退出码 $rc"
    return 1
  fi
  if ! printf '%s' "$out" | tr -d '\r' | grep -q '^Success'; then
    log "安装失败：pm 未输出 Success"
    return 1
  fi
  return 0
}

# 预置「跳过首次运行」的浏览器 prefs。
#
# 为什么必须做：Cromite/Chromium 首次启动会进 FirstRunActivity（「Welcome to …」）；
# 本工程的目标机（云手机）不接受合成输入（input tap/swipe 退出码 0 但界面不变），
# 没法自动点掉。实测在 app_chrome / shared_prefs 全清的空状态下，先写
#   shared_prefs/<pkg>_preferences.xml  +  <boolean name="first_run_flow" value="true"/>
#   shared_prefs/ChromePrefs.xml         +  同上
# 再启动，直接进 chrome.Main（不再出现 FRE）。
seed_browser_first_run() {
  local pkg="$1" helper out
  helper="$CACHE_DIR/seed-browser-first-run.sh"
  cat > "$helper" <<'EOS'
#!/system/bin/sh
# 由 update-kernel.sh 生成：给浏览器内核预置「跳过首次运行」的 SharedPreferences。
set -u
pkg="$1"
data="/data/data/$pkg"
prefs="$data/shared_prefs"
command -v am >/dev/null 2>&1 && am force-stop "$pkg" 2>/dev/null
mkdir -p "$prefs" 2>/dev/null || exit 2
for f in "$prefs/${pkg}_preferences.xml" "$prefs/ChromePrefs.xml"; do
  if [ -f "$f" ]; then
    grep -q first_run_flow "$f" 2>/dev/null || \
      sed -i 's#</map>#<boolean name="first_run_flow" value="true" /></map>#' "$f" 2>/dev/null
  else
    printf '%s\n' '<?xml version="1.0" encoding="utf-8" standalone="yes" ?>' \
      '<map>' '    <boolean name="first_run_flow" value="true" />' '</map>' > "$f" || exit 3
  fi
done
chown -R "$(stat -c %u "$data")":"$(stat -c %g "$data")" "$prefs" 2>/dev/null
chmod 600 "$prefs/${pkg}_preferences.xml" "$prefs/ChromePrefs.xml" 2>/dev/null
n1="$(grep -c first_run_flow "$prefs/${pkg}_preferences.xml" 2>/dev/null)"; n1="${n1:-0}"
n2="$(grep -c first_run_flow "$prefs/ChromePrefs.xml" 2>/dev/null)"; n2="${n2:-0}"
echo "$n1 $n2"
[ "${n1:-0}" -ge 1 ] && [ "${n2:-0}" -ge 1 ]
EOS
  chmod 755 "$helper"
  out="$("$ROOT_CMD" -c "sh '$helper' '$pkg'" 2>&1)"
  local rc=$?
  printf '%s\n' "$out" | sed 's/^/  [seed] /'
  if [ "$rc" -eq 0 ]; then
    log "已预置跳过首次运行：$pkg（first_run_flow 计数：$out）"
    return 0
  fi
  warn "预置首次运行状态失败（$pkg，rc=$rc）——App 首次打开内核时仍会自己再试一次（需 root）"
  return 1
}

# 安装前确认 Android 侧的 pm 能读到该文件（容器 /tmp、/home 不行）
preflight_pm_readable() {
  local apk="$1" out
  out="$("$ROOT_CMD" -c "ls -l '$apk'" 2>&1)"
  if ! printf '%s' "$out" | grep -q "$apk"; then
    fail "Android 侧读不到待安装文件：$apk（pm 运行在 Android 命名空间，请把 KERNEL_STAGE_DIR 指到 /data/local/tmp 下）"
  fi
  log "Android 侧可读：$(printf '%s' "$out" | head -1)"
}

# ---------------------------------------------------------------- 各命令实现

cmd_check() {
  load_manifest
  detect_root_cmd
  local line inst src cmp needs reason
  line="$(installed_version)"
  IFS=$'\t' read -r inst src <<< "$line"
  log "清单文件：$MANIFEST"
  log "清单包名：$PKG（channel=${CHANNEL:-未标注}）"

  if [ -n "$inst" ]; then
    cmp="$(version_cmp "$inst" "$LATEST")"
    if [ "$cmp" -lt 0 ]; then
      needs="是"
      reason="$inst < $LATEST"
    else
      needs="否"
      reason="$inst >= $LATEST"
    fi
  else
    needs="是"
    reason="未检测到任何已装内核版本"
  fi

  echo "已装：${inst:-（未检测到）}（来源：${src}）"
  echo "清单：$LATEST（channel=${CHANNEL:-未标注}，包名=$PKG）"
  echo "是否需更新：$needs（$reason）"
  if [ "$needs" = "是" ]; then
    echo "提示：执行 bash scripts/update-kernel.sh --apply 升级；先看 docs/KERNEL-UPDATE.md 的流量/签名说明。"
  fi
  exit 0
}

cmd_apply() {
  load_manifest
  need_tool curl
  detect_root_cmd
  resolve_cache_dir
  [ -n "$M_SHA" ] || warn "清单未提供 sha256：只校验体积（建议补全以防镜像投毒）"

  local apk="$CACHE_DIR/${PKG}-${LATEST}.apk"
  local line inst src ok=0 url

  log "目标内核：$PKG $LATEST（channel=${CHANNEL:-未标注}）"
  log "暂存目录：$CACHE_DIR"
  log "目标文件：$apk"

  if [ "$FORCE" = "0" ] && [ -f "$apk" ]; then
    log "发现已下载文件，先做校验（--force 可强制重下）"
    if verify_file "$apk"; then
      log "缓存可用，跳过下载"
      ok=1
    else
      warn "缓存不可用，删除后重新下载"
      rm -f "$apk" "$apk.part"
    fi
  fi

  if [ "$ok" = "0" ]; then
    while IFS= read -r url; do
      [ -n "$url" ] || continue
      log "尝试地址：$url"
      if download_one "$url" "$apk"; then
        if verify_file "$apk"; then
          ok=1
          break
        fi
        warn "该地址下载结果校验不通过，换下一个镜像/重试"
        rm -f "$apk" "$apk.part"
      else
        warn "该地址下载失败，换下一个镜像"
      fi
    done <<< "$(url_list)"
  fi

  [ "$ok" = "1" ] || fail "所有地址都失败或校验不通过，未安装任何东西（可稍后重试，.part 会续传）"
  log "下载 + 校验完成：$apk"

  if [ "$NO_INSTALL" = "1" ]; then
    log "--no-install：跳过安装，设备未改动"
    exit 0
  fi

  preflight_pm_readable "$apk"

  # 暂存「上一版」：只有我们自己下载过的上一版才能回滚
  local cur="$CACHE_DIR/current.apk" prev="$CACHE_DIR/previous.apk"
  if [ -f "$cur" ]; then
    cp -f "$cur" "$prev" || fail "备份上一版 APK 失败"
    if [ -f "$CACHE_DIR/current.json" ]; then
      cp -f "$CACHE_DIR/current.json" "$CACHE_DIR/previous.json"
    fi
    log "已暂存上一版：$prev（回滚用）"
  else
    warn "暂存目录没有上一版 APK（首次更新），本次失败将无法自动回滚到旧内核"
  fi

  install_apk "$apk" "" || fail "安装失败：pm install 未成功（常见原因：与已装同名包签名不一致；换内核需先卸载旧包，见 docs/KERNEL-UPDATE.md）"

  # 预置「跳过首次运行」：不预置的话，嵌入式浏览器会停在 Welcome 页且本机无法自动点击。
  seed_browser_first_run "$PKG" || true

  # 复查
  line="$(installed_version)"
  IFS=$'\t' read -r inst src <<< "$line"
  log "安装后复查：已装 $inst（来源 $src）"
  if [ -z "$inst" ] || [ "$(version_cmp "$inst" "$LATEST")" -ne 0 ]; then
    fail "复查失败：安装后版本不是 $LATEST（实际 ${inst:-未检测到}）"
  fi

  mv -f "$apk" "$cur"
  cat > "$CACHE_DIR/current.json" <<EOF
{"version":"$LATEST","package":"$PKG","size":$(file_size "$cur"),"sha256":"$(sha256_of "$cur")","savedAt":"$(date '+%F %T')"}
EOF
  log "已记录当前版本：$CACHE_DIR/current.json"
  log "内核更新完成：$PKG $LATEST（无需重装 dsh-ago APK 本体）"
  exit 0
}

cmd_rollback() {
  load_manifest
  detect_root_cmd
  resolve_cache_dir
  local prev="$CACHE_DIR/previous.apk" meta="$CACHE_DIR/previous.json"
  [ -f "$prev" ] || fail "没有可回滚的上一版 APK：$prev（脚本只能回滚它自己下载过的版本）"

  local pver=""
  if [ -f "$meta" ]; then
    pver="$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version||""))}catch(e){}' "$meta")"
    # 用 previous.json 里的 size/sha256 校验回滚包
    local psize psha
    psize="$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).size||""))}catch(e){}' "$meta")"
    psha="$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sha256||""))}catch(e){}' "$meta")"
    if [ -n "$psize" ]; then
      local actual; actual="$(file_size "$prev")"
      [ "$actual" = "$psize" ] || fail "回滚包体积不符：期望 $psize，实际 $actual"
      log "回滚包体积校验通过：$actual 字节"
    fi
    if [ -n "$psha" ]; then
      local sha; sha="$(sha256_of "$prev")"
      [ "$sha" = "$psha" ] || fail "回滚包 sha256 不符：期望 $psha，实际 $sha"
      log "回滚包 sha256 校验通过：$sha"
    fi
  else
    warn "缺少 $meta，跳过回滚包完整性校验"
  fi
  [ -n "$pver" ] || warn "unknown" >/dev/null 2>&1

  preflight_pm_readable "$prev"
  log "回滚目标：${pver:-未知版本}（$prev）"
  # -d：允许 versionCode 降级（不带 -d 会 INSTALL_FAILED_VERSION_DOWNGRADE）
  install_apk "$prev" "-d" || fail "回滚安装失败"

  local line inst src
  line="$(installed_version)"
  IFS=$'\t' read -r inst src <<< "$line"
  log "回滚后复查：已装 $inst（来源 $src）"
  if [ -n "$pver" ] && [ "$(version_cmp "$inst" "$pver")" -ne 0 ]; then
    fail "回滚复查失败：期望 $pver，实际 ${inst:-未检测到}"
  fi

  mv -f "$prev" "$CACHE_DIR/current.apk"
  if [ -f "$meta" ]; then mv -f "$meta" "$CACHE_DIR/current.json"; fi
  log "回滚完成：$PKG → ${pver:-上一版}"
  exit 0
}

# ---------------------------------------------------------------- 参数解析

while [ $# -gt 0 ]; do
  case "$1" in
    --check) MODE="check"; shift ;;
    --apply) MODE="apply"; shift ;;
    --rollback) MODE="rollback"; shift ;;
    --no-install) NO_INSTALL=1; shift ;;
    --force) FORCE=1; shift ;;
    --manifest) MANIFEST="${2:-}"; shift 2 ;;
    --cache) CACHE_DIR="${2:-}"; shift 2 ;;
    --url) URL_OVERRIDE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; fail "未知参数：$1" ;;
  esac
done

[ -n "$MANIFEST" ] || fail "--manifest 需要路径"
if [ -n "$URL_OVERRIDE" ]; then
  export KERNEL_URL="$URL_OVERRIDE"
fi

case "$MODE" in
  check) init_log; cmd_check ;;
  apply) init_log; cmd_apply ;;
  rollback) init_log; cmd_rollback ;;
  *) usage; fail "需要 --check / --apply / --rollback 之一" ;;
esac
