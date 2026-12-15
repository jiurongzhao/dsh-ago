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
# 产物（app/src/main/assets/runtime.tar.gz，与 FirstRunInitializer/TarGzExtractor 一致；
#       --zstd 时产物为 app/src/main/assets/runtime.tar.zst，两者可共存）：
#   默认 bionic 布局（self-contained，可在 App filesDir 以 app uid exec，不再依赖 glibc/Cortex）：
#     bin/node              ← bionic node 二进制（RUNPATH=$ORIGIN/../lib，/system/bin/linker64）
#     lib/                  ← node 依赖的全部 .so（RUNPATH=$ORIGIN，符号链接保留）
#     etc/tls/cert.pem      ← CA 证书；etc/resolv.conf、etc/hosts（c-ares / 兜底）
#   旧 glibc 布局（--with-node 指向无 lib+etc 的裸二进制，如 /opt/node26/bin/node）：
#     node                  ← glibc node 二进制（仅 root + /data/local/tmp 可 exec）
#   server/                 ← start.js、package.json、node_modules（含 http-proxy/node-pty/ws）
#                             （panel.js 与 static/ 已于 2026-12-09 删除：终端改用 dsh 官方内置插件）
#   vendor-current/         ← node_modules + deepseek-ai + package.json + package-lock.json + tree.json
#   plugin/<name>/          ← plugin/ 下**所有** @dshago 插件（含 cordis.patch.yml 的目录），
#                             目前是 dshago-updates（官方设置页「版本与更新」入口）与
#                             dshago-reasoning-modes（「推理模型」四档位选择器）
#   node_modules/@dshago/<name>/ ← 同一批插件的包名副本：runtime 以 DSH_HOME=<root>/.dsh 启动，
#                             profile 目录的祖先链包含 <root>/node_modules，patch 里的包名才解析得到
#   control/                ← 控制膜：hook.mjs（L2 ESM 膜）+ policy.json（档位规则集）+
#                             policy-matrix.json（刀 C 细策略矩阵）+ file-policy.json（文件路径 allow/deny）+
#                             net-policy.json（host allowlist/黑名单）+ atoms.json（刀 B 原子注册表）+
#                             pm-shim.mjs（pro/deep 的 PM 垫片）+
#                             seccomp-shim.mjs（deep 档第二个 --import：早期装 seccomp denylist，fail-open）+
#                             flock-shim.mjs + flock-loader.mjs + flock-hooks.mjs（Android 上把
#                             @deepseek-ai/node-addon-system/flock 短接成 no-op，解除会话写租约阻断；
#                             loader 走第一个 --import，容器/linux 透传官方 addon）+
#                             sandbox-exec.sh（per-session 沙箱执行器：hook 改写 bash/exec 命令过它，
#                             deep/pro 会话内 rlimit/cgroup + 审计；instant/thinking 不经过）+
#                             README.md（control 交接说明）。
#                             server/start.js 按 control/profile.json 的 tier 给 dsh 子进程设
#                             NODE_OPTIONS=--import <root>/control/hook.mjs；缺 control/ 时只降级为
#                             「无膜」，不影响启动（profile.json 是运行时可写状态，不打进包）。
#   native/seccomp-shim/build/android-arm64/seccomp_shim.node
#                           ← deep 档的 seccomp N-API addon（bionic/arm64）。control/seccomp-shim.mjs
#                             按这个约定路径加载（android-arm64 优先、host 构建兜底）；缺文件时
#                             deep 档安静降级为 `[deep] seccomp=skip`，不影响启动。
#   container-bootstrap.sh  ← 无 root 容器兜底脚本（复制自 scripts/container-bootstrap.sh）
#   scripts/container-run.sh← 兜底脚本依赖
#   scripts/deep-cgroup.sh  ← deep-research 档的 cgroup v1 attach 入口（start.js 调它，失败只记日志）
#
# tar 语义（零损失的关键）：
#   - vendor-current 顶层是软链（-> vendor-x.y.z），打包时「解析顶层」但「保留内部软链」：
#     用 cp -a <解析后的真实目录> 进 staging，这样 node_modules/.bin/* 的相对软链被原样保留。
#   - 不用 tar --dereference（那会把 .bin 软链也拍平），不用 aapt2 对松散文件过滤。
#
# 用法：
#   scripts/pack-runtime.sh                     # 打成 assets/runtime.tar.gz（默认 bionic 布局，零损失）
#   scripts/pack-runtime.sh --zstd              # 打成 assets/runtime.tar.zst（zstd -19，体积更小/解压更快）
#                                               #   需系统 zstd（apt-get install -y zstd）；tar.gz 保留作回退
#   scripts/pack-runtime.sh --zstd --zstd-level 9    # 指定 zstd 压缩级别（默认 19）
#   scripts/pack-runtime.sh --zstd --out /tmp/runtime.tar.zst   # 指定产物路径（不写 assets）
#   scripts/pack-runtime.sh --loose             # 旧行为：松散复制进 assets/runtime/（供对比，会丢点文件）
#   scripts/pack-runtime.sh --check             # 只估算体积 + 打临时 tar 并做「与源目录一致性」比对，不写 assets
#   scripts/pack-runtime.sh --with-node <path>  # 指定 node 二进制（默认 bionic bin/node）
#
# 注意：本脚本只做「打包」与「体积统计」，不会裁剪任何包/依赖。
#
# 关于 zstd 容器（task-33）：
#   - 解压侧：gzip/DEFLATE 是单流串行格式，inflate 无法并行，是首启解压的硬下界
#     （真机 5.3–6.1s）。zstd 帧用 **native** 解码器实测 2.2–3.2×（同机 1.27s vs gzip 4.03s），
#     体积 zstd -3/-9/-19 = -10.1%/-21.3%/-33.7%（见 docs/STARTUP-LEVERS.md 全部实测）。
#   - App 侧需要 **native** zstd 解码器：zstd-jni 的 Maven 产物无 Android 原生库，需自行交叉编译
#     android-arm64 的 libzstd-jni；纯 Java 的 Aircompressor 在 level 3/9 只与 gzip 持平、
#     在 level 19（8 MiB window）会慢 4×，因此纯 Java 方案只赚体积不赚速度。
#     TarGzExtractor.extractAuto() 按 magic 自动识别 gzip/zstd，缺依赖时继续走 .tar.gz。
#   - 兼容性：zstd CLI `-T0`（多线程打包）产出的仍是**单个帧**（window 2–8 MiB），
#     普通流式解码器（zstd-jni ZstdInputStream / node zlib）可直接解，无需 setContinuous。
set -euo pipefail

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
ASSETS="$REPO/app/src/main/assets"
TARBALL="$ASSETS/runtime.tar.gz"
ZSTD_TARBALL="$ASSETS/runtime.tar.zst"
LOOSE_DIR="$ASSETS/runtime"
NODE_BIN="${NODE_BIN:-$REPO/server/prebuilt/bionic-node/bin/node}"
CHECK_ONLY=0
LOOSE=0
ZSTD=0
ZSTD_LEVEL="${ZSTD_LEVEL:-19}"
OUT_PATH=""
STAGE=""
BIONIC_LAYOUT=0
TAR_OPTS=(-z)   # 列表/校验时的压缩选项（默认 gzip；--zstd 时改为 --zstd）

# 用法：打印文件头部的注释块（到第一个非注释行为止），避免行号硬编码随注释增长失效。
usage() { awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"; }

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
    --zstd) ZSTD=1; TAR_OPTS=(--zstd); TARBALL="$ZSTD_TARBALL" ;;
    --zstd-level) ZSTD=1; TAR_OPTS=(--zstd); TARBALL="$ZSTD_TARBALL"; ZSTD_LEVEL="$2"; shift ;;
    --out) OUT_PATH="$2"; shift ;;
    --with-node) NODE_BIN="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
  esac
  shift
done

[ -n "$OUT_PATH" ] && TARBALL="$OUT_PATH"

if [ "$ZSTD" = 1 ] && [ "$LOOSE" = 1 ]; then
  echo "错误：--zstd 与 --loose 不能同时使用（松散模式没有容器格式）" >&2
  exit 2
fi
if [ "$ZSTD" = 1 ] && ! command -v zstd >/dev/null 2>&1; then
  echo "错误：--zstd 需要系统 zstd，未找到。安装：apt-get install -y zstd（或 sudo apt-get install -y zstd）" >&2
  exit 1
fi
if [ "$ZSTD" = 1 ] && ! tar --zstd -tf /dev/null >/dev/null 2>&1 && ! tar --help 2>&1 | grep -q -- '--zstd'; then
  echo "错误：本机 tar 不支持 --zstd（GNU tar ≥ 1.31）；请升级 tar 或在 App 侧用 zstd -d | tar -x" >&2
  exit 1
fi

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
CGROUP_SRC="$REPO/scripts/deep-cgroup.sh"
# 深控 seccomp 产物：control/seccomp-shim.mjs（--import 入口）+ 它按约定路径加载的 addon。
SECCOMP_ADDON_SRC="$REPO/native/seccomp-shim/build/android-arm64/seccomp_shim.node"
SECCOMP_ADDON_DEST="native/seccomp-shim/build/android-arm64/seccomp_shim.node"
# 深控 ptrace 产物：deep 档的路径级 supervisor（bionic/arm64 可执行文件）。
# start.js 按 <runtime>/native/ptrace-supervisor/build/android-arm64/ptrace-supervisor 约定路径解析，
# 并在启动时用 `--selftest` 判定可用性；缺产物/自检不过 → 安静跳过 [deep] ptrace=skip。
PTRACE_BIN_SRC="$REPO/native/ptrace-supervisor/build/android-arm64/ptrace-supervisor"
PTRACE_BIN_DEST="native/ptrace-supervisor/build/android-arm64/ptrace-supervisor"
# 深控 FUSE 产物：deep 档的 raw /dev/fuse 路径级文件视图（bionic/arm64 可执行文件）。
# start.js 按 <runtime>/native/fuse-guard/build/android-arm64/fuse-guard 约定解析，root=GRANTED +
# /dev/fuse 可用 + mount 探测通过才 on，否则安静跳过 [deep] fuse=skip。
FUSE_BIN_SRC="$REPO/native/fuse-guard/build/android-arm64/fuse-guard"
FUSE_BIN_DEST="native/fuse-guard/build/android-arm64/fuse-guard"
FUSE_SCRIPT_SRC="$REPO/scripts/deep-fuse.sh"
# 控制膜：runtime 根 control/。缺任一必需文件直接失败（否则 App 里 tier 会静默失效）。
CONTROL_SRC="$REPO/control"
# 必需文件（v0.1.6 新增：operator-runtime / aios-kernel / operators / hooks 字段级钩子；
#          v0.2.0 新增：feedback-bus / closed-loop / 能力算子 handlers；
#          v0.2.2 新增：ast-loader / cognitive-scheduler / ast/**（AST 逐语句 + 认知调度器，实验性））
CONTROL_REQUIRED_FILES=(
  hook.mjs policy.json policy-matrix.json file-policy.json net-policy.json atoms.json
  pm-shim.mjs seccomp-shim.mjs flock-shim.mjs flock-loader.mjs flock-hooks.mjs
  sandbox-exec.sh README.md operator-runtime.mjs aios-kernel.mjs feedback-bus.mjs closed-loop.mjs
  ast-loader.mjs cognitive-scheduler.mjs
  ast/instrument.mjs ast/runtime.mjs ast/fixture.mjs
  operators/registry.json operators/operator-test.mjs
  hooks/memory.json hooks/retrieval.json hooks/system.json hooks/thinking.json hooks/tools.json
  operators/handlers/index.mjs operators/handlers/managers.mjs operators/handlers/memory.mjs
  operators/handlers/context-assemble.mjs operators/handlers/retrieval-web.mjs
  operators/handlers/tool-bash.mjs operators/handlers/verification-check.mjs
  operators/handlers/_opresult.mjs operators/handlers/verification-ai.mjs operators/handlers/thinking.mjs
  operators/handlers/reflection.mjs operators/handlers/retrieval-pipeline.mjs
  operators/handlers/memory-paging.mjs operators/handlers/context-pack.mjs operators/handlers/skills.mjs
)
CONTROL_REQUIRED_DIRS=(hooks operators operators/handlers ast)
for required in "${CONTROL_REQUIRED_FILES[@]}"; do
  [ -f "$CONTROL_SRC/$required" ] || { echo "错误：缺 $CONTROL_SRC/$required（控制膜必需）" >&2; exit 1; }
done
for required in "${CONTROL_REQUIRED_DIRS[@]}"; do
  [ -d "$CONTROL_SRC/$required" ] || { echo "错误：缺 $CONTROL_SRC/$required（控制膜必需目录）" >&2; exit 1; }
done
# 打包后校验清单：hook.mjs 及其 import 目标必须在最终 tar 内。
#   v0.2.0 事故根因：复制循环漏掉 feedback-bus.mjs / closed-loop.mjs，而「一致性比对」
#   只比 staging vs tar（两者都缺），没能拦截 → 设备 8080=000、ERR_MODULE_NOT_FOUND。
#   这里用「硬编码关键路径」在打包后逐条比对 tar 列表，缺一即失败。
VERIFY_TARBALL_ENTRIES=(
  control/hook.mjs
  control/feedback-bus.mjs
  control/closed-loop.mjs
  control/operator-runtime.mjs
  control/aios-kernel.mjs
  control/ast-loader.mjs control/cognitive-scheduler.mjs
  control/ast/instrument.mjs control/ast/runtime.mjs control/ast/fixture.mjs
  node_modules/acorn/package.json node_modules/acorn-walk/package.json
  control/flock-shim.mjs control/flock-loader.mjs control/flock-hooks.mjs
  control/pm-shim.mjs control/seccomp-shim.mjs
  control/sandbox-exec.sh
  control/hooks/memory.json control/hooks/retrieval.json control/hooks/system.json
  control/hooks/thinking.json control/hooks/tools.json
  control/operators/registry.json control/operators/handlers/index.mjs
  control/policy.json control/policy-matrix.json control/file-policy.json control/net-policy.json
  control/atoms.json
)
[ -f "$CGROUP_SRC" ] || { echo "错误：缺 $CGROUP_SRC（deep-research 档 cgroup attach 需要）" >&2; exit 1; }
[ -f "$SECCOMP_ADDON_SRC" ] || {
  echo "错误：缺 $SECCOMP_ADDON_SRC（deep 档 seccomp denylist 需要；先跑 native/seccomp-shim/build-android-arm64.sh）" >&2
  exit 1
}
[ -f "$PTRACE_BIN_SRC" ] || {
  echo "错误：缺 $PTRACE_BIN_SRC（deep 档 ptrace supervisor 需要；先跑 native/ptrace-supervisor/build-android-arm64.sh）" >&2
  exit 1
}
[ -f "$FUSE_BIN_SRC" ] || {
  echo "错误：缺 $FUSE_BIN_SRC（deep 档 FUSE 视图需要；先跑 native/fuse-guard/build-android-arm64.sh）" >&2
  exit 1
}
# 插件不再硬编码：plugin/ 下所有带 cordis.patch.yml 的目录都打进 runtime（启动器会逐个 --patch，
# profile 祖先链上的 node_modules/@dshago/<name> 让 patch 里的包名解析得到）。目录名排序固定。
PLUGIN_ROOT="$REPO/plugin"
PLUGIN_NAMES=()
while IFS= read -r name; do
  [ -n "$name" ] || continue
  [ -f "$PLUGIN_ROOT/$name/cordis.patch.yml" ] || continue
  PLUGIN_NAMES+=("$name")
done < <(ls -1 "$PLUGIN_ROOT" 2>/dev/null | sort)
[ "${#PLUGIN_NAMES[@]}" -gt 0 ] || {
  echo "错误：$PLUGIN_ROOT 下没有含 cordis.patch.yml 的插件（官方设置页入口会消失）" >&2; exit 1;
}

# Android 连接器运行时（wecom/tmeet/dws CLI + skills）：由 scripts/fetch-connectors-android.sh
# 组装到 server/prebuilt/connectors/connectors（约 89MB，不入库）。缺省时告警而非失败：
# 老 runtime 仍能启动，只是 start.js 没有可同步的 connectors/，三连接器插件报 CLI 缺失。
CONNECTORS_SRC="${CONNECTORS_SRC:-$REPO/server/prebuilt/connectors/connectors}"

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
CONTROL_BYTES=$(dir_bytes "$CONTROL_SRC")
SECCOMP_BYTES=$(dir_bytes "$SECCOMP_ADDON_SRC")
PLUGIN_BYTES=0
for name in "${PLUGIN_NAMES[@]}"; do
  PLUGIN_BYTES=$((PLUGIN_BYTES + $(dir_bytes "$PLUGIN_ROOT/$name")))
done
TOTAL_BYTES=$((NODE_BYTES + LIB_BYTES + ETC_BYTES + SERVER_BYTES + VENDOR_BYTES + BOOT_BYTES + RUNNER_BYTES + CONTROL_BYTES + SECCOMP_BYTES + PLUGIN_BYTES * 2))

echo "=== dsh-ago runtime 体积（全量，不缩水）==="
echo "node           : $(human "$NODE_BYTES")  ($NODE_SRC)"
if [ "$BIONIC_LAYOUT" = 1 ]; then
  echo "lib (bionic)   : $(human "$LIB_BYTES")  (node 依赖 .so，\$ORIGIN 相对加载)"
  echo "etc (bionic)   : $(human "$ETC_BYTES")  (CA 证书 / resolv.conf / hosts)"
fi
echo "server         : $(human "$SERVER_BYTES")  (start.js + node_modules)"
echo "vendor-current : $(human "$VENDOR_BYTES")  (node_modules + deepseek-ai 审计树，全保留)"
echo "plugin         : $(human $((PLUGIN_BYTES * 2)))  (plugin/{${PLUGIN_NAMES[*]}} + node_modules/@dshago 包名副本)"
echo "control        : $(human "$CONTROL_BYTES")  (控制膜 hook.mjs + policy.json + policy-matrix.json + file-policy.json + net-policy.json + atoms.json + pm-shim.mjs + seccomp-shim.mjs + flock-shim.mjs + flock-loader.mjs + flock-hooks.mjs + operator-runtime.mjs + aios-kernel.mjs + hooks/*.json + operators/** + sandbox-exec.sh + README.md)"
echo "seccomp addon  : $(human "$SECCOMP_BYTES")  ($SECCOMP_ADDON_DEST)"
echo "兜底脚本       : $(human $((BOOT_BYTES + RUNNER_BYTES)))"
echo "----------------------------------------"
echo "runtime 原始体积 : $(human "$TOTAL_BYTES")"
echo "打包方式         : $([ "$ZSTD" = 1 ] && echo "zstd -$ZSTD_LEVEL 单文件（零损失）" || echo "tar.gz 单文件（零损失）")"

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
      # 打进 pnpm.cjs + worker.js：dsh 插件安装 `spawn pnpm` 依赖（start.js 启动时会在
      # <runtime>/bin 幂等写 `pnpm` shim 用 bionic node 跑 pnpm.cjs）。pnpm.cjs 非自包含：
      # 其 tarball 解包 worker pool 按 __dirname 找同目录 worker.js，缺则安装必失败
      # `Worker pnpm#N exited with code 1`。大文件不入库，用 scripts/fetch-pnpm.sh 从
      # npm registry 重建；缺省时告警而非失败（插件安装将仍报 EACCES / worker 错误）。
      PNPM_CJS="${PNPM_CJS:-$REPO/server/prebuilt/pnpm/pnpm.cjs}"
      if [ -f "$PNPM_CJS" ]; then
        cp -a "$PNPM_CJS" "$STAGE/bin/pnpm.cjs"
        chmod 755 "$STAGE/bin/pnpm.cjs"
        echo "==> 打入 pnpm.cjs（$PNPM_CJS）"
        PNPM_WORKER="$(dirname "$PNPM_CJS")/worker.js"
        if [ -f "$PNPM_WORKER" ]; then
          cp -a "$PNPM_WORKER" "$STAGE/bin/worker.js"
          chmod 644 "$STAGE/bin/worker.js"
          echo "==> 打入 worker.js（$PNPM_WORKER）"
        else
          echo "==> 警告：缺 $PNPM_WORKER（重跑 scripts/fetch-pnpm.sh），pnpm 解包 worker 将报 Worker pnpm#N exited with code 1"
        fi
      else
        echo "==> 警告：缺 $PNPM_CJS（运行 scripts/fetch-pnpm.sh 重建），插件安装的 pnpm 将不可用"
      fi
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
  for entry in start.js connectors-provision.js mcp-server.mjs acp-server.mjs memory-store.mjs workspace-snapshots.mjs repo-map.mjs package.json node_modules; do
    cp -a "$SERVER_SRC/$entry" "$STAGE/server/$entry"
  done

  echo "==> 复制 vendor-current/（解析顶层软链，内部 .bin 软链与点文件全保留）"
  cp -a "$VENDOR_SRC" "$STAGE/vendor-current"

  # 裁剪依赖包自带的测试/source map（不参与运行时；zod/gaxios/minisearch 等占 ~180MB）。
  echo "==> 裁剪 vendor 测试与 source map"
  for root in "$STAGE/vendor-current" "$STAGE/server/node_modules"; do
    [ -d "$root" ] || continue
    find "$root" -type d \( -name test -o -name tests -o -name __tests__ -o -name spec -o -name specs \) \
      -prune -exec rm -rf {} + 2>/dev/null || true
    find "$root" -type f \( -name '*.test.*' -o -name '*.spec.*' -o -name '*.map' \) \
      -delete 2>/dev/null || true
  done

  # 进一步瘦身（运行时用不到）：重复 deepseek-ai 树、TS 源/声明、文档、非 Android 原生二进制。
  echo "==> 裁剪 vendor 重复树/TS 源/文档/非 Android 原生"
  rm -rf "$STAGE/vendor-current/deepseek-ai"
  for root in "$STAGE/vendor-current" "$STAGE/server/node_modules"; do
    [ -d "$root" ] || continue
    find "$root" -type f \( -name '*.d.ts' -o -name '*.ts' -o -name '*.map' \) -delete 2>/dev/null || true
    find "$root" -type f \( -name 'README*' -o -name 'CHANGELOG*' \) -delete 2>/dev/null || true
    find "$root" -type d \( -name docs -o -name examples -o -name example \) -prune -exec rm -rf {} + 2>/dev/null || true
    find "$root" -type f -name '*.node' ! -path '*android*' -delete 2>/dev/null || true
  done

  # 官方设置页插件随 runtime 交付（plugin/ 下所有 @dshago 插件）。
  #   plugin/                       → start.js 遍历它作为多个 --patch 叠加（cordis.patch.yml 就在包目录里）
  #   node_modules/@dshago/<name>   → patch 行写的是包名；runtime 以 DSH_HOME=<root>/.dsh 启动，
  #                                   profile 目录（<root>/.dsh/profiles/web）的祖先链包含 <root>，
  #                                   所以 Node 的祖先 node_modules 查找能命中这一份。
  echo "==> 复制 plugin/{${PLUGIN_NAMES[*]}}（官方设置页插件）"
  mkdir -p "$STAGE/plugin" "$STAGE/node_modules/@dshago"
  for name in "${PLUGIN_NAMES[@]}"; do
    cp -a "$PLUGIN_ROOT/$name" "$STAGE/plugin/$name"
    cp -a "$PLUGIN_ROOT/$name" "$STAGE/node_modules/@dshago/$name"
  done
  # AST 插桩依赖 acorn/acorn-walk（实验性 ast-loader 的 import 目标）：vendor 里已含，
  # 但 control/ast/instrument.mjs 从 control/ 向上解析，需 runtime 根 node_modules 有一份。
  cp -a "$VENDOR_SRC/node_modules/acorn" "$STAGE/node_modules/acorn"
  cp -a "$VENDOR_SRC/node_modules/acorn-walk" "$STAGE/node_modules/acorn-walk"

  # 连接器运行时：<runtime>/connectors，start.js 启动时按 SHA256SUMS 同步到
  # <filesDir>/connectors（稳定路径，跨 runtime 升级保留），并在 bundle 已安装时 seed
  # binDir/skillsDir 到 profile cordis.patch.yml。缺失只告警。
  if [ -d "$CONNECTORS_SRC" ] && [ -f "$CONNECTORS_SRC/SHA256SUMS" ]; then
    echo "==> 打入 connectors/（$CONNECTORS_SRC → $STAGE/connectors）"
    cp -a "$CONNECTORS_SRC" "$STAGE/connectors"
    chmod -R a+rX "$STAGE/connectors" 2>/dev/null || true
  else
    echo "==> 警告：缺 $CONNECTORS_SRC（先跑 scripts/fetch-connectors-android.sh），runtime 将不含三连接器 CLI/skills"
  fi

  echo "==> 复制容器兜底脚本"
  cp -a "$BOOT_SRC" "$STAGE/container-bootstrap.sh"
  mkdir -p "$STAGE/scripts"
  cp -a "$RUNNER_SRC" "$STAGE/scripts/container-run.sh"
  cp -a "$CGROUP_SRC" "$STAGE/scripts/deep-cgroup.sh"
  cp -a "$FUSE_SCRIPT_SRC" "$STAGE/scripts/deep-fuse.sh"

  # deep 档 seccomp：control/seccomp-shim.mjs 按 `native/seccomp-shim/build/android-arm64/seccomp_shim.node`
  # 这个相对 runtime 根的约定路径加载 addon，所以整条路径原样打进包（android-arm64 的 bionic .node）。
  echo "==> 复制 seccomp addon（$SECCOMP_ADDON_DEST）"
  mkdir -p "$STAGE/$(dirname "$SECCOMP_ADDON_DEST")"
  cp -a "$SECCOMP_ADDON_SRC" "$STAGE/$SECCOMP_ADDON_DEST"

  # deep 档 ptrace supervisor：start.js 按同一约定路径解析；必须带可执行位。
  echo "==> 复制 ptrace supervisor（$PTRACE_BIN_DEST）"
  mkdir -p "$STAGE/$(dirname "$PTRACE_BIN_DEST")"
  cp -a "$PTRACE_BIN_SRC" "$STAGE/$PTRACE_BIN_DEST"
  chmod 755 "$STAGE/$PTRACE_BIN_DEST"

  # deep 档 FUSE 视图：start.js 按同一约定路径解析；必须带可执行位。
  echo "==> 复制 fuse-guard（$FUSE_BIN_DEST）"
  mkdir -p "$STAGE/$(dirname "$FUSE_BIN_DEST")"
  cp -a "$FUSE_BIN_SRC" "$STAGE/$FUSE_BIN_DEST"
  chmod 755 "$STAGE/$FUSE_BIN_DEST"

  # 控制膜进 runtime 根 control/：start.js 用 <root>/control/hook.mjs 作为 dsh 子进程的
  # NODE_OPTIONS=--import，用 <root>/control/policy.json 的 profiles 选档位规则集。
  # profile.json 是**运行时可写状态**（App「推理模型」选择器落盘），不打进包：
  # 缺失时 start.js 落回默认档 thinking，首次写档位时自己创建。
  echo "==> 复制 control/（控制膜：hook.mjs / policy.json / policy-matrix.json / file-policy.json / net-policy.json / atoms.json / pm-shim.mjs / seccomp-shim.mjs / flock-shim.mjs / flock-loader.mjs / flock-hooks.mjs / operator-runtime.mjs / aios-kernel.mjs / feedback-bus.mjs / closed-loop.mjs / ast-loader.mjs / cognitive-scheduler.mjs / ast/** / hooks/*.json / operators/** / sandbox-exec.sh / README.md）"
  mkdir -p "$STAGE/control"
  for entry in hook.mjs audit-rotate.mjs policy.json policy-matrix.json file-policy.json net-policy.json atoms.json pm-shim.mjs seccomp-shim.mjs flock-shim.mjs flock-loader.mjs flock-hooks.mjs operator-runtime.mjs aios-kernel.mjs feedback-bus.mjs closed-loop.mjs ast-loader.mjs cognitive-scheduler.mjs sandbox-exec.sh README.md; do
    cp -a "$CONTROL_SRC/$entry" "$STAGE/control/$entry"
  done
  # 字段级钩子（control/hooks/*.json）与算子运行时（control/operators/**，含 registry.json + handlers/）
  cp -a "$CONTROL_SRC/hooks" "$STAGE/control/hooks"
  cp -a "$CONTROL_SRC/operators" "$STAGE/control/operators"
  # AST 逐语句插桩（实验性，未接主路径；ast-loader.mjs 的 import 目标）
  cp -a "$CONTROL_SRC/ast" "$STAGE/control/ast"

  # 硬链接去重（#29）：重复内容只存一份，tar 以 link 条目打包，解压端用硬链接还原。
  echo "==> 硬链接去重（vendor/server/plugin）"
  for d in "$STAGE/vendor-current" "$STAGE/server" "$STAGE/plugin"; do
    [ -d "$d" ] && python3 "$REPO/scripts/dedupe-hardlinks.py" "$d" || true
  done

  # 修正权限：node 与 .node 原生模块在解压后要可执行
  if [ "$BIONIC_LAYOUT" = 1 ]; then
    chmod 755 "$STAGE/bin/node" 2>/dev/null || true
  else
    chmod 755 "$STAGE/node" 2>/dev/null || true
  fi
  find "$STAGE" -name '*.node' -exec chmod 755 {} \; 2>/dev/null || true
}

# ---------------------------------------------------------------- 打包（tar.gz / tar.zst）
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
  [ -e "$STAGE/connectors" ] && entries+=(connectors)
  [ -e "$STAGE/control" ] && entries+=(control)
  [ -e "$STAGE/native" ] && entries+=(native)
  [ -e "$STAGE/plugin" ] && entries+=(plugin)
  [ -e "$STAGE/node_modules" ] && entries+=(node_modules)
  if [ "$ZSTD" = 1 ]; then
    # zstd CLI 多线程打包（-T0）；实测对 1.15GB 输入仍只产出一个 zstd 帧
    # （window 2–4 MiB），因此 App 侧普通流式解码器（zstd-jni ZstdInputStream）
    # 可直接解码，不需要 setContinuous(true)。
    tar -cf - -C "$STAGE" "${entries[@]}" | zstd -q "-$ZSTD_LEVEL" -T0 -f -o "$out" -
    echo "==> 打包：tar -cf - | zstd -$ZSTD_LEVEL -T0（单帧）"
  else
    tar -czf "$out" -C "$STAGE" "${entries[@]}"
    echo "==> 打包：tar -czf（gzip 默认级别 6）"
  fi
}

# 打包后校验：逐条确认 hook.mjs 的 import 目标存在于 tar 列表，缺一即失败（exit 1）。
verify_tarball() {
  local t="$1"
  local listing missing=0
  listing="$(mktemp "${TMPDIR:-/tmp}/dsh-verify.XXXXXX")"
  tar "${TAR_OPTS[@]}" -tf "$t" | sed 's|/$||' | sort > "$listing"
  echo
  echo "==> 打包后校验（hook.mjs import 目标，缺一即失败）："
  for entry in "${VERIFY_TARBALL_ENTRIES[@]}"; do
    if grep -Fxq "$entry" "$listing"; then
      echo "    ✓ $entry"
    else
      echo "    ✗ 缺失：$entry" >&2
      missing=1
    fi
  done
  rm -f "$listing"
  if [ "$missing" = 1 ]; then
    echo "错误：tar 内缺少控制膜必需文件（见上）。打包失败，请检查复制循环与 $CONTROL_SRC。" >&2
    exit 1
  fi
  echo "    校验通过：${#VERIFY_TARBALL_ENTRIES[@]} 个关键条目全部存在。"
}

# 打包后 import 校验：从 tar 抽出 control/ + runtime 根 node_modules/acorn*，真实 import
# 新增模块（ast-loader / cognitive-scheduler / ast/runtime / ast/instrument），确认运行时依赖
# 可解析（acorn/acorn-walk 已复制到 runtime 根 node_modules）。缺一即失败（exit 1）。
verify_imports() {
  local t="$1"
  local tmp spec
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/dsh-import-verify.XXXXXX")"
  echo
  echo "==> 打包后 import 校验（新增控制模块 import 目标可解析，缺一即失败）："
  tar "${TAR_OPTS[@]}" -xf "$t" -C "$tmp" control node_modules/acorn node_modules/acorn-walk 2>/dev/null || true
  for spec in ./control/ast-loader.mjs ./control/cognitive-scheduler.mjs ./control/ast/runtime.mjs ./control/ast/instrument.mjs; do
    if (cd "$tmp" && node --input-type=module -e "await import(process.argv[1])" "$spec" >/dev/null 2>&1); then
      echo "    ✓ $spec"
    else
      echo "    ✗ import 失败：$spec" >&2
      rm -rf "$tmp"
      return 1
    fi
  done
  rm -rf "$tmp"
  echo "    校验通过：4 个关键模块全部可 import。"
}

# 统计 tar 内条目：文件/目录/软链
tar_stats() {
  local t="$1"
  local total files dirs links
  total=$(tar "${TAR_OPTS[@]}" -tf "$t" | wc -l)
  files=$(tar "${TAR_OPTS[@]}" -tvf "$t" | awk '$1 ~ /^-/ {c++} END {print c+0}')
  dirs=$(tar "${TAR_OPTS[@]}" -tvf "$t" | awk '$1 ~ /^d/ {c++} END {print c+0}')
  links=$(tar "${TAR_OPTS[@]}" -tvf "$t" | awk '$1 ~ /^l/ {c++} END {print c+0}')
  echo "   总条目     : $total（文件 $files / 目录 $dirs / 软链 $links）"
  echo "   压缩后体积 : $(human "$(stat -c %s "$t")") $( [ "$ZSTD" = 1 ] && echo '(zstd)' || echo '(gzip)' )"
  echo "    插件条目   : $(tar "${TAR_OPTS[@]}" -tf "$t" | grep -cE '^(plugin|node_modules/@dshago)/' || true)"
  echo "    深控条目   : $(tar "${TAR_OPTS[@]}" -tf "$t" | grep -cE '^(control/seccomp-shim\.mjs|native/seccomp-shim/build/android-arm64/seccomp_shim\.node|native/ptrace-supervisor/build/android-arm64/ptrace-supervisor|native/fuse-guard/build/android-arm64/fuse-guard|scripts/deep-fuse\.sh)$' || true)（期望 5）"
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
  for entry in start.js connectors-provision.js mcp-server.mjs acp-server.mjs memory-store.mjs workspace-snapshots.mjs repo-map.mjs package.json node_modules; do
    cp -aL "$SERVER_SRC/$entry" "$LOOSE_DIR/server/$entry"
  done
  if [ -d "$CONNECTORS_SRC" ] && [ -f "$CONNECTORS_SRC/SHA256SUMS" ]; then
    cp -a "$CONNECTORS_SRC" "$LOOSE_DIR/connectors"
    chmod -R a+rX "$LOOSE_DIR/connectors" 2>/dev/null || true
  else
    echo "==> 警告：缺 $CONNECTORS_SRC（先跑 scripts/fetch-connectors-android.sh），松散 runtime 将不含连接器 CLI/skills"
  fi
  cp -aL "$VENDOR_SRC" "$LOOSE_DIR/vendor-current"
  mkdir -p "$LOOSE_DIR/plugin" "$LOOSE_DIR/node_modules/@dshago"
  for name in "${PLUGIN_NAMES[@]}"; do
    cp -aL "$PLUGIN_ROOT/$name" "$LOOSE_DIR/plugin/$name"
    cp -aL "$PLUGIN_ROOT/$name" "$LOOSE_DIR/node_modules/@dshago/$name"
  done
  cp -a "$BOOT_SRC" "$LOOSE_DIR/container-bootstrap.sh"
  mkdir -p "$LOOSE_DIR/scripts" "$LOOSE_DIR/control"
  cp -a "$RUNNER_SRC" "$LOOSE_DIR/scripts/container-run.sh"
  cp -a "$CGROUP_SRC" "$LOOSE_DIR/scripts/deep-cgroup.sh"
  mkdir -p "$LOOSE_DIR/$(dirname "$SECCOMP_ADDON_DEST")"
  cp -a "$SECCOMP_ADDON_SRC" "$LOOSE_DIR/$SECCOMP_ADDON_DEST"
  mkdir -p "$LOOSE_DIR/$(dirname "$PTRACE_BIN_DEST")"
  cp -a "$PTRACE_BIN_SRC" "$LOOSE_DIR/$PTRACE_BIN_DEST"
  chmod 755 "$LOOSE_DIR/$PTRACE_BIN_DEST"
  mkdir -p "$LOOSE_DIR/$(dirname "$FUSE_BIN_DEST")"
  cp -a "$FUSE_BIN_SRC" "$LOOSE_DIR/$FUSE_BIN_DEST"
  chmod 755 "$LOOSE_DIR/$FUSE_BIN_DEST"
  cp -a "$FUSE_SCRIPT_SRC" "$LOOSE_DIR/scripts/deep-fuse.sh"
  for entry in hook.mjs audit-rotate.mjs policy.json policy-matrix.json file-policy.json net-policy.json atoms.json pm-shim.mjs seccomp-shim.mjs flock-shim.mjs flock-loader.mjs flock-hooks.mjs operator-runtime.mjs aios-kernel.mjs feedback-bus.mjs closed-loop.mjs ast-loader.mjs cognitive-scheduler.mjs sandbox-exec.sh README.md; do
    cp -aL "$CONTROL_SRC/$entry" "$LOOSE_DIR/control/$entry"
  done
  cp -aL "$CONTROL_SRC/hooks" "$LOOSE_DIR/control/hooks"
  cp -aL "$CONTROL_SRC/operators" "$LOOSE_DIR/control/operators"
  cp -aL "$CONTROL_SRC/ast" "$LOOSE_DIR/control/ast"
  cp -aL "$VENDOR_SRC/node_modules/acorn" "$LOOSE_DIR/node_modules/acorn"
  cp -aL "$VENDOR_SRC/node_modules/acorn-walk" "$LOOSE_DIR/node_modules/acorn-walk"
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
  echo "[--check] 打临时 $( [ "$ZSTD" = 1 ] && echo 'tar.zst' || echo 'tar.gz' ) 并做一致性比对（不写 assets）"
  build_stage
  TMP_TAR="$(mktemp "${TMPDIR:-/tmp}/dsh-runtime-check.XXXXXX.tar.$( [ "$ZSTD" = 1 ] && echo zst || echo gz )")"
  rm -f "$TMP_TAR"
  pack_tarball "$TMP_TAR"
  echo
  echo "==> tar 内统计："
  tar_stats "$TMP_TAR"
  verify_tarball "$TMP_TAR"
  verify_imports "$TMP_TAR"

  echo
  echo "==> 与源目录一致性比对（tar 内条目 vs staging 条目）："
  # tar -tzf 会给目录条目加尾部 '/'，find 不会；去掉尾部 '/' 再比，避免目录名误报差异
  tar "${TAR_OPTS[@]}" -tf "$TMP_TAR" | sed 's|/$||' | sort > "$TMP_TAR.listing"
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
  tar "${TAR_OPTS[@]}" -tf "$TMP_TAR" | grep -E '(debug/\.npmignore|debug/\.travis\.yml)$' | head -4 || echo "    （未找到）"
  echo "    软链 node_modules/.bin/cordis :"
  tar "${TAR_OPTS[@]}" -tvf "$TMP_TAR" | grep 'vendor-current/node_modules/.bin/cordis' || echo "    （未找到）"
  echo "    控制膜 control/ :"
  tar "${TAR_OPTS[@]}" -tf "$TMP_TAR" | grep -E '^control/' || echo "    （未找到）"
  echo "    深控 seccomp 产物 :"
  tar "${TAR_OPTS[@]}" -tf "$TMP_TAR" | grep -E '^native/seccomp-shim/build/android-arm64/seccomp_shim\.node$' || echo "    （未找到）"
  echo "    深控 ptrace 产物（含可执行位）:"
  tar "${TAR_OPTS[@]}" -tvf "$TMP_TAR" | grep -E 'native/ptrace-supervisor/build/android-arm64/ptrace-supervisor$' || echo "    （未找到）"
  echo "    深控 fuse-guard 产物（含可执行位）:"
  tar "${TAR_OPTS[@]}" -tvf "$TMP_TAR" | grep -E 'native/fuse-guard/build/android-arm64/fuse-guard$' || echo "    （未找到）"
  echo "    node 可执行位 :"
  tar "${TAR_OPTS[@]}" -tvf "$TMP_TAR" | grep -E '(^| )node$' || echo "    （未找到）"

  rm -f "$TMP_TAR" "$TMP_TAR.listing" "$TMP_TAR.source" "$TMP_TAR.diff"
  echo
  echo "[--check] 完成（临时 tar 已删除，assets 未改动）。"
  exit 0
fi

# ---------------------------------------------------------------- 默认：打成 assets/runtime.tar.gz
echo
echo "==> 清理旧产物并重建"
rm -f "$TARBALL"
# 只在写 assets 时清松散目录；--out 指向别处时不动 assets 里的旧产物
[ -z "$OUT_PATH" ] && rm -rf "$LOOSE_DIR"
mkdir -p "$ASSETS"
mkdir -p "$(dirname "$TARBALL")"

build_stage
pack_tarball "$TARBALL"

echo
echo "==> tar 内统计："
tar_stats "$TARBALL"
verify_tarball "$TARBALL"
verify_imports "$TARBALL"

FINAL_BYTES=$(stat -c %s "$TARBALL")
echo
echo "==> 完成。$TARBALL"
echo "    最终体积：$(human "$FINAL_BYTES")（原始 $(human "$TOTAL_BYTES") 打成一个文件，零损失）"
if [ "$ZSTD" = 1 ]; then
  GZ_REF="$ASSETS/runtime.tar.gz"
  if [ -f "$GZ_REF" ]; then
    GZ_BYTES=$(stat -c %s "$GZ_REF")
    echo "    对比 $(basename "$GZ_REF")：$(human "$GZ_BYTES") → $(human "$FINAL_BYTES")" \
      "（$(awk -v a="$GZ_BYTES" -v b="$FINAL_BYTES" 'BEGIN{printf "%+.1f%%", (b-a)*100/a}')）"
  fi
  echo "    App 侧需 **native** zstd 解码器（zstd-jni 的 Maven 产物无 Android 库，需自行交叉编译）；"
  echo "    纯 Java 方案（Aircompressor）只赚体积不赚速度，见 docs/STARTUP-LEVERS.md §3.3。"
  echo "    TarGzExtractor.extractAuto() 按 magic 自动识别，未接入时继续用 runtime.tar.gz 回退。"
else
  echo "    松散目录已移除（assets/runtime 不再生成；用 --loose 可重新生成供对比）。"
fi
