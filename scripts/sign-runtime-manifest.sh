#!/usr/bin/env bash
# 给 runtime 清单签名（P0-2）。签名对象是清单文件的原始字节，App 侧用内置公钥验签。
#
# 用法：
#   MANIFEST_KEY=/path/to/manifest-key.pem bash scripts/sign-runtime-manifest.sh runtime/manifest.json
#   → 生成 runtime/manifest.json.sig（DER 签名的 base64）
#
# 私钥不要入库：本地放 600 权限，CI 用 secret（例如 ANDROID_MANIFEST_KEY_B64）。
set -euo pipefail
MANIFEST="${1:-runtime/manifest.json}"
KEY="${MANIFEST_KEY:?需要 MANIFEST_KEY 指向 EC P-256 私钥（PEM）}"
[ -f "$MANIFEST" ] || { echo "缺少清单 $MANIFEST" >&2; exit 2; }
openssl dgst -sha256 -sign "$KEY" "$MANIFEST" | base64 -w0 > "$MANIFEST.sig"
echo "已签名：$MANIFEST.sig（$(wc -c < "$MANIFEST.sig") 字节）"
openssl dgst -sha256 -verify <(openssl ec -in "$KEY" -pubout 2>/dev/null) \
  -signature <(openssl dgst -sha256 -sign "$KEY" "$MANIFEST") "$MANIFEST"
