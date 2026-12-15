# 从 npm registry 拉取 pnpm bundle（dist/pnpm.cjs + dist/worker.js）并校验 sha256，
# 产出到 server/prebuilt/pnpm/，供 pack-runtime.sh 打进 <runtime>/bin，
# 由 start.js 的 pnpm shim 用 bionic node 执行（dsh 插件安装 `spawn pnpm` 依赖）。
#
# 注意：dist/pnpm.cjs 并非自包含——其 tarball 解包 worker pool（@pnpm/worker）会
# spawn `new Worker(path.join(__dirname, "worker.js"))`，缺 worker.js 时安装必失败：
# `Worker pnpm#N exited with code 1`（无其它日志）。两个文件必须同目录成对部署。
#
# 用法:
#   scripts/fetch-pnpm.sh [输出目录]
#   MIRROR=... scripts/fetch-pnpm.sh   # 覆盖 tarball 基址（默认 https://registry.npmjs.org/pnpm/-）
#
# 依赖(本机容器已具备): curl, tar, sha256sum
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/.." && pwd)"
OUT="${1:-$REPO_ROOT/server/prebuilt/pnpm}"

PNPM_VERSION="9.15.9"
TARBALL_BASE="${MIRROR:-https://registry.npmjs.org/pnpm/-}"
TARBALL_URL="$TARBALL_BASE/pnpm-$PNPM_VERSION.tgz"
# npm 包 tarball 的 sha256（9.15.9，稳定 v9 末版；要求 node>=18.12，兼容 bionic node 26）
TARBALL_SHA256="cf86a7ad764406395d4286a6d09d730711720acc6d93e9dce9ac7ac4dc4a28a7"
# 解出的 dist/pnpm.cjs 的 sha256
PNPM_CJS_SHA256="176d919063eba331742f5e522dd2f997b2eb23c137beeac64fd419effcc860ac"
# 解出的 dist/worker.js 的 sha256（pnpm.cjs 的 tarball worker pool 入口，缺则安装必失败）
WORKER_JS_SHA256="98bac868c6465980ea0b244d636b060ea8ffbde2d4db34e7e621c39435a656ba"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"

echo "[1/3] 下载 $TARBALL_URL"
curl -fsSL "$TARBALL_URL" > "$WORK/pnpm.tgz"
got="$(sha256sum "$WORK/pnpm.tgz" | awk '{print $1}')"
if [[ "$got" != "$TARBALL_SHA256" ]]; then
  echo "tarball sha256 不匹配" >&2; echo "  want=$TARBALL_SHA256" >&2; echo "  got =$got" >&2; exit 1
fi
echo "  ok  pnpm-$PNPM_VERSION.tgz"

echo "[2/3] 解出 dist/pnpm.cjs + dist/worker.js"
tar xzf "$WORK/pnpm.tgz" -C "$WORK"
got="$(sha256sum "$WORK/package/dist/pnpm.cjs" | awk '{print $1}')"
if [[ "$got" != "$PNPM_CJS_SHA256" ]]; then
  echo "pnpm.cjs sha256 不匹配" >&2; echo "  want=$PNPM_CJS_SHA256" >&2; echo "  got =$got" >&2; exit 1
fi
got="$(sha256sum "$WORK/package/dist/worker.js" | awk '{print $1}')"
if [[ "$got" != "$WORKER_JS_SHA256" ]]; then
  echo "worker.js sha256 不匹配" >&2; echo "  want=$WORKER_JS_SHA256" >&2; echo "  got =$got" >&2; exit 1
fi

echo "[3/3] 安装到 $OUT/（pnpm.cjs + worker.js，须同目录成对部署）"
cp -a "$WORK/package/dist/pnpm.cjs" "$OUT/pnpm.cjs"
cp -a "$WORK/package/dist/worker.js" "$OUT/worker.js"
chmod 755 "$OUT/pnpm.cjs"
chmod 644 "$OUT/worker.js"
printf '%s  pnpm.cjs\n%s  worker.js\n' "$PNPM_CJS_SHA256" "$WORKER_JS_SHA256" > "$OUT/SHA256SUMS"
echo "完成：$OUT/{pnpm.cjs,worker.js}（pnpm $PNPM_VERSION）"
