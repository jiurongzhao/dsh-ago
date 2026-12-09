#!/usr/bin/env bash
#
# container-run.sh — dsh-ago 启动器（两条运行路径的自动选择）
#
# 定位：无 root 设备上的「容器终端」方案入口。proot / bionic-node(targetSdk 28) 方案均已放弃。
#
# 三段式检测（优先级从高到低）：
#   ① 有 root（tsu 或 su -c id 成功）     → 直接 exec node（现状路径，等价于 init-root.sh 的预启动）
#   ② 无 root 但已在容器内（Cortex 类，自带 glibc Linux 用户态）→ 直接 exec node（容器内原生运行）
#   ③ 都不满足（裸 Android shell、无 root）→ 打印「需要 Cortex/Termux 等容器终端」并非零退出
#
# 为什么「容器内」能跑：容器自带 glibc，而仓库/APK 携带的 node 是 glibc 构建；
#   容器与本机共享网络命名空间（实测 netns 相同），node 监听 127.0.0.1:8080 时
#   APK 的 WebView 能直接访问。详见 docs/CONTAINER.md。
#
# 用法：
#   scripts/container-run.sh [--check] [--port 7070] [--proxy-port 8080]
#   --check  只做检测、打印结论，不启动
#
# 环境变量（不设置则用下面的默认值）：
#   DSH_ROOT    运行根目录（含 node / start.js / vendor / node_modules）
#               有 root 时默认 /data/local/tmp/dsh-ago；容器内默认 $HOME/dsh-ago
#   NODE_BIN    node 解释器；默认 $DSH_ROOT/node，不存在则回退 PATH 里的 node
#   START_JS    服务端入口；默认 $DSH_ROOT/server/start.js，其次 $DSH_ROOT/start.js，再回退仓库内 server/start.js
#   DSH_HOME    dsh 可写主目录；默认 $DSH_ROOT/.dsh
#   DSH_VENDOR  dsh 包目录；默认不设置，交给 server/start.js 自动探测（它已支持）
#   PORT / PROXY_PORT  两个端口，默认 7070 / 8080
#   注：终端已改用 dsh 官方内置插件，自研注入终端与 8081 PTY 已删除，
#       所以不再需要 --term-port（旧参数仍可传，但只提示并忽略）。

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# ---------------------------------------------------------------- 参数解析
CHECK_ONLY=0
PORT="${PORT:-7070}"
PROXY_PORT="${PROXY_PORT:-8080}"

usage() {
	sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
	case "$1" in
		--check) CHECK_ONLY=1 ;;
		--port) PORT="$2"; shift ;;
		--proxy-port) PROXY_PORT="$2"; shift ;;
		--term-port) echo "提示：--term-port 已废弃（自研 8081 PTY 已于 2026-12-09 删除），忽略：$2" >&2; shift ;;
		-h|--help) usage; exit 0 ;;
		*) echo "未知参数：$1（用 --help 查看用法）" >&2; exit 2 ;;
	esac
	shift
done

# ---------------------------------------------------------------- 检测函数

# ① 有 root 吗？tsu 优先，其次 su。用 </dev/null 避免卡在密码提示上。
have_root() {
	if command -v tsu >/dev/null 2>&1; then
		tsu -c 'id' </dev/null >/dev/null 2>&1 && { ROOT_TOOL=tsu; return 0; }
	fi
	if command -v su >/dev/null 2>&1; then
		su -c 'id' </dev/null >/dev/null 2>&1 && { ROOT_TOOL=su; return 0; }
	fi
	return 1
}

# ② 是不是 glibc 容器（而非裸 Android / bionic Termux）？
#    判据：glibc 动态链接器存在；或 ldd --version 输出含 GLIBC。
is_glibc() {
	for p in /lib/ld-linux-aarch64.so.1 /lib64/ld-linux-aarch64.so.1 \
	         /lib/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2; do
		[ -e "$p" ] && { GLIBC_SIGNAL="loader:$p"; return 0; }
	done
	if command -v ldd >/dev/null 2>&1; then
		if ldd --version 2>&1 | grep -qi 'GLIBC'; then
			GLIBC_SIGNAL="ldd"; return 0
		fi
	fi
	return 1
}

# ② 已在容器内吗？三个判据（任一命中即可）：
#    1) Cortex 特征路径 /data/data/org.cortex.terminal/files/cortex/usr/bin/bash
#    2) LD_LIBRARY_PATH 含 cortex
#    3) glibc 可用（Android 原生只有 /system/bin/linker64，没有 glibc）
in_container() {
	if [ -e /data/data/org.cortex.terminal/files/cortex/usr/bin/bash ]; then
		CONTAINER_SIGNAL="cortex-bash"; return 0
	fi
	case "${LD_LIBRARY_PATH:-}" in
		*cortex*) CONTAINER_SIGNAL="LD_LIBRARY_PATH"; return 0 ;;
	esac
	if is_glibc; then
		CONTAINER_SIGNAL="$GLIBC_SIGNAL"; return 0
	fi
	return 1
}

# ---------------------------------------------------------------- 三段式判定
MODE="none"
ROOT_TOOL=""
CONTAINER_SIGNAL=""
GLIBC_SIGNAL=""

if have_root; then
	MODE="root"
elif in_container; then
	MODE="container"
else
	MODE="none"
fi

# ---------------------------------------------------------------- 解析运行路径
if [ -z "${DSH_ROOT:-}" ]; then
	if [ "$MODE" = "root" ]; then
		DSH_ROOT="/data/local/tmp/dsh-ago"
	else
		DSH_ROOT="${HOME:-/root}/dsh-ago"
	fi
fi

if [ -z "${NODE_BIN:-}" ]; then
	if [ -x "$DSH_ROOT/node" ]; then
		NODE_BIN="$DSH_ROOT/node"
	else
		NODE_BIN="$(command -v node 2>/dev/null || true)"
	fi
fi

if [ -z "${START_JS:-}" ]; then
	if [ -f "$DSH_ROOT/server/start.js" ]; then
		START_JS="$DSH_ROOT/server/start.js"
	elif [ -f "$DSH_ROOT/start.js" ]; then
		START_JS="$DSH_ROOT/start.js"
	elif [ -f "$REPO_DIR/server/start.js" ]; then
		START_JS="$REPO_DIR/server/start.js"
	else
		START_JS=""
	fi
fi

DSH_HOME="${DSH_HOME:-$DSH_ROOT/.dsh}"

# ---------------------------------------------------------------- 端口参数（转发给 start.js）
START_ARGS=(--port "$PORT" --proxy-port "$PROXY_PORT")

# ---------------------------------------------------------------- --check 只检测
if [ "$CHECK_ONLY" = 1 ]; then
	# 独立重跑「容器/glibc」两个检测，避免 root 优先短路导致误报（root 已在主流程判过）
	IS_IN_CONTAINER=0
	if in_container; then IS_IN_CONTAINER=1; fi
	IS_GLIBC=0
	if is_glibc; then IS_GLIBC=1; fi
	echo "=== dsh-ago container-run 检测 ==="
	echo "root 可用      : $([ "$MODE" = "root" ] && echo "yes（$ROOT_TOOL）" || echo no)"
	echo "容器环境(glibc): $([ "$IS_IN_CONTAINER" = 1 ] && echo "yes（$CONTAINER_SIGNAL）" || echo no)"
	echo "glibc 可用     : $([ "$IS_GLIBC" = 1 ] && echo "yes（$GLIBC_SIGNAL）" || echo no)"
	echo "选中路径       : $MODE"
	echo "---"
	echo "DSH_ROOT  : $DSH_ROOT"
	echo "NODE_BIN  : ${NODE_BIN:-<未找到>}"
	echo "START_JS  : ${START_JS:-<未找到>}"
	echo "DSH_HOME  : $DSH_HOME"
	if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; then
		echo "node 版本 : $("$NODE_BIN" --version 2>&1 || echo '<运行失败>')"
	else
		echo "node 版本 : <未找到或不可执行>"
	fi
	echo "启动端口  : proxy=$PROXY_PORT dsh=$PORT"
	[ -f "$START_JS" ] || echo "警告：未找到 start.js（$DSH_ROOT 下需有 server/start.js 或 start.js）"
	exit 0
fi

# ---------------------------------------------------------------- 启动前校验
if [ "$MODE" = "none" ]; then
	cat >&2 <<'EOF'
[dsh-ago] 无法启动：当前既不是 root 环境，也不在 glibc 容器终端里。

无 root 设备的运行方式是「容器终端」（Cortex 等自带 glibc Linux 用户态的终端）：
  1. 在容器终端里解压/克隆 dsh-ago 的 runtime（含 node + server + vendor）；
  2. 在容器里运行 scripts/container-run.sh（或 scripts/container-bootstrap.sh 一键准备）；
  3. 打开 APK（com.dshago），WebView 加载 http://127.0.0.1:8080。

裸 Android shell（无 root、无 glibc）无法直接 exec 本仓库的 glibc node，故退出。
详见 docs/CONTAINER.md。
EOF
	exit 1
fi

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
	echo "[dsh-ago] 找不到可执行的 node：$NODE_BIN" >&2
	echo "[dsh-ago] 请设置 NODE_BIN，或确保 \$DSH_ROOT/node 存在。" >&2
	exit 1
fi

if [ -z "$START_JS" ] || [ ! -f "$START_JS" ]; then
	echo "[dsh-ago] 找不到服务端入口 start.js（$DSH_ROOT 下需有 server/start.js 或 start.js）" >&2
	exit 1
fi

# ---------------------------------------------------------------- 启动
mkdir -p "$DSH_HOME"

# 内联进命令的 env 前缀（root 模式经 su/tsu 中转，避免其清空环境）
ENV_PREFIX="DSH_HOME='$DSH_HOME'"
[ -n "${DSH_VENDOR:-}" ] && ENV_PREFIX="$ENV_PREFIX DSH_VENDOR='$DSH_VENDOR'"

if [ "$MODE" = "root" ]; then
	echo "[dsh-ago] 路径：root 直接模式（$ROOT_TOOL）→ $NODE_BIN"
	exec "$ROOT_TOOL" -c "cd '$DSH_ROOT' && $ENV_PREFIX exec '$NODE_BIN' '$START_JS' ${START_ARGS[*]}"
else
	echo "[dsh-ago] 路径：容器终端模式（$CONTAINER_SIGNAL）→ $NODE_BIN"
	cd "$DSH_ROOT"
	export DSH_HOME
	[ -n "${DSH_VENDOR:-}" ] && export DSH_VENDOR
	exec "$NODE_BIN" "$START_JS" "${START_ARGS[@]}"
fi
