#!/usr/bin/env bash
#
# container-bootstrap.sh — 容器终端里一键准备并启动 dsh-ago（无 root 设备）
#
# 场景：无 root 设备用 Cortex 等「自带 glibc Linux 用户态」的容器终端来跑 node。
# 本脚本在容器里做四件事：
#   1) 校验当前在 glibc 容器内（不在则提示）；
#   2) 把 runtime（node + server + vendor + node_modules）就位到 $DSH_ROOT（幂等）；
#   3) chmod node 与 vendor 里的 *.node 原生模块；
#   4) 后台启动 server/start.js，打印访问地址。
#
# 用法：
#   scripts/container-bootstrap.sh [runtime 目录或 .tar.gz/.tar.xz]
#   scripts/container-bootstrap.sh --check   只检测、不下载/不启动
#
# 环境变量（不设置则用默认值）：
#   DSH_ROOT        运行根目录（默认 $HOME/dsh-ago）
#   RUNTIME_TARBALL runtime tarball 路径（等价于第一个位置参数）
#   PORT / PROXY_PORT               端口，默认 7070 / 8080
#                                   （终端走 dsh 官方内置插件，旧的 TERM_PORT/
#                                     8081 PTY 已随自研注入终端一并删除）
#
# 注：本脚本只「准备 + 后台启动」。前台调试请用 scripts/container-run.sh（自动选 root/容器两条路径）。

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNNER="$REPO_DIR/scripts/container-run.sh"

DSH_ROOT="${DSH_ROOT:-$HOME/dsh-ago}"
PORT="${PORT:-7070}"
PROXY_PORT="${PROXY_PORT:-8080}"
CHECK_ONLY=0
RUNTIME_INPUT="${RUNTIME_TARBALL:-}"

while [ $# -gt 0 ]; do
	case "$1" in
		--check) CHECK_ONLY=1 ;;
		-h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
		-*) echo "未知参数：$1" >&2; exit 2 ;;
		*) RUNTIME_INPUT="$1" ;;
	esac
	shift
done

log() { echo "[dsh-ago] $*"; }

# ---------------------------------------------------------------- 1) glibc 容器校验
in_glibc_container() {
	for p in /lib/ld-linux-aarch64.so.1 /lib64/ld-linux-aarch64.so.1 \
	         /lib/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2; do
		[ -e "$p" ] && return 0
	done
	command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi 'GLIBC'
}

if ! in_glibc_container; then
	cat >&2 <<'EOF'
[dsh-ago] 当前不是 glibc 容器终端（找不到 glibc 动态链接器）。
无 root 设备请先在 Cortex 等容器终端里运行本脚本；裸 Android shell（bionic）无法直接跑本仓库的 glibc node。
详见 docs/CONTAINER.md。
EOF
	exit 1
fi

# ---------------------------------------------------------------- --check
if [ "$CHECK_ONLY" = 1 ]; then
	echo "=== dsh-ago container-bootstrap 检测 ==="
	echo "容器(glibc) : yes"
	echo "DSH_ROOT    : $DSH_ROOT"
	echo "runtime 就位: $([ -x "$DSH_ROOT/node" ] && echo "node ✓" || echo "node 缺失") / $([ -f "$DSH_ROOT/server/start.js" ] || [ -f "$DSH_ROOT/start.js" ] && echo "start.js ✓" || echo "start.js 缺失")"
	echo "runtime 来源: ${RUNTIME_INPUT:-<未指定，假设 $DSH_ROOT 已就位>}"
	echo "启动端口    : proxy=$PROXY_PORT dsh=$PORT"
	exit 0
fi

# ---------------------------------------------------------------- 2) runtime 就位（幂等）
mkdir -p "$DSH_ROOT"

# 判定 DSH_ROOT 是否已就位（有 node + 入口脚本）
runtime_ready() {
	{ [ -x "$DSH_ROOT/node" ] || [ -x "$(command -v node 2>/dev/null || true)" ]; } && \
	{ [ -f "$DSH_ROOT/server/start.js" ] || [ -f "$DSH_ROOT/start.js" ]; }
}

if [ -n "$RUNTIME_INPUT" ]; then
	if [ -d "$RUNTIME_INPUT" ]; then
		log "从目录复制 runtime：$RUNTIME_INPUT → $DSH_ROOT"
		cp -a "$RUNTIME_INPUT"/. "$DSH_ROOT"/
	elif [ -f "$RUNTIME_INPUT" ]; then
		log "解压 runtime：$RUNTIME_INPUT → $DSH_ROOT"
		tar -xf "$RUNTIME_INPUT" -C "$DSH_ROOT"
	else
		echo "[dsh-ago] 指定的 runtime 不存在：$RUNTIME_INPUT" >&2
		exit 1
	fi
elif ! runtime_ready; then
	cat >&2 <<EOF
[dsh-ago] $DSH_ROOT 尚未就位（缺 node 或 start.js），且未指定 runtime 目录/tarball。

请先取得 runtime（与 APK assets/runtime 同构：node、server/start.js、vendor/、node_modules/、static/），
然后二选一：
  scripts/container-bootstrap.sh /path/to/runtime.tar.gz
  scripts/container-bootstrap.sh /path/to/runtime 目录
EOF
	exit 1
else
	log "runtime 已就位：$DSH_ROOT（跳过解压）"
fi

# ---------------------------------------------------------------- 3) chmod
if [ -f "$DSH_ROOT/node" ]; then
	chmod 755 "$DSH_ROOT/node" 2>/dev/null || log "警告：chmod $DSH_ROOT/node 失败"
fi
if [ -d "$DSH_ROOT/vendor" ]; then
	find "$DSH_ROOT/vendor" -name '*.node' -exec chmod 755 {} \; 2>/dev/null || true
fi
if [ -d "$DSH_ROOT/node_modules" ]; then
	find "$DSH_ROOT/node_modules" -name '*.node' -exec chmod 755 {} \; 2>/dev/null || true
fi
log "权限处理完成（node / *.node 已 chmod 755）"

# ---------------------------------------------------------------- 4) 校验 node
NODE_BIN=""
if [ -x "$DSH_ROOT/node" ]; then NODE_BIN="$DSH_ROOT/node"; else NODE_BIN="$(command -v node 2>/dev/null || true)"; fi
if [ -z "$NODE_BIN" ] || ! "$NODE_BIN" --version >/dev/null 2>&1; then
	echo "[dsh-ago] node 不可用（$NODE_BIN）；请把 glibc node 放进 $DSH_ROOT/node" >&2
	exit 1
fi
log "node 就绪：$("$NODE_BIN" --version)"

# ---------------------------------------------------------------- 5) 启动（后台 + pid + 日志）
START_JS=""
if [ -f "$DSH_ROOT/server/start.js" ]; then START_JS="$DSH_ROOT/server/start.js"
elif [ -f "$DSH_ROOT/start.js" ]; then START_JS="$DSH_ROOT/start.js"
else echo "[dsh-ago] 找不到 start.js（$DSH_ROOT 下需有 server/start.js 或 start.js）" >&2; exit 1; fi

mkdir -p "$DSH_ROOT/logs"
LOG_FILE="$DSH_ROOT/logs/server.log"
PID_FILE="$DSH_ROOT/dsh.pid"

if pgrep -f "start.js" >/dev/null 2>&1; then
	log "node 服务已在运行，跳过启动（pgrep 命中 start.js）"
else
	DSH_ROOT="$DSH_ROOT" DSH_HOME="$DSH_ROOT/.dsh" \
		nohup "$NODE_BIN" "$START_JS" --port "$PORT" --proxy-port "$PROXY_PORT" \
		>>"$LOG_FILE" 2>&1 &
	echo $! >"$PID_FILE"
	log "已后台启动 node 服务（pid $(cat "$PID_FILE")）"
fi

# ---------------------------------------------------------------- 打印访问地址
echo
echo "========== dsh-ago 已启动（容器模式） =========="
echo "访问地址    : http://127.0.0.1:$PROXY_PORT"
echo "终端        : dsh 官方内置终端（Web 侧边栏 / 6 个模型 PTY 工具），无需额外端口"
echo "日志        : $LOG_FILE"
echo "------------------------------------------------"
echo "提示：打开 com.dshago APK，WebView 会加载 http://127.0.0.1:$PROXY_PORT。"
echo "      容器与本机共享网络命名空间，127.0.0.1 互通（见 docs/CONTAINER.md）。"
echo "      停止服务  : pkill -f 'start.js'"
echo "================================================"
