#!/usr/bin/env bash
#
# pack-runtime.sh — 把「完整 runtime」塞进 app/src/main/assets/runtime/
#
# 用户明确要求：体积不缩水，全量打包（不要 slim，不要首启下载替代内置）。
#   - vendor-current/ 的 node_modules 与 deepseek-ai 审计树都保留
#   - 不排除 sherpa-onnx / @img / @opentelemetry / openai
#   - node 二进制完整打入
#
# 产物布局（app/src/main/assets/runtime/，与 FirstRunInitializer 的同步逻辑一致）：
#   node                    ← glibc node 二进制（默认 /opt/node26/bin/node，可用 --with-node 覆盖）
#   server/                 ← start.js、panel.js、static/、package.json、node_modules（含 http-proxy/node-pty/ws）
#   vendor-current/         ← node_modules + deepseek-ai + package.json + package-lock.json + tree.json
#   container-bootstrap.sh  ← 无 root 容器兜底脚本（复制自 scripts/container-bootstrap.sh）
#   scripts/container-run.sh← 兜底脚本依赖（container-bootstrap.sh 会找 scripts/container-run.sh）
#
# 用法：
#   scripts/pack-runtime.sh                     # 全量复制进 assets/runtime/
#   scripts/pack-runtime.sh --check             # 只估算体积，不复制
#   scripts/pack-runtime.sh --with-node <path>  # 指定 node 二进制（默认 /opt/node26/bin/node）
#
# 注意：本脚本只做「复制」与「体积统计」，不会裁剪任何包/依赖。
set -euo pipefail

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
ASSETS="$REPO/app/src/main/assets/runtime"
NODE_BIN="${NODE_BIN:-/opt/node26/bin/node}"
CHECK_ONLY=0

usage() { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --check) CHECK_ONLY=1 ;;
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
# 必须 dereference：APK 是 zip 条目，无法携带符号链接，复制时要复制「目标」而非链接本身。
resolve() { readlink -f "$1"; }

dir_bytes() { # 文件/目录总字节（不存在返回 0）；-L 跟随符号链接
  [ -e "$1" ] || { echo 0; return; }
  du -sbL "$1" 2>/dev/null | awk '{print $1}'
}

# ---------------------------------------------------------------- 源校验
NODE_SRC=""
if [ -x "$NODE_BIN" ]; then
  NODE_SRC="$(resolve "$NODE_BIN")"
fi
if [ -z "$NODE_SRC" ]; then
  echo "警告：node 不可执行：$NODE_BIN（将不打入 node，用 --with-node 指定正确路径）" >&2
fi
[ -d "$REPO/server" ]      || { echo "错误：缺 $REPO/server" >&2; exit 1; }
[ -e "$REPO/vendor-current" ] || { echo "错误：缺 $REPO/vendor-current" >&2; exit 1; }

SERVER_SRC="$REPO/server"
VENDOR_SRC="$(resolve "$REPO/vendor-current")"

NODE_BYTES=$(dir_bytes "$NODE_SRC")
# server 只取运行时条目（与复制步骤一致）：start.js、panel.js、static/、package.json、node_modules
SERVER_BYTES=$(( $(dir_bytes "$SERVER_SRC/start.js") + $(dir_bytes "$SERVER_SRC/panel.js") \
  + $(dir_bytes "$SERVER_SRC/static") + $(dir_bytes "$SERVER_SRC/package.json") \
  + $(dir_bytes "$SERVER_SRC/node_modules") ))
VENDOR_BYTES=$(dir_bytes "$VENDOR_SRC")
BOOT_BYTES=$(dir_bytes "$REPO/scripts/container-bootstrap.sh")
RUNNER_BYTES=$(dir_bytes "$REPO/scripts/container-run.sh")

TOTAL_BYTES=$((NODE_BYTES + SERVER_BYTES + VENDOR_BYTES + BOOT_BYTES + RUNNER_BYTES))

echo "=== dsh-ago runtime 体积（全量，不缩水）==="
echo "node           : $(human "$NODE_BYTES")  ($NODE_SRC)"
echo "server         : $(human "$SERVER_BYTES")  (start.js + node_modules)"
echo "vendor-current : $(human "$VENDOR_BYTES")  (node_modules + deepseek-ai 审计树，全保留)"
echo "兜底脚本       : $(human $((BOOT_BYTES + RUNNER_BYTES)))"
echo "----------------------------------------"
echo "runtime 原始体积 : $(human "$TOTAL_BYTES")"
echo "预计 APK 体积    : 约 $(human "$TOTAL_BYTES")（aapt2 对 assets 默认不做压缩时；"
echo "                   若 aapt2 对可压缩文本做压缩会明显更小。以 manual-build.sh 实际产出为准）"

if [ "$CHECK_ONLY" = 1 ]; then
  echo
  echo "[--check] 只估算，不复制。"
  exit 0
fi

# ---------------------------------------------------------------- 复制（全量）
echo
echo "==> 清理并重建 $ASSETS"
rm -rf "$ASSETS"
mkdir -p "$ASSETS"

if [ -n "$NODE_SRC" ]; then
  echo "==> 复制 node"
  cp -aL "$NODE_SRC" "$ASSETS/node"
  chmod 755 "$ASSETS/node"
else
  echo "==> 跳过 node（未提供可执行二进制）"
fi

echo "==> 复制 server/（start.js、panel.js、static/、package.json、node_modules）"
# 只取运行时需要的条目（task-18 规格）。node_modules.bak24 / test / prebuilt / *.log
# 属于构建残留（备份/测试/日志），不是包或依赖，不属于「不裁剪」范围，故不复制。
mkdir -p "$ASSETS/server"
for entry in start.js panel.js static package.json node_modules; do
  cp -aL "$SERVER_SRC/$entry" "$ASSETS/server/$entry"
done

echo "==> 复制 vendor-current/（node_modules + deepseek-ai 全保留，跟随符号链接复制目标）"
cp -aL "$VENDOR_SRC" "$ASSETS/vendor-current"

echo "==> 复制容器兜底脚本"
cp -a "$REPO/scripts/container-bootstrap.sh" "$ASSETS/container-bootstrap.sh"
mkdir -p "$ASSETS/scripts"
cp -a "$REPO/scripts/container-run.sh" "$ASSETS/scripts/container-run.sh"

# 修正权限：node 与 .node 原生模块在 zip/解压后要可执行
chmod 755 "$ASSETS/node" 2>/dev/null || true
find "$ASSETS" -name '*.node' -exec chmod 755 {} \; 2>/dev/null || true

FINAL_BYTES=$(dir_bytes "$ASSETS")
echo
echo "==> 完成。assets/runtime 最终体积：$(human "$FINAL_BYTES")"
echo "    全量内容已就位（未裁剪任何包/依赖）。"
