#!/usr/bin/env bash
# 自建 runtime 镜像的**装卸脚本**（服务器侧执行，需要 root）。
#
# 背景：`/var/www/dshago` 上的文件只是分发热点，不是长期服务。用这个脚本可以
# 一分钟内装好、也可以一条命令拆干净，避免「手改的 nginx 没人敢动」。
#
# 用法（服务器上）：
#   bash mirror-setup.sh              # 安装并启动（端口 80）
#   bash mirror-teardown.sh           # 停止、恢复原配置、删除文件
#
# 目录约定：/var/www/dshago/{runtime-slim.tar.zst,runtime.tar.zst}
set -euo pipefail

PORT="${PORT:-80}"
ROOT_DIR="${ROOT_DIR:-/var/www/dshago}"
CONF="${CONF:-/etc/nginx/nginx.conf}"

command -v nginx >/dev/null || { dnf install -y -q nginx || apt-get install -y -qq nginx; }
mkdir -p "$ROOT_DIR"

if [ -f "$CONF" ] && [ ! -f "$CONF.dshago.bak" ]; then
  cp -a "$CONF" "$CONF.dshago.bak"
fi

cat > "$CONF" <<EOF
worker_processes auto;
events { worker_connections 1024; }
http {
    include       mime.types;
    default_type  application/octet-stream;
    sendfile      on;
    tcp_nopush    on;
    keepalive_timeout 65;
    access_log /var/log/nginx/dshago-access.log;
    server {
        listen ${PORT} default_server;
        server_name _;
        root ${ROOT_DIR};
        autoindex on;
        location / { add_header Cache-Control "public, max-age=3600"; }
    }
}
EOF

nginx -t
systemctl enable --now nginx >/dev/null 2>&1 || nginx
sleep 1
curl -sS -o /dev/null -w "mirror up: %{http_code}\n" "http://127.0.0.1:${PORT}/" || true
echo "放入文件：$ROOT_DIR/runtime-slim.tar.zst（以及可选的 runtime.tar.zst）"
echo "回退来源：GitHub Release 的 runtime.tar.zst（App 清单里已同时写入）"
