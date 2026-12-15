#!/usr/bin/env bash
# fetch-connectors-android.sh — 可复现地组装云手机 Android/bionic 连接器运行时目录。
#
# 产出（默认 $REPO/server/prebuilt/connectors/connectors，可用 OUT_DIR 覆盖）：
#   connectors/
#   ├── bin-wecom/wecom-cli          static arm64（npm @wecom/cli-linux-arm64@1.3.4）
#   ├── bin-tmeet/tmeet              static arm64（npm @tencentcloud/tmeet@1.1.4 的 dist/tmeet-Linux-ARM64）
#   ├── bin-dws/{dws,dws-real,lib/}  dws 1.0.71 glibc 二进制 + bionic wrapper + glibc 依赖库
#   ├── skills/wecom/                WecomTeam/wecom-cli@078e7e10 的 skills/ 内容（wecomcli-*）
#   ├── skills/dingtalk/multi/       dws-skills.zip 的 multi/ 目录
#   ├── skills/tmeet-src/tmeet-skill TencentCloud/tencentmeeting-cli@fae35f62 的 skills/tmeet-skill/
#   └── SHA256SUMS                   组装产物的 sha256 清单
#
# 幂等：下载缓存命中且 sha256 匹配时跳过下载；重跑重建 OUT_DIR。产物约 89MB（大文件不入库）。
# 环境变量：WORK_DIR（下载缓存，默认 OUT_DIR/../.fetch-cache）、NPM_REGISTRY、
#   GITHUB_PREFIX（codeload 镜像前缀，默认空=直连，失败自动试 https://ghfast.top/）、
#   GLIBC_LIB_DIR（glibc 库来源目录；默认依次试设备 cortex proot 路径，缺则失败并提示）。
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$REPO/server/prebuilt/connectors/connectors}"
WORK_DIR="${WORK_DIR:-$(dirname "$OUT_DIR")/.fetch-cache}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
GITHUB_PREFIX="${GITHUB_PREFIX:-}"
DWS_BASE="${DWS_BASE:-https://gitee.com/dingtalk-real-ai/dingtalk-workspace-cli/releases/download}"

WECOM_TGZ_SHA=833ab8efe327d7194a0107696104c63e56af9221db624dc181bf4f6bf8d91eba
TMEET_TGZ_SHA=0a8df3f3f3bae65ba028fb1841884be9808c46d5f4a754a43d09f1d99a2fd59a
DWS_TGZ_SHA=615b8d5eea72961b008b4b5cbc7c734c6ef88e5d4615e0320deba067cd48d851   # dsh-dingtalk release.ts 官方值
DWS_SKILLS_SHA=34957be184831f82ef6419e7ca95c1279155b358ee013e6b42c19c38263228c4 # 同上
WECOM_SKILLS_SHA=db5a6e2f88cc297e0e98a0770cf1a1c5b5013d04f18fa9b1b26a97e8764e3a52
TMEET_SKILLS_SHA=43f8fff6c8ea15024ce39dc2e9623eaa61386ccb43b1a6b5b037a72d095886af

mkdir -p "$WORK_DIR"
sha() { sha256sum "$1" | awk '{print $1}'; }

# fetch <out-file> <expected-sha> <url> [备用url...]
fetch() {
  local out="$1" want="$2"; shift 2
  if [ -f "$out" ] && [ "$(sha "$out")" = "$want" ]; then echo "==> 缓存命中 $(basename "$out")"; return 0; fi
  local url
  for url in "$@"; do
    echo "==> 下载 $url"
    if curl -fSL --retry 2 --connect-timeout 20 "$url" > "$out.tmp" && [ "$(sha "$out.tmp")" = "$want" ]; then
      mv "$out.tmp" "$out"; return 0
    fi
    rm -f "$out.tmp"; echo "    失败或校验不符，试下一来源"
  done
  echo "ERROR: 无法获取 $(basename "$out")（期望 sha256=$want）" >&2; exit 1
}

codeload() { # codeload <owner/repo> <commit> — 拼 codeload URL（带可选镜像前缀回退）
  echo "${GITHUB_PREFIX}https://codeload.github.com/$1/tar.gz/$2"
}

WECOM_TGZ="$WORK_DIR/wecom-cli-linux-arm64-1.3.4.tgz"
TMEET_TGZ="$WORK_DIR/tencentcloud-tmeet-1.1.4.tgz"
DWS_TGZ="$WORK_DIR/dws-linux-arm64.tar.gz"
DWS_SKILLS_ZIP="$WORK_DIR/dws-skills.zip"
WECOM_SKILLS_TGZ="$WORK_DIR/wecom-skills.tar.gz"
TMEET_SKILLS_TGZ="$WORK_DIR/tmeet-skills.tar.gz"

fetch "$WECOM_TGZ" "$WECOM_TGZ_SHA" "$NPM_REGISTRY/@wecom/cli-linux-arm64/-/cli-linux-arm64-1.3.4.tgz"
fetch "$TMEET_TGZ" "$TMEET_TGZ_SHA" "$NPM_REGISTRY/@tencentcloud/tmeet/-/tmeet-1.1.4.tgz"
fetch "$DWS_TGZ" "$DWS_TGZ_SHA" \
  "$DWS_BASE/v1.0.71/dws-linux-arm64.tar.gz" \
  "https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download/v1.0.71/dws-linux-arm64.tar.gz"
fetch "$DWS_SKILLS_ZIP" "$DWS_SKILLS_SHA" \
  "$DWS_BASE/v1.0.71/dws-skills.zip" \
  "https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download/v1.0.71/dws-skills.zip"
fetch "$WECOM_SKILLS_TGZ" "$WECOM_SKILLS_SHA" \
  "$(codeload WecomTeam/wecom-cli 078e7e10c2c815734892d60b915f155d39e6687b)" \
  "https://ghfast.top/https://codeload.github.com/WecomTeam/wecom-cli/tar.gz/078e7e10c2c815734892d60b915f155d39e6687b"
fetch "$TMEET_SKILLS_TGZ" "$TMEET_SKILLS_SHA" \
  "$(codeload TencentCloud/tencentmeeting-cli fae35f62615d2b9edf2fa3683957bbaab872e00b)" \
  "https://ghfast.top/https://codeload.github.com/TencentCloud/tencentmeeting-cli/tar.gz/fae35f62615d2b9edf2fa3683957bbaab872e00b"

# glibc 依赖库（dws wrapper 用）：cp -L 解符号链接。默认依次找设备上已验证可用的两份：
#   1) cortex proot 的 Debian arm64 glibc（lib/aarch64-linux-gnu，ld 在上一级 lib/）
#   2) 已部署的 files/connectors/bin-dws/lib（ld 与运行库同目录；root 可读）
# 其他机器用 GLIBC_LIB_DIR / GLIBC_LD 指向 Debian/Ubuntu arm64 的 glibc 目录。
if [ -n "${GLIBC_LIB_DIR:-}" ]; then
  GLIBC_LD="${GLIBC_LD:-$(dirname "$GLIBC_LIB_DIR")/ld-linux-aarch64.so.1}"
else
  for cand in \
    /data/user/0/org.cortex.terminal/files/cortex/lib/aarch64-linux-gnu \
    /data/user/0/com.dshago/files/connectors/bin-dws/lib; do
    [ -r "$cand/libc.so.6" ] || continue
    if [ -r "$(dirname "$cand")/ld-linux-aarch64.so.1" ] || [ -r "$cand/ld-linux-aarch64.so.1" ]; then
      GLIBC_LIB_DIR="$cand"; break
    fi
  done
  GLIBC_LIB_DIR="${GLIBC_LIB_DIR:-}"
  GLIBC_LD="${GLIBC_LD:-$(dirname "$GLIBC_LIB_DIR")/ld-linux-aarch64.so.1}"
fi
[ -r "$GLIBC_LD" ] || GLIBC_LD="$GLIBC_LIB_DIR/ld-linux-aarch64.so.1"
for lib in libc.so.6 libm.so.6 libdl.so.2 libpthread.so.0 libresolv.so.2; do
  [ -r "$GLIBC_LIB_DIR/$lib" ] || { echo "ERROR: 缺 glibc 库 ${GLIBC_LIB_DIR:-<未找到>}/$lib；设 GLIBC_LIB_DIR 指向 Debian/Ubuntu arm64 的 lib/aarch64-linux-gnu" >&2; exit 1; }
done
[ -r "$GLIBC_LD" ] || { echo "ERROR: 缺 $GLIBC_LD；可显式设 GLIBC_LIB_DIR/GLIBC_LD" >&2; exit 1; }

echo "==> 组装 $OUT_DIR"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"/{bin-wecom,bin-tmeet,bin-dws/lib,skills}
X="$WORK_DIR/extract"; rm -rf "$X"; mkdir -p "$X"

# bin-wecom
tar xzf "$WECOM_TGZ" -C "$X" package/bin/wecom-cli
cp -a "$X/package/bin/wecom-cli" "$OUT_DIR/bin-wecom/wecom-cli"; chmod 755 "$OUT_DIR/bin-wecom/wecom-cli"
rm -rf "$X/package"

# bin-tmeet
tar xzf "$TMEET_TGZ" -C "$X" package/dist/tmeet-Linux-ARM64
cp -a "$X/package/dist/tmeet-Linux-ARM64" "$OUT_DIR/bin-tmeet/tmeet"; chmod 755 "$OUT_DIR/bin-tmeet/tmeet"
rm -rf "$X/package"

# bin-dws：dws-real + wrapper + glibc 库
mkdir -p "$X/dws"; tar xzf "$DWS_TGZ" -C "$X/dws"
DWS_BIN="$(find "$X/dws" -name dws -type f -print -quit)"
[ -n "$DWS_BIN" ] || { echo "ERROR: dws  tarball 里找不到 dws 可执行文件" >&2; exit 1; }
cp -a "$DWS_BIN" "$OUT_DIR/bin-dws/dws-real"; chmod 755 "$OUT_DIR/bin-dws/dws-real"
for lib in ld-linux-aarch64.so.1 libc.so.6 libm.so.6 libdl.so.2 libpthread.so.0 libresolv.so.2; do
  src="$GLIBC_LIB_DIR/$lib"; [ "$lib" = ld-linux-aarch64.so.1 ] && src="$GLIBC_LD"
  cp -L "$src" "$OUT_DIR/bin-dws/lib/$lib"
done
chmod 755 "$OUT_DIR/bin-dws/lib/ld-linux-aarch64.so.1"
cat > "$OUT_DIR/bin-dws/dws" <<'EOF'
#!/system/bin/sh
# dws (glibc linux-arm64) launcher for Android/bionic.
# Resolves its own directory; expects dws-real and lib/ next to it.
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/lib/ld-linux-aarch64.so.1" --library-path "$DIR/lib" "$DIR/dws-real" "$@"
EOF
chmod 755 "$OUT_DIR/bin-dws/dws"

# skills
mkdir -p "$X/wecom-skills"; tar xzf "$WECOM_SKILLS_TGZ" -C "$X/wecom-skills"
cp -a "$X/wecom-skills"/*/skills/. "$OUT_DIR/skills/wecom/"
mkdir -p "$OUT_DIR/skills/dingtalk"
python3 -m zipfile -e "$DWS_SKILLS_ZIP" "$X/dws-skills"
cp -a "$X/dws-skills/multi" "$OUT_DIR/skills/dingtalk/multi"
mkdir -p "$X/tmeet-skills"; tar xzf "$TMEET_SKILLS_TGZ" -C "$X/tmeet-skills"
mkdir -p "$OUT_DIR/skills/tmeet-src"
cp -a "$X/tmeet-skills"/*/skills/tmeet-skill "$OUT_DIR/skills/tmeet-src/tmeet-skill"
# 上游 scripts/agent_init.py 会在会话启动时写用户配置/初始化，客户端不预装该钩子。
rm -rf "$OUT_DIR/skills/tmeet-src/tmeet-skill/scripts"
# dws 首跑会自下载 glibc runtime payload；若设备已有缓存（或外部 DWS_PAYLOAD_DIR 提供），
# 一并打入 runtime，保证离线/弱网升级后仍能直接启动。缺失只告警。
DWS_PAYLOAD_DIR="${DWS_PAYLOAD_DIR:-/data/user/0/com.dshago/files/connectors/bin-dws/lib}"
for payload in libx7k2m9p4q1w8.so skt.bin; do
  if [ ! -f "$OUT_DIR/bin-dws/lib/$payload" ] && [ -f "$DWS_PAYLOAD_DIR/$payload" ]; then
    cp -L "$DWS_PAYLOAD_DIR/$payload" "$OUT_DIR/bin-dws/lib/$payload"
  fi
  [ -f "$OUT_DIR/bin-dws/lib/$payload" ] || echo "警告：缺 dws 运行缓存 $payload（设备无缓存），dws 首跑需联网自下载；见 docs/CONNECTORS-ANDROID.md" >&2
done
rm -rf "$X"

# 统一可读/可执行位：runtime 解包后由 app uid 运行，属主可能是 root。
chmod -R a+rX "$OUT_DIR"
chmod 755 "$OUT_DIR/bin-wecom/wecom-cli" "$OUT_DIR/bin-tmeet/tmeet" "$OUT_DIR/bin-dws/dws" "$OUT_DIR/bin-dws/dws-real" "$OUT_DIR/bin-dws/lib/ld-linux-aarch64.so.1"
( cd "$OUT_DIR" && find . -type f ! -name SHA256SUMS | sort | xargs sha256sum ) > "$OUT_DIR/SHA256SUMS"
chmod 644 "$OUT_DIR/SHA256SUMS"
echo "==> 完成：$OUT_DIR（$(du -sh "$OUT_DIR" | awk '{print $1}')），清单见 SHA256SUMS"
echo "    注意：dws 首跑会在 bin-dws/ 自下载 runtime payload（binDir 须可写），见 docs/CONNECTORS-ANDROID.md"
