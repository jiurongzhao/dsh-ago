#!/usr/bin/env bash
# 拆除自建 runtime 镜像（服务器侧，root）。见 mirror-setup.sh 的说明。
set -euo pipefail

ROOT_DIR="${ROOT_DIR:-/var/www/dshago}"
CONF="${CONF:-/etc/nginx/nginx.conf}"

systemctl disable --now nginx >/dev/null 2>&1 || pkill -x nginx || true
nginx -s stop >/dev/null 2>&1 || true

if [ -f "$CONF.dshago.bak" ]; then
  mv -f "$CONF.dshago.bak" "$CONF"
  echo "已恢复原 nginx 配置"
fi

rm -rf "$ROOT_DIR"
echo "已删除 $ROOT_DIR"

echo "注意：App 的 runtime-source.json 里若把镜像排在第一位，会先尝试失败再回退到 GitHub；"
echo "      要让它们直接走 GitHub，用 CI 重新出包且不传 runtime_url 即可。"
