#!/usr/bin/env bash
#
# pack-runtime.sh — 把「完整 runtime」打成单个 app/src/main/assets/runtime.tar.gz
#
# 背景（task-20）：松散 assets 方案会被 aapt2 打包时跳过 `.` 开头文件与无扩展名文件，
#   实测丢失 96 个（点文件 + node_modules/.bin 脚本）。改成单文件 tar.gz 后，aapt2 只
#   看到一个普通文件，内部结构（路径/权限/软链/点文件）全部由 tar 自己保留 → 零损失。
#
# 用户明确要求：体积不缩水，全量打包（不要 slim，不要首启下载替代内置）。
#   - vendor-current/ 的 node_modules 与 deepseek-ai 审计树都保留
#   - 不排除 sherpa-onnx / @img / @opentelemetry / openai
#   - node 二进制完整打入
#
# 产物（app/src/main/assets/runtime.tar.gz，与 FirstRunInitializer/TarGzExtractor 一致）：
#   默认 bionic 布局（self-contained，可在 App filesDir 以 app uid exec，不再依赖 glibc/Cortex）：
#     bin/node              ← bionic node 二进制（RUNPATH=$ORIGIN/../lib，/system/bin/linker64）
#     lib/                  ← node 依赖的全部 .so（RUNPATH=$ORIGIN，符号链接保留）
#     etc/tls/cert.pem      ← CA 证书；etc/resolv.conf、etc/hosts（c-ares / 兜底）
#   旧 glibc 布局（--with-node 指向无 lib+etc 的裸二进制，如 /opt/node26/bin/node）：
#     node                  ← glibc node 二进制（仅 root + /data/local/tmp 可 exec）
#   server/                 ← start.js、package.json、node_modules（含 http-proxy/node-pty/ws）
#                             （panel.js 与 static/ 已于 2026-12-09 删除：终端改用 dsh 官方内置插件）
#   vendor-current/         ← node_modules + deepseek-ai + package.json + package-lock.json + tree.json
#   container-bootstrap.sh  ← 无 root 容器兜底脚本（复制自 scripts/container-bootstrap.sh）
#   scripts/container-run.sh← 兜底脚本依赖
#
# tar 语义（零损失的关键）：
#   - vendor-current 顶层是软链（-> vendor-x.y.z），打包时「解析顶层」但「保留内部软链」：
#     用 cp -a <解析后的真实目录> 进 staging，这样 node_modules/.bin/* 的相对软链被原样保留。
#   - 不用 tar --dereference（那会把 .bin 软链也拍平），不用 aapt2 对松散文件过滤。
#
# 用法：
#   scripts/pack-runtime.sh                     # 打成 assets/runtime.tar.gz（默认 bionic 布局，零损失）
#   scripts/pack-runtime.sh --loose             # 旧行为：松散复制进 assets/runtime/（供对比，会丢点文件）
#   scripts/pack-runtime.sh --check             # 只估算体积 + 打临时 tar 并做「与源目录一致性」比对，不写 assets
#   scripts/pack-runtime.sh --with-node <path>  # 指定 node 二进制（默认 bionic bin/node）
#
# 注意：本脚本只做「打包」与「体积统计」，不会裁剪任何包/依赖。
set -euo pipefail

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
ASSETS="$REPO/app/src/main/assets"
TARBALL="$ASSETS/runtime.tar.gz"
LOOSE_DIR="$ASSETS/runtime"
NODE_BIN="${NODE_BIN:-$REPO/server/prebuilt/bionic-node/bin/node}"
CHECK_ONLY=0
LOOSE=0
STAGE=""
BIONIC_LAYOUT=0

usage() { sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//'; }

cleanup() {
  if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then
    rm -rf "$STAGE" 2>/dev/null || true
  fi
}
trap cleanup EXIT

while [ $# -gt 0 ]; do
  case "$1" in
    --check) CHECK_ONLY=1 ;;
    --loose) LOOSE=1 ;;
    --with-node) NODE_BIN="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
  esac
  shift
done

human() {
  awk -v n="$1" 'BEGIN{
    if (n >= 1073741824) printf "%.2f GB", n/1073741824;
    else if (n >= 1048576) printf "%.2f MB", n/1048576;
    else if (n >= 1024) printf "%.2f KB", n/1024;
    else printf "%d B", n;
  }'
}

# 解析符号链接到真实路径（vendor-current -> vendor-x.y.z；node 可能是软链）。
resolve() { readlink -f "$1"; }

dir_bytes() { # 文件/目录总字节（不存在返回 0）；-L 跟随符号链接
  [ -e "$1" ] || { echo 0; return; }
  du -sbL "$1" 2>/dev/null | awk '{print $1}'
}

# ---------------------------------------------------------------- 源校验
NODE_SRC=""
NODE_ROOT=""
if [ -x "$NODE_BIN" ]; then
  NODE_SRC="$(resolve "$NODE_BIN")"
  NODE_ROOT="$(dirname "$(dirname "$NODE_SRC")")"
fi
if [ -z "$NODE_SRC" ]; then
  echo "警告：node 不可执行：$NODE_BIN（将不打入 node，用 --with-node 指定正确路径）" >&2
elif [ -f "$NODE_ROOT/bin/node" ] && [ -d "$NODE_ROOT/lib" ] && [ -d "$NODE_ROOT/etc/tls" ]; then
  # bionic 布局：node 位于 <root>/bin/node，依赖 <root>/lib/*.so 与 <root>/etc/tls。
  # RUNPATH=$ORIGIN/../lib 依赖该相对布局，必须把 lib/ 与 CA 证书一起打进 runtime。
  BIONIC_LAYOUT=1
fi
[ -d "$REPO/server" ]      || { echo "错误：缺 $REPO/server" >&2; exit 1; }
[ -e "$REPO/vendor-current" ] || { echo "错误：缺 $REPO/vendor-current" >&2; exit 1; }

SERVER_SRC="$REPO/server"
VENDOR_SRC="$(resolve "$REPO/vendor-current")"
BOOT_SRC="$REPO/scripts/container-bootstrap.sh"
RUNNER_SRC="$REPO/scripts/container-run.sh"

NODE_BYTES=$(dir_bytes "$NODE_SRC")
if [ "$BIONIC_LAYOUT" = 1 ]; then
  LIB_BYTES=$(dir_bytes "$NODE_ROOT/lib")
  ETC_BYTES=$(dir_bytes "$NODE_ROOT/etc")
else
  LIB_BYTES=0
  ETC_BYTES=0
fi
SERVER_BYTES=$(( $(dir_bytes "$SERVER_SRC/start.js") \
  + $(dir_bytes "$SERVER_SRC/package.json") \
  + $(dir_bytes "$SERVER_SRC/node_modules") ))
VENDOR_BYTES=$(dir_bytes "$VENDOR_SRC")
BOOT_BYTES=$(dir_bytes "$BOOT_SRC")
RUNNER_BYTES=$(dir_bytes "$RUNNER_SRC")
TOTAL_BYTES=$((NODE_BYTES + LIB_BYTES + ETC_BYTES + SERVER_BYTES + VENDOR_BYTES + BOOT_BYTES + RUNNER_BYTES))

echo "=== dsh-ago runtime 体积（全量，不缩水）==="
echo "node           : $(human "$NODE_BYTES")  ($NODE_SRC)"
if [ "$BIONIC_LAYOUT" = 1 ]; then
  echo "lib (bionic)   : $(human "$LIB_BYTES")  (node 依赖 .so，\$ORIGIN 相对加载)"
  echo "etc (bionic)   : $(human "$ETC_BYTES")  (CA 证书 / resolv.conf / hosts)"
fi
echo "server         : $(human "$SERVER_BYTES")  (start.js + node_modules)"
echo "vendor-current : $(human "$VENDOR_BYTES")  (node_modules + deepseek-ai 审计树，全保留)"
echo "兜底脚本       : $(human $((BOOT_BYTES + RUNNER_BYTES)))"
echo "----------------------------------------"
echo "runtime 原始体积 : $(human "$TOTAL_BYTES")"
echo "打包方式         : tar.gz 单文件（零损失）"

# ---------------------------------------------------------------- 组装 staging
# 顶层 vendor-current 是软链：这里解析成真实目录后 cp -a，内部 .bin 软链原样保留。
build_stage() {
  STAGE="$(mktemp -d "${TMPDIR:-/tmp}/dsh-runtime-stage.XXXXXX")"
  echo
  echo "==> 组装 staging（$STAGE）"

  if [ -n "$NODE_SRC" ]; then
    if [ "$BIONIC_LAYOUT" = 1 ]; then
      echo "==> 复制 bionic node（bin/ lib/ etc/，RUNPATH=\$ORIGIN 相对布局）"
      cp -a "$NODE_ROOT/bin" "$STAGE/bin"
      cp -a "$NODE_ROOT/lib" "$STAGE/lib"
      cp -a "$NODE_ROOT/etc" "$STAGE/etc"
      chmod 755 "$STAGE/bin/node"
    else
      echo "==> 复制 node（glibc 裸二进制）"
      cp -a "$NODE_SRC" "$STAGE/node"
      chmod 755 "$STAGE/node"
    fi
  else
    echo "==> 跳过 node（未提供可执行二进制）"
  fi

  echo "==> 复制 server/（start.js、package.json、node_modules）"
  mkdir -p "$STAGE/server"
  for entry in start.js package.json node_modules; do
    cp -a "$SERVER_SRC/$entry" "$STAGE/server/$entry"
  done

  echo "==> 复制 vendor-current/（解析顶层软链，内部 .bin 软链与点文件全保留）"
  cp -a "$VENDOR_SRC" "$STAGE/vendor-current"

  echo "==> 复制容器兜底脚本"
  cp -a "$BOOT_SRC" "$STAGE/container-bootstrap.sh"
  mkdir -p "$STAGE/scripts"
  cp -a "$RUNNER_SRC" "$STAGE/scripts/container-run.sh"

  # 修正权限：node 与 .node 原生模块在解压后要可执行
  if [ "$BIONIC_LAYOUT" = 1 ]; then
    chmod 755 "$STAGE/bin/node" 2>/dev/null || true
  else
    chmod 755 "$STAGE/node" 2>/dev/null || true
  fi
  find "$STAGE" -name '*.node' -exec chmod 755 {} \; 2>/dev/null || true
}

# ---------------------------------------------------------------- 打 tar.gz
pack_tarball() {
  local out="$1"
  local entries=()
  if [ "$BIONIC_LAYOUT" = 1 ]; then
    [ -e "$STAGE/bin" ] && entries+=(bin)
    [ -e "$STAGE/lib" ] && entries+=(lib)
    [ -e "$STAGE/etc" ] && entries+=(etc)
  else
    [ -e "$STAGE/node" ] && entries+=(node)
  fi
  entries+=(server vendor-current container-bootstrap.sh scripts)
  tar -czf "$out" -C "$STAGE" "${entries[@]}"
}

# 统计 tar 内条目：文件/目录/软链
tar_stats() {
  local t="$1"
  local total files dirs links
  total=$(tar -tzf "$t" | wc -l)
  files=$(tar -tvzf "$t" | awk '$1 ~ /^-/ {c++} END {print c+0}')
  dirs=$(tar -tvzf "$t" | awk '$1 ~ /^d/ {c++} END {print c+0}')
  links=$(tar -tvzf "$t" | awk '$1 ~ /^l/ {c++} END {print c+0}')
  echo "   总条目     : $total（文件 $files / 目录 $dirs / 软链 $links）"
  echo "   压缩后体积 : $(human "$(stat -c %s "$t")")"
}

# ---------------------------------------------------------------- 松散模式（旧行为）
do_loose() {
  echo
  echo "==> [--loose] 松散复制进 $LOOSE_DIR（旧行为：会被 aapt2 丢点文件/软链）"
  rm -rf "$LOOSE_DIR" "$TARBALL"
  mkdir -p "$LOOSE_DIR"

  if [ -n "$NODE_SRC" ]; then
    if [ "$BIONIC_LAYOUT" = 1 ]; then
      cp -aL "$NODE_ROOT/bin" "$LOOSE_DIR/bin"
      cp -aL "$NODE_ROOT/lib" "$LOOSE_DIR/lib"
      cp -aL "$NODE_ROOT/etc" "$LOOSE_DIR/etc"
      chmod 755 "$LOOSE_DIR/bin/node"
    else
      cp -aL "$NODE_SRC" "$LOOSE_DIR/node"
      chmod 755 "$LOOSE_DIR/node"
    fi
  fi
  mkdir -p "$LOOSE_DIR/server"
  for entry in start.js package.json node_modules; do
    cp -aL "$SERVER_SRC/$entry" "$LOOSE_DIR/server/$entry"
  done
  cp -aL "$VENDOR_SRC" "$LOOSE_DIR/vendor-current"
  cp -a "$BOOT_SRC" "$LOOSE_DIR/container-bootstrap.sh"
  mkdir -p "$LOOSE_DIR/scripts"
  cp -a "$RUNNER_SRC" "$LOOSE_DIR/scripts/container-run.sh"
  if [ "$BIONIC_LAYOUT" = 1 ]; then
    chmod 755 "$LOOSE_DIR/bin/node" 2>/dev/null || true
  else
    chmod 755 "$LOOSE_DIR/node" 2>/dev/null || true
  fi
  find "$LOOSE_DIR" -name '*.node' -exec chmod 755 {} \; 2>/dev/null || true

  echo
  echo "==> 完成。assets/runtime 最终体积：$(human "$(dir_bytes "$LOOSE_DIR")")"
  exit 0
}

if [ "$LOOSE" = 1 ]; then
  do_loose
fi

# ---------------------------------------------------------------- 检查模式：打临时 tar + 一致性比对
if [ "$CHECK_ONLY" = 1 ]; then
  echo
  echo "[--check] 打临时 tar.gz 并做一致性比对（不写 assets）"
  build_stage
  TMP_TAR="$(mktemp "${TMPDIR:-/tmp}/dsh-runtime-check.XXXXXX.tar.gz")"
  rm -f "$TMP_TAR"
  pack_tarball "$TMP_TAR"
  echo
  echo "==> tar 内统计："
  tar_stats "$TMP_TAR"

  echo
  echo "==> 与源目录一致性比对（tar 内条目 vs staging 条目）："
  # tar -tzf 会给目录条目加尾部 '/'，find 不会；去掉尾部 '/' 再比，避免目录名误报差异
  tar -tzf "$TMP_TAR" | sed 's|/$||' | sort > "$TMP_TAR.listing"
  (cd "$STAGE" && find . -mindepth 1 | sed 's|^\./||' | sort) > "$TMP_TAR.source"
  if diff -u "$TMP_TAR.source" "$TMP_TAR.listing" > "$TMP_TAR.diff"; then
    echo "    一致：$(wc -l < "$TMP_TAR.listing") 个条目完全匹配（0 缺失 / 0 多余）"
  else
    echo "    不一致，差异（+ 为源有 tar 缺 / - 为 tar 有源缺）："
    cat "$TMP_TAR.diff" | head -50
    echo "    ...（共 $(wc -l < "$TMP_TAR.diff") 行差异）"
  fi

  # 抽查关键项
  echo
  echo "==> 抽查："
  echo "    点文件 .npmignore/.travis.yml :"
  tar -tzf "$TMP_TAR" | grep -E '(debug/\.npmignore|debug/\.travis\.yml)$' | head -4 || echo "    （未找到）"
  echo "    软链 node_modules/.bin/cordis :"
  tar -tvzf "$TMP_TAR" | grep 'vendor-current/node_modules/.bin/cordis' || echo "    （未找到）"
  echo "    node 可执行位 :"
  tar -tvzf "$TMP_TAR" | grep -E '(^| )node$' || echo "    （未找到）"

  rm -f "$TMP_TAR" "$TMP_TAR.listing" "$TMP_TAR.source" "$TMP_TAR.diff"
  echo
  echo "[--check] 完成（临时 tar 已删除，assets 未改动）。"
  exit 0
fi

# ---------------------------------------------------------------- 默认：打成 assets/runtime.tar.gz
echo
echo "==> 清理旧产物并重建"
rm -rf "$TARBALL" "$LOOSE_DIR"
mkdir -p "$ASSETS"

build_stage
pack_tarball "$TARBALL"

echo
echo "==> tar 内统计："
tar_stats "$TARBALL"

FINAL_BYTES=$(stat -c %s "$TARBALL")
echo
echo "==> 完成。$TARBALL"
echo "    最终体积：$(human "$FINAL_BYTES")（原始 $(human "$TOTAL_BYTES") 打成一个文件，零损失）"
echo "    松散目录已移除（assets/runtime 不再生成；用 --loose 可重新生成供对比）。"
