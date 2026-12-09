#!/system/bin/sh
# dsh-ago 开机初始化脚本（需要 root；用于 Magisk / KernelSU 的 service.d）
#
# 放置位置：/data/adb/service.d/init-dsh-ago.sh   权限：chmod 0755
# 该目录下的 .sh 文件由 magiskd（或 KernelSU 的 su 守护进程）在开机阶段以 root 身份、
# 用 /system/bin/sh 执行一次，无需 App 先启动。若不用 Magisk/KernelSU，也可以手工执行：
#   su -c 'sh /data/local/tmp/dsh-ago/scripts/init-root.sh'
#
# 本脚本做四件事：
#   1. 关掉 SELinux 强制模式（enforcing -> permissive），让 root PTY 与 node 子进程不被拦；
#   2. 准备固定工作目录 /data/local/tmp/dsh-ago（App 与 node 都以它作为 cwd）；
#   3. 给包 com.dshago 授予存储权限、加入电池优化白名单，降低被系统/厂商清理的概率；
#   4. 建好 node_modules 里的 @deepseek-ai/* 软链接（assets 里无法保存符号链接），
#      然后在可选开关打开时预启动 Node 服务端（server/start.js）。
#
# 风险提示（务必阅读 docs/KNOWN-LIMITS.md）：
#   * setenforce 0 会全局降低设备的安全隔离，任何 App 都能利用降级后的策略；
#   * 工作目录 chmod 777 意味着同机任意 App 都能读写其中内容
#     （含 DSH 配置、会话数据，以及反代注入页面对同机进程可见的 PTY token）；
#   * 终端面板以 root 身份运行 shell，token 是唯一防线，绝不要暴露到局域网。
#
# 可用环境变量（不设置时用下面的默认值）：
#   APP_DIR   工作目录，默认 /data/local/tmp/dsh-ago
#   PKG       包名，默认 com.dshago
#   PRESTART  是否预启动 Node 服务端：1=是（默认），0=否

set -e

APP_DIR="${APP_DIR:-/data/local/tmp/dsh-ago}"
PKG="${PKG:-com.dshago}"
PRESTART="${PRESTART:-1}"

NODE_BIN="$APP_DIR/node"
# 服务端入口的位置取决于 App 怎么拉起（两者并存时优先 server/start.js）：
#   * $APP_DIR/start.js        —— app/RootNodeLauncher.kt 当前执行 `./node start.js`
#                                 （打包时把 server/start.js 放到 runtime 根）
#   * $APP_DIR/server/start.js —— 若 App 改为 `./node server/start.js`
if [ -f "$APP_DIR/server/start.js" ]; then
	START_JS="$APP_DIR/server/start.js"
else
	START_JS="$APP_DIR/start.js"
fi
VENDOR_DIR="$APP_DIR/vendor"
# 注意这两个名字不一样，别写混：
#   VENDOR_SUBDIR 是仓库里的目录名（vendor/deepseek-ai）
#   NPM_SCOPE     是 npm 的 scope（node_modules/@deepseek-ai），带 @
VENDOR_SUBDIR="deepseek-ai"
NPM_SCOPE="@deepseek-ai"
NM_DIR="$APP_DIR/node_modules/$NPM_SCOPE"
LOG_DIR="$APP_DIR/logs"
LOG_FILE="$LOG_DIR/boot.log"

log() {
	echo "[dsh-ago] $*"
}

mkdir -p "$LOG_DIR"
# 从这里开始，脚本的 stdout/stderr 全部落到这个日志，便于开机后排查。
# 注意：magiskd 侧因此看不到后续输出，排查请直接看 $LOG_FILE。
exec >>"$LOG_FILE" 2>&1

log "===== $(date 2>/dev/null || echo 'boot') init-root.sh 开始 ====="

# ---------------------------------------------------------------------------
# 1. SELinux：转到 permissive
# ---------------------------------------------------------------------------
# node 释放到 /data/local/tmp 之后要 spawn su shell、要监听 127.0.0.1:7070/8080/8081，
# 在 enforcing + 默认 untrusted_app 域下极易被拒绝；本项目按 permissive 设计。
if command -v setenforce >/dev/null 2>&1; then
	setenforce 0 2>/dev/null || log "警告：setenforce 0 失败（可能内核不支持或已为 permissive）"
	log "SELinux 当前状态：$(getenforce 2>/dev/null || echo unknown)"
else
	log "警告：找不到 setenforce，跳过 SELinux 设置"
fi

# ---------------------------------------------------------------------------
# 2. 工作目录
# ---------------------------------------------------------------------------
mkdir -p "$APP_DIR" "$LOG_DIR"
chmod 777 "$APP_DIR"
log "工作目录就绪：$APP_DIR"

# ---------------------------------------------------------------------------
# 3. App 权限与后台存活
# ---------------------------------------------------------------------------
# 注意：pm grant 要求包已安装且已声明该权限，首次刷机/未安装时会失败，故一律容错。
if pm path "$PKG" >/dev/null 2>&1; then
	log "检测到已安装的 $PKG"
else
	log "警告：$PKG 尚未安装，权限与白名单操作可能无效（装好 App 后重跑本脚本即可）"
fi

for PERM in \
	android.permission.READ_EXTERNAL_STORAGE \
	android.permission.WRITE_EXTERNAL_STORAGE \
	android.permission.MANAGE_EXTERNAL_STORAGE \
	android.permission.POST_NOTIFICATIONS; do
	pm grant "$PKG" "$PERM" 2>/dev/null || log "跳过授权（未声明或已授予）：$PERM"
done

# 全文件访问（Android 11+ 只有 appops 能真正打开）
cmd appops set "$PKG" MANAGE_EXTERNAL_STORAGE allow 2>/dev/null || true
# 电池优化白名单：对应 task 要求的 cmd deviceidle whitelist +com.dshago
cmd deviceidle whitelist "+$PKG" 2>/dev/null || log "警告：deviceidle whitelist 失败（旧版本可尝试 dumpsys deviceidle whitelist +$PKG）"
# 允许后台运行，进一步减少被冻结的概率
cmd appops set "$PKG" RUN_IN_BACKGROUND allow 2>/dev/null || true
cmd appops set "$PKG" RUN_ANY_IN_BACKGROUND allow 2>/dev/null || true
log "权限与后台白名单处理完成"

# ---------------------------------------------------------------------------
# 4. vendor 软链接（幂等）
# ---------------------------------------------------------------------------
# 原因：APK 的 assets 是 zip 条目，无法携带符号链接；而 370 个包互相 import
# "@deepseek-ai/<包名>"，Node 只能在 node_modules 下找到它们。若把 vendor 原样复制进
# node_modules 会让 APK 再多出约 103 MB，因此这里在设备上用软链接建立解析入口
# （/data 分区支持 symlink，/sdcard 等 FAT 分区不支持）。
# 依赖（zod、ws、koffi 等 58 个外部包）放在 $APP_DIR/node_modules 下，符号链接解析到
# vendor 里的真实路径后向上查找同样能命中，故只装一份依赖即可。
link_vendor() {
	[ -d "$VENDOR_DIR/$VENDOR_SUBDIR" ] || return 0
	mkdir -p "$NM_DIR"
	for PKG_DIR in "$VENDOR_DIR/$VENDOR_SUBDIR"/*; do
		[ -d "$PKG_DIR" ] || continue
		NAME="${PKG_DIR##*/}"
		if [ -e "$NM_DIR/$NAME" ] || [ -L "$NM_DIR/$NAME" ]; then
			continue
		fi
		ln -s "$PKG_DIR" "$NM_DIR/$NAME" 2>/dev/null || log "警告：软链接失败：$NAME"
	done
	COUNT=$(ls -1 "$NM_DIR" 2>/dev/null | wc -l)
	log "node_modules/$NPM_SCOPE 已链接 $COUNT 个包"
	return 0
}
link_vendor || log "警告：vendor 链接步骤出错（继续）"

# ---------------------------------------------------------------------------
# 5. 可选：预启动 Node 服务端
# ---------------------------------------------------------------------------
# server/start.js 会自己生成随机 TERM_TOKEN（客户端 HTML 注入时带上），并监听
#   127.0.0.1:8080（反向代理，App 加载它）-> 127.0.0.1:7070（dsh --profile web）
#   127.0.0.1:8081（PTY WebSocket，root shell）
# 预启动只是省掉「打开 App 才拉起服务」的等待；App 侧 RootNodeLauncher.kt 有 pgrep 幂等保护，
# 重复启动会被它跳过，所以两边都做是安全的。
#
# 为什么「预启动」在本工程里不只是优化：app/RootNodeLauncher.kt 启动 node 时
# **没有**设置 DSH_VENDOR，于是 server/start.js 用默认值
# /data/local/tmp/dsh-ago/vendor/deepseek-ai 去拼 `lib/bin.js`，
# 拼出来是 .../vendor/deepseek-ai/lib/bin.js（少了 /dsh 一层，不存在）→ 子进程 spawn 失败。
# 本脚本在预启动时显式传入正确的 DSH_VENDOR，App 随后会因为 pgrep 命中而跳过它自己那次启动。
# 也就是说：**保持 PRESTART=1 才是当前唯一能跑通的启动路径**，直到 app 或 server 修好这个不一致。
#
# DSH_VENDOR 的取值要与 server/start.js 的拼法一致：当前 start.js 是
#   path.join(DSH_VENDOR, 'lib', 'bin.js')
# 所以它必须指向 dsh 包目录本身（.../vendor/deepseek-ai/dsh），
# 而不是 vendor 根目录；指错就会 spawn 失败（ENOENT）。这里做成自动探测，
# 两种拼法都能兜住。
DSH_VENDOR_ABS="$VENDOR_DIR/$VENDOR_SUBDIR/dsh"
if [ ! -f "$DSH_VENDOR_ABS/lib/bin.js" ]; then
	DSH_VENDOR_ABS="$VENDOR_DIR/$VENDOR_SUBDIR"
	log "警告：未找到 $VENDOR_DIR/$VENDOR_SUBDIR/dsh/lib/bin.js，DSH_VENDOR 退化为 $DSH_VENDOR_ABS"
fi

if [ "$PRESTART" = "1" ] && [ -x "$NODE_BIN" ] && [ -f "$START_JS" ]; then
	# 用宽泛的 "start.js" 匹配，与 app/RootNodeLauncher.kt 的 pgrep -f 'start.js' 保持一致，
	# 这样两边互为幂等，不会重复抢 7070/8080/8081 端口。
	if pgrep -f "start.js" >/dev/null 2>&1; then
		log "Node 服务端已在运行，跳过预启动"
	else
		cd "$APP_DIR"
		# DSH_HOME 指向可写目录，否则 dsh 会尝试写 ~/.dsh 而失败
		# DSH_VENDOR 供 server/start.js 定位 dsh 入口（见上面的说明）
		DSH_HOME="$APP_DIR/.dsh" \
		DSH_VENDOR="$DSH_VENDOR_ABS" \
		nohup "$NODE_BIN" "$START_JS" --port 7070 --term-port 8081 >>"$LOG_DIR/server.log" 2>&1 &
		log "已预启动 Node 服务端（pid $!）"
	fi
elif [ "$PRESTART" = "1" ]; then
	log "跳过预启动：$NODE_BIN 或 $START_JS 尚不存在（首次启动 App 后会释放）"
fi

log "===== init-root.sh 结束（exit 0）====="
exit 0
