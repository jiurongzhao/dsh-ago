#!/usr/bin/env bash
# dsh-ago 构建脚本：在 x86_64 Linux + Android SDK 上产出 release APK
#
# 用法：
#   scripts/build-apk.sh                # 完整构建（预先检查 assets）
#   scripts/build-apk.sh --check-only   # 只做预检，不调 gradlew
#   scripts/build-apk.sh --debug        # 构建 debug 变体
#
# 本脚本只负责「封装 + 预检」，不下载任何东西：Chromium APK 与 aarch64 node 二进制
# 属于外部产物，必须事前放进 app/src/main/assets/（缺失时脚本会打印获取方式并退出）。
# 详见 docs/BUILD.md。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

APP_DIR="$REPO_ROOT/app"
ASSETS_DIR="$APP_DIR/src/main/assets"
CHROMIUM_APK="$ASSETS_DIR/chromium/browser.apk"
NODE_BIN="$ASSETS_DIR/runtime/node"

MODE="release"
CHECK_ONLY=0
for ARG in "$@"; do
	case "$ARG" in
		--check-only) CHECK_ONLY=1 ;;
		--debug) MODE="debug" ;;
		-h|--help)
			sed -n '2,12p' "${BASH_SOURCE[0]}"
			exit 0
			;;
		*)
			echo "错误：未知参数 $ARG" >&2
			exit 2
			;;
	esac
done

fail() {
	echo "" >&2
	echo "错误：$*" >&2
	exit 1
}

echo "== dsh-ago 构建预检 =="
echo "仓库根目录：$REPO_ROOT"

# ---------------------------------------------------------------------------
# 1. 构建机架构与工具链
# ---------------------------------------------------------------------------
ARCH="$(uname -m)"
case "$ARCH" in
	x86_64|amd64) ;;
	*) fail "构建机必须是 x86_64 Linux（当前 $ARCH）。Android SDK 的 aapt2/d8 与 Chromium 预编译产物都按 x86_64 提供，交叉构建会失败。" ;;
esac
echo "[1/6] 架构检查通过：$ARCH"

command -v java >/dev/null 2>&1 || fail "找不到 java。安装 JDK 17（Gradle 与 Android Gradle Plugin 需要）并把 JAVA_HOME 指过去。"
echo "        JDK：$(java -version 2>&1 | head -1)"

if [ -n "${ANDROID_HOME:-}" ] || [ -n "${ANDROID_SDK_ROOT:-}" ] || [ -f "$APP_DIR/local.properties" ]; then
	echo "         Android SDK：${ANDROID_HOME:-${ANDROID_SDK_ROOT:-（local.properties 中 sdk.dir）}}"
else
	fail "未检测到 Android SDK。设置 ANDROID_HOME（或 ANDROID_SDK_ROOT），或在 app/local.properties 写 sdk.dir=/path/to/android-sdk。需要 platform-tools、platforms;android-34、build-tools;34.x。"
fi

# ---------------------------------------------------------------------------
# 2. Gradle 工程
# ---------------------------------------------------------------------------
[ -d "$APP_DIR" ] || fail "找不到 app/ 工程目录：$APP_DIR"
# Gradle 工程根：本仓库的 settings.gradle.kts / gradle.properties 在仓库根，
# 其中 include(":app")，所以 wrapper 应该在仓库根运行；同时兼容把工程根放在 app/ 的布局。
if [ -f "$REPO_ROOT/settings.gradle.kts" ] || [ -f "$REPO_ROOT/settings.gradle" ]; then
	GRADLE_ROOT="$REPO_ROOT"
elif [ -f "$APP_DIR/settings.gradle.kts" ] || [ -f "$APP_DIR/settings.gradle" ]; then
	GRADLE_ROOT="$APP_DIR"
else
	fail "找不到 settings.gradle.kts：仓库根与 app/ 下都没有。请确认工程完整。"
fi
GRADLEW="$GRADLE_ROOT/gradlew"
if [ ! -x "$GRADLEW" ]; then
	fail "找不到可执行的 gradlew：$GRADLEW

请在 Gradle 工程根生成 wrapper（需要本机已装 gradle）：
  cd $GRADLE_ROOT && gradle wrapper --gradle-version 8.1.1
生成 gradlew、gradlew.bat 与 gradle/wrapper/ 之后重跑本脚本。"
fi
echo "[2/6] Gradle wrapper：$GRADLEW"

# ---------------------------------------------------------------------------
# 3. 必需外部产物：Chromium APK
# ---------------------------------------------------------------------------
# 缺失即退出——不要试图让构建「带空 assets 通过」：那样装出来的 App
# 无法用内嵌 Chromium 渲染 Web UI，只能退化成系统 WebView（体验差且不保证可用）。
if [ ! -f "$CHROMIUM_APK" ]; then
	fail "缺少 assets 产物：$CHROMIUM_APK

获取方式（任选其一，详见 docs/BUILD.md 步骤①）：
  A. 自编 Chromium（与 Android 源码树一起构建 chrome_public_apk，产物通常在
     out/Release/apks/ChromePublic.apk；自编需 x86_64 构建机、约 100 GB 磁盘、2-4 小时）
  B. 使用合规的 FOSS 构建产物（自行核对许可证与再分发条款）
  C. 不内嵌 Chromium：把该文件留空并接受降级为系统 WebView
     （App 已实现 API 29+ ActivityView -> 系统 WebView 的回退路径）

放入：$CHROMIUM_APK"
fi
if [ ! -s "$CHROMIUM_APK" ]; then
	fail "$CHROMIUM_APK 是 0 字节文件，不是有效的 APK。"
fi
CHROMIUM_SIZE="$(du -h "$CHROMIUM_APK" | cut -f1)"
echo "[3/6] Chromium APK：$CHROMIUM_APK（$CHROMIUM_SIZE）"

# ---------------------------------------------------------------------------
# 4. 必需外部产物：aarch64 Linux glibc 的 node
# ---------------------------------------------------------------------------
# dsh 的 package.json 里 engines.node 为 "^24.22.3 || >=26.13.1"，
# 且 lib/bin.js 依赖 import.meta.main（Node 24.22 起可用）——版本低于此 node 启动即无输出。
if [ ! -f "$NODE_BIN" ]; then
	fail "缺少 assets 产物：$NODE_BIN

获取方式（详见 docs/BUILD.md 步骤②）：
  1. 取 Node.js 官方发行页的 linux-arm64（glibc）tarball，版本必须满足 ^24.22.3 或 >=26.13.1；
  2. 解包后把 bin/node 复制为 $NODE_BIN（只放 node 本体，不需要 npm）；
  3. 校验：file $NODE_BIN 应显示 ELF 64-bit LSB executable, ARM aarch64。
     注意不要放 musl（Alpine）版本，Android 上会因缺少 glibc 而无法执行。"
fi

# 架构判定：优先直接读 ELF 头（e_machine 在偏移 18，小端 2 字节），
# 不依赖 GNU file（部分精简系统上 file 不支持 -b，会误判）。
#   183 = 0xB7 = AArch64；62 = 0x3E = x86-64
ELF_MACHINE="unknown"
ELF_NOTE=""
if command -v od >/dev/null 2>&1; then
	MAGIC="$(od -An -tx1 -j 0 -N 4 "$NODE_BIN" 2>/dev/null | tr -d ' \n' || true)"
	if [ "$MAGIC" = "7f454c46" ]; then
		M0="$(od -An -tu1 -j 18 -N 1 "$NODE_BIN" 2>/dev/null | tr -d ' \n' || true)"
		M1="$(od -An -tu1 -j 19 -N 1 "$NODE_BIN" 2>/dev/null | tr -d ' \n' || true)"
		case "$M0:$M1" in
			183:0) ELF_MACHINE="aarch64" ;;
			62:0) ELF_MACHINE="x86_64" ;;
			*) ELF_MACHINE="unknown"; ELF_NOTE="e_machine=$M0:$M1" ;;
		esac
	else
		ELF_NOTE="不是 ELF 文件（魔数 $MAGIC）"
	fi
else
	ELF_NOTE="系统没有 od，无法读 ELF 头"
fi
if [ "$ELF_MACHINE" = "unknown" ] && [ -n "$ELF_NOTE" ]; then
	echo "         架构判定提示：$ELF_NOTE"
fi

case "$ELF_MACHINE" in
	aarch64) echo "[4/6] node 二进制：$NODE_BIN（ELF aarch64，符合要求）" ;;
	x86_64)
		fail "$NODE_BIN 是 x86_64 二进制（e_machine=62）。Android 设备是 aarch64，必须换成 aarch64 Linux glibc 版本。"
		;;
	*)
		echo "[4/6] 警告：无法确认 $NODE_BIN 是 aarch64 ELF（$ELF_NOTE）；请自行核对为 aarch64 Linux glibc 版本"
		;;
esac

# ---------------------------------------------------------------------------
# 5. 设备侧运行时资产（entry / vendor / server / node_modules）
# ---------------------------------------------------------------------------
# 这些是「打包进 assets、由 App 释放到 /data/local/tmp/dsh-ago」的内容。
# vendor 与 node_modules 的最终放置方式见 docs/BUILD.md 步骤⑤；
# 缺失时只告警不退出，因为 init-root.sh 能在设备上补出 vendor 软链接。
#
# 入口位置没有唯一答案，取决于 App 实际怎么拉起（见 docs/BUILD.md 步骤⑤的说明）：
#   app/RootNodeLauncher.kt 当前执行的是「cd $DIR && nohup ./node start.js」，
#   即需要 assets/runtime/start.js（由 server/start.js 改名而来）；
#   若把 App 改成 node server/start.js，则需要 assets/runtime/server/start.js。
# 两种都接受，只要有一个存在即告警通过。
echo "[5/6] 运行时资产检查"
if [ -f "$ASSETS_DIR/runtime/start.js" ]; then
	echo "         存在：assets/runtime/start.js（App 当前命令 ./node start.js 需要的入口）"
elif [ -f "$ASSETS_DIR/runtime/server/start.js" ]; then
	echo "         存在：assets/runtime/server/start.js（对应 App 改为 './node server/start.js' 的入口）"
else
	echo "         缺失：assets/runtime/start.js 与 assets/runtime/server/start.js（见 docs/BUILD.md 步骤⑤）"
fi
for REL in runtime/vendor runtime/static runtime/node_modules; do
	if [ -e "$ASSETS_DIR/$REL" ]; then
		echo "         存在：assets/$REL"
	else
		echo "         缺失：assets/$REL（见 docs/BUILD.md 步骤⑤；vendor 也可由 scripts/init-root.sh 在设备上链接出来）"
	fi
done

# ---------------------------------------------------------------------------
# 6. 构建
# ---------------------------------------------------------------------------
if [ "$CHECK_ONLY" = "1" ]; then
	echo "[6/6] --check-only：预检通过，未调用 gradlew。"
	exit 0
fi

TASK="assembleRelease"
[ "$MODE" = "debug" ] && TASK="assembleDebug"

echo "[6/6] 执行：cd $GRADLE_ROOT && ./gradlew $TASK"
echo "        提示：当前 app/build.gradle.kts 没有配置 signingConfig，release 产物是"
echo "        app-release-unsigned.apk，无法直接 adb install，需要按 docs/BUILD.md 步骤⑥自行签名"
echo "        （或先用 --debug 验证流程）。"
(
	cd "$GRADLE_ROOT"
	./gradlew "$TASK"
)

OUT_DIR="$APP_DIR/build/outputs/apk/$MODE"
if [ -d "$OUT_DIR" ]; then
	echo ""
	echo "== 构建完成，产物 =="
	ls -lh "$OUT_DIR"/*.apk 2>/dev/null || echo "（目录存在但没有 .apk，请检查 Gradle 输出）"
	echo ""
	echo "下一步：adb install -r <上面的 apk>，然后按 docs/BUILD.md 的验证清单逐项确认。"
else
	fail "Gradle 结束但没有找到产物目录：$OUT_DIR"
fi
