#!/usr/bin/env bash
#
# make-test-runtime.sh — 为「App 内更新」端到端测试造一个**合成** runtime 载荷 + 本地清单源。
#
# 背景（task-4）：
#   RuntimeUpdater 的 update 通道是「拉 manifest.json → 下载 tar.gz（Range 断点续传）→
#   size/sha256 校验 → 解压 → verifyLayout（node / server/start.js / dsh lib/bin.js +
#   包内 dsh 版本与清单 version 一致）→ 原子切换」。
#   但上游 @deepseek-ai/dsh 最新就是 0.2.3-alpha.4（= 真机现版本），没有真实新版本可测。
#   因此用**合成版本 0.2.3-alpha.5**：载荷内容与真机 runtime 完全一致，只把
#   vendor-current/node_modules/@deepseek-ai/dsh/package.json 的顶层 version 改成新版本，
#   这样 App 侧 `dsh version` 与清单 version 的比对能通过。
#
# 载荷来源（与真机 runtime 同源、可核对）：
#   server/prebuilt/bionic-node/{bin,lib,etc}  ← bionic node（bin/node 与真机 runtime/bin/node 同 sha256）
#   server/{start.js,package.json,node_modules} ← node 反代服务
#   vendor-current/（解析仓库顶层的版本软链）      ← dsh 包树（dsh/package.json 与真机同 sha256）
#   scripts/container-bootstrap.sh、scripts/container-run.sh
#   用 `cp -al` 硬链接组 staging（不复制 1.3GB），只把 staging 里的 dsh package.json
#   先 rm 再重写（绝不原地改，避免硬链接把改动带进仓库/设备文件）。
#
# 产物（默认 /tmp/dsh-serve，可用 --dir 改）：
#   runtime-<ver>.tar.gz   App 侧下载的载荷（tar.gz，顶层 = bin lib etc server
#                          vendor-current container-bootstrap.sh scripts，与 RuntimeUpdater.ENTRIES 一致）
#   manifest.json          schema=1 清单，url 指向本机回环静态服务
#   range_server.py        支持 Range 的静态服务（App 断点续传需要 206；python 自带
#                          http.server 不支持 Range，所以自带一个 ~80 行的）
#   serve.pid / serve.log  后台服务 pid 与日志
#
# 用法：
#   scripts/make-test-runtime.sh --build --manifest        # 造载荷 + 写清单（真跑 40–90s）
#   scripts/make-test-runtime.sh --serve                   # setsid 后台起静态服务（pid 文件）
#   scripts/make-test-runtime.sh --verify                  # 清单 200 / Range 206(100B) /
#                                                          # 全量 200 + sha256 / tar 内版本证据
#   scripts/make-test-runtime.sh --stop                    # 按 pid 文件停服务
#   scripts/make-test-runtime.sh --build --manifest --serve --verify   # 一条龙
#
#   --version <ver>   合成版本（默认 0.2.3-alpha.5）
#   --port <n>        静态服务端口（默认 18080；App 与容器同一 loopback）
#   --host <ip>       绑定/清单主机（默认 127.0.0.1）
#   --dir <path>      产物目录（默认 /tmp/dsh-serve）
#   --url <url>       覆盖清单里的下载地址（默认 http://<host>:<port>/runtime-<ver>.tar.gz）
#
# 注意：
#   - 本脚本只写 $DIR（默认 /tmp）下的测试产物，不碰 App、不写设备 runtime、不装 APK。
#   - 后台服务用 setsid 启动，不会随调用方的 bash 退出而被杀；用 --stop 停。
#   - 所有数字（size/sha256/耗时）都是当场实测输出，任何一步失败都非 0 退出。
set -euo pipefail

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DIR="${DSH_SERVE_DIR:-/tmp/dsh-serve}"
HOST="${DSH_SERVE_HOST:-127.0.0.1}"
PORT="${DSH_SERVE_PORT:-18080}"
VERSION="0.2.3-alpha.5"
URL_OVERRIDE=""
ACTIONS=()
STAGE=""
PIDFILE=""
LOGFILE=""
PY_SERVER=""
MANIFEST=""

usage() { awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"; }

info() { printf '%s\n' "$*"; }
warn() { printf '警告：%s\n' "$*" >&2; }
die() { printf '错误：%s\n' "$*" >&2; exit 1; }

human() { # human <bytes>
  awk -v n="$1" 'BEGIN{
    if (n >= 1073741824) printf "%.2f GB", n/1073741824;
    else if (n >= 1048576) printf "%.2f MB", n/1048576;
    else if (n >= 1024) printf "%.2f KB", n/1024;
    else printf "%d B", n;
  }'
}

jget() { # jget <json-file> <key>（顶层字符串/数字，打印原值）
  python3 - "$1" "$2" <<'PY'
import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
v = m[sys.argv[2]]
print(v)
PY
}

tarball() { printf '%s/runtime-%s.tar.gz' "$DIR" "$VERSION"; }
meta_of() { printf '%s/runtime-%s.meta.json' "$DIR" "$VERSION"; }

cleanup() {
  if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then
    rm -rf "$STAGE" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# ---------------------------------------------------------------- 参数
while [ $# -gt 0 ]; do
  case "$1" in
    --build|--manifest|--serve|--stop|--verify) ACTIONS+=("${1#--}") ;;
    --version) [ $# -ge 2 ] || die "--version 需要一个值"; VERSION="$2"; shift ;;
    --port)    [ $# -ge 2 ] || die "--port 需要一个值"; PORT="$2"; shift ;;
    --host)    [ $# -ge 2 ] || die "--host 需要一个值"; HOST="$2"; shift ;;
    --dir)     [ $# -ge 2 ] || die "--dir 需要一个值"; DIR="$2"; shift ;;
    --url)     [ $# -ge 2 ] || die "--url 需要一个值"; URL_OVERRIDE="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
  shift
done

[ ${#ACTIONS[@]} -gt 0 ] || { usage; exit 2; }

case "$VERSION" in
  *[!A-Za-z0-9._-]*|'') die "版本号非法：$VERSION（只允许字母数字 . _ -）" ;;
esac
case "$PORT" in
  ''|*[!0-9]*) die "端口非法：$PORT" ;;
esac

PIDFILE="$DIR/serve.pid"
LOGFILE="$DIR/serve.log"
PY_SERVER="$DIR/range_server.py"
MANIFEST="$DIR/manifest.json"

info "=== App 内更新测试载荷 / 本地清单源 ==="
info "仓库        : $REPO"
info "产物目录    : $DIR"
info "合成版本    : $VERSION"
info "静态服务    : http://$HOST:$PORT/"
info

# ---------------------------------------------------------------- 静态服务（支持 Range）
write_range_server() {
  cat > "$PY_SERVER" <<'PY'
#!/usr/bin/env python3
# 支持 HTTP Range 的最小静态文件服务：只服务 ROOT 顶层普通文件。
# 用法：range_server.py <port> <dir>
# 为什么不用 python -m http.server：它不认 Range，App 断点续传需要 206 Partial Content。
import os
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 18080
ROOT = os.path.abspath(sys.argv[2] if len(sys.argv) > 2 else ".")
CTYPES = {".json": "application/json", ".gz": "application/gzip"}
CHUNK = 256 * 1024


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "dsh-range-static/1.0"

    def do_HEAD(self):
        self._serve(send_body=False)

    def do_GET(self):
        self._serve(send_body=True)

    def _serve(self, send_body):
        name = os.path.basename(self.path.split("?", 1)[0])
        fp = os.path.join(ROOT, name)
        if not name or name in (".", "..") or not os.path.isfile(fp):
            self.send_error(404, "not found")
            return
        size = os.path.getsize(fp)
        ctype = CTYPES.get(os.path.splitext(name)[1], "application/octet-stream")
        start, end, status = 0, size - 1, 200
        rng = self.headers.get("Range", "").strip()
        if rng:
            m = re.fullmatch(r"bytes=(\d*)-(\d*)", rng)
            if not m or (m.group(1) == "" and m.group(2) == ""):
                self._err416(size)
                return
            if m.group(1) == "":
                n = int(m.group(2))
                start = max(0, size - n) if n > 0 else size
            else:
                start = int(m.group(1))
            if m.group(2) != "" and m.group(1) != "":
                end = min(int(m.group(2)), size - 1)
            if size == 0 or start >= size or start > end:
                self._err416(size)
                return
            status = 206
        length = (end - start + 1) if size > 0 else 0
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Connection", "close")
        self.end_headers()
        if not send_body or length <= 0:
            return
        try:
            with open(fp, "rb") as f:
                f.seek(start)
                left = length
                while left > 0:
                    buf = f.read(min(CHUNK, left))
                    if not buf:
                        break
                    self.wfile.write(buf)
                    left -= len(buf)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _err416(self, size):
        self.send_response(416)
        self.send_header("Content-Range", f"bytes */{size}")
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), (fmt % args) if args else fmt))

    def finish(self):
        try:
            super().finish()
        except (BrokenPipeError, ConnectionResetError):
            pass


class Server(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    srv = Server(("127.0.0.1", PORT), Handler)
    print(f"serving {ROOT} on http://127.0.0.1:{PORT}/", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
PY
  chmod 644 "$PY_SERVER"
}

# ---------------------------------------------------------------- --build
do_build() {
  local tar node_root vendor_src orig_pkg staged_pkg staged_ver orig_ver
  local size sha unpacked required elapsed t0
  mkdir -p "$DIR"
  tar="$(tarball)"
  node_root="$REPO/server/prebuilt/bionic-node"
  vendor_src="$(readlink -f "$REPO/vendor-current")"
  orig_pkg="$vendor_src/node_modules/@deepseek-ai/dsh/package.json"
  staged_pkg=""

  [ -d "$REPO/server" ] || die "缺 $REPO/server"
  [ -d "$node_root/bin" ] || die "缺 bionic node：$node_root/bin（先跑 scripts/fetch-bionic-node.sh？）"
  [ -x "$node_root/bin/node" ] || die "node 不可执行：$node_root/bin/node"
  [ -d "$node_root/lib" ] || die "缺 bionic node lib：$node_root/lib"
  [ -d "$node_root/etc/tls" ] || die "缺 bionic node etc/tls：$node_root/etc/tls"
  [ -d "$vendor_src" ] || die "缺 vendor-current（软链目标：$vendor_src）"
  [ -f "$orig_pkg" ] || die "缺 dsh package.json：$orig_pkg"
  [ -f "$vendor_src/node_modules/@deepseek-ai/dsh/lib/bin.js" ] || die "缺 dsh lib/bin.js（RuntimeUpdater.verifyLayout 必需）"
  [ -f "$REPO/server/start.js" ] || die "缺 server/start.js"
  [ -d "$REPO/server/node_modules" ] || die "缺 server/node_modules"
  [ -f "$REPO/scripts/container-bootstrap.sh" ] || die "缺 scripts/container-bootstrap.sh"
  [ -f "$REPO/scripts/container-run.sh" ] || die "缺 scripts/container-run.sh"

  info "==> [1/4] 组装 staging（cp -al 硬链接，不复制 1.3GB）"
  STAGE="$(mktemp -d "$DIR/stage.XXXXXX")" || die "创建 staging 失败：$DIR"
  cp -al "$node_root/bin" "$STAGE/bin"
  cp -al "$node_root/lib" "$STAGE/lib"
  cp -al "$node_root/etc" "$STAGE/etc"
  mkdir -p "$STAGE/server"
  for e in start.js package.json node_modules; do
    cp -al "$REPO/server/$e" "$STAGE/server/$e"
  done
  cp -al "$vendor_src" "$STAGE/vendor-current"          # 解析顶层版本软链，内部 .bin 软链原样保留
  cp -al "$REPO/scripts/container-bootstrap.sh" "$STAGE/container-bootstrap.sh"
  mkdir -p "$STAGE/scripts"
  cp -al "$REPO/scripts/container-run.sh" "$STAGE/scripts/container-run.sh"

  info "==> [2/4] 改 staging 里 dsh 的 package.json version（只改 version 一处）"
  staged_pkg="$STAGE/vendor-current/node_modules/@deepseek-ai/dsh/package.json"
  orig_ver="$(jget "$orig_pkg" version)"
  info "    原始版本：$orig_ver → 合成版本：$VERSION"
  # 关键：先 rm 掉硬链接再写新文件。若原地改，硬链接会把改动带进仓库的 vendor 文件。
  rm -f "$staged_pkg"
  python3 - "$orig_pkg" "$staged_pkg" "$VERSION" <<'PY'
import re
import sys

src, dst, ver = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(src, encoding="utf-8").read()
new, n = re.subn(
    r'^(\s*"version"\s*:\s*)"[^"]*"',
    lambda m: m.group(1) + '"' + ver + '"',
    text,
    count=1,
    flags=re.M,
)
if n != 1:
    sys.exit("无法在 package.json 中定位顶层 version 字段")
open(dst, "w", encoding="utf-8").write(new)
PY
  staged_ver="$(jget "$staged_pkg" version)"

  info "==> [3/4] 校验 staging（与 RuntimeUpdater.verifyLayout 对齐）"
  [ -f "$STAGE/bin/node" ] || die "staging 缺 bin/node"
  [ -f "$STAGE/server/start.js" ] || die "staging 缺 server/start.js"
  [ -f "$STAGE/vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js" ] || die "staging 缺 dsh lib/bin.js"
  [ "$staged_ver" = "$VERSION" ] || die "staging dsh 版本 $staged_ver != $VERSION"
  if [ "$(stat -c %i "$staged_pkg")" = "$(stat -c %i "$orig_pkg")" ]; then
    die "staging package.json 仍是原文件的硬链接，拒绝继续（会改到仓库文件）"
  fi
  [ "$(jget "$orig_pkg" version)" = "$orig_ver" ] || die "仓库 dsh package.json 被意外改动"
  info "    bin/node            : $(stat -c %s "$STAGE/bin/node") 字节"
  info "    dsh version（staging）: $staged_ver"
  info "    dsh version（仓库源） : $orig_ver（保持未改）"

  info "==> [4/4] tar -czf 打包（gzip，输入约 $(human "$(du -sbL "$STAGE" | awk '{print $1}')")，40–90s）"
  rm -f "$tar"
  t0=$SECONDS
  tar -czf "$tar" -C "$STAGE" bin lib etc server vendor-current container-bootstrap.sh scripts
  elapsed=$((SECONDS - t0))
  [ -s "$tar" ] || die "打包失败：$tar 不存在或为空"

  size="$(stat -c %s "$tar")"
  sha="$(sha256sum "$tar" | awk '{print $1}')"
  unpacked="$(du -sbL "$STAGE" | awk '{print $1}')"
  required=$((size + unpacked + unpacked / 10))

  {
    printf '{\n'
    printf '  "version": "%s",\n' "$VERSION"
    printf '  "filename": "%s",\n' "$(basename "$tar")"
    printf '  "size": %s,\n' "$size"
    printf '  "sha256": "%s",\n' "$sha"
    printf '  "unpackedBytes": %s,\n' "$unpacked"
    printf '  "requiredFreeBytes": %s,\n' "$required"
    printf '  "sourceDshVersion": "%s",\n' "$orig_ver"
    printf '  "builtAt": "%s"\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf '}\n'
  } > "$(meta_of)"

  info
  info "==> 载荷完成"
  info "    文件     : $tar"
  info "    size     : $size（$(human "$size")）"
  info "    sha256   : $sha"
  info "    解压后   : $(human "$unpacked")"
  info "    需预留   : $(human "$required")（压缩包 + 解压产物 + 10%，与 App diskPrecheck 同算法）"
  info "    耗时     : ${elapsed}s"
  info "    原始版本 : $orig_ver → 合成版本：$staged_ver"
}

# ---------------------------------------------------------------- --manifest
do_manifest() {
  local tar size sha unpacked required url filename generated
  local meta
  tar="$(tarball)"
  meta="$(meta_of)"
  [ -f "$tar" ] || die "缺载荷 $tar（先 --build）"
  mkdir -p "$DIR"
  size="$(stat -c %s "$tar")"
  sha="$(sha256sum "$tar" | awk '{print $1}')"
  filename="$(basename "$tar")"

  # unpackedBytes：优先复用 --build 写下的 meta（版本/size/sha 都对得上才信）
  if [ -f "$meta" ] \
     && [ "$(jget "$meta" version)" = "$VERSION" ] \
     && [ "$(jget "$meta" size)" = "$size" ] \
     && [ "$(jget "$meta" sha256)" = "$sha" ]; then
    unpacked="$(jget "$meta" unpackedBytes)"
  else
    warn "没有匹配的 meta，从 tar 列表现算 unpackedBytes（较慢）"
    unpacked="$(tar -tvzf "$tar" | awk '$1 ~ /^-/ {s += $3} END {print s + 0}')"
  fi
  [ -n "$unpacked" ] && [ "$unpacked" -gt 0 ] 2>/dev/null || unpacked=$((size * 4))
  required=$((size + unpacked + unpacked / 10))
  url="${URL_OVERRIDE:-http://$HOST:$PORT/$filename}"
  generated="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  python3 - "$MANIFEST" "$VERSION" "$size" "$sha" "$filename" "$unpacked" "$required" "$url" "$generated" <<'PY'
import json
import sys

(path, version, size, sha, filename, unpacked, required, url, generated) = sys.argv[1:10]
manifest = {
    "schema": 1,
    "channel": "test",
    "version": version,
    "minSdk": 29,
    "url": url,
    "size": int(size),
    "sha256": sha,
    "filename": filename,
    "unpackedBytes": int(unpacked),
    "requiredFreeBytes": int(required),
    "generatedAt": generated,
    "notes": [
        "合成测试载荷：内容与真机 runtime 相同，仅把 vendor-current/node_modules/@deepseek-ai/dsh/package.json 的 version 改为 " + version
        + "（上游 @deepseek-ai/dsh 最新就是 0.2.3-alpha.4，没有真实新版本）。",
        "由 scripts/make-test-runtime.sh --build --manifest 生成；size/sha256 是对该 tar.gz 的当场实测值。",
        "url 指向本机回环静态源 http://127.0.0.1:18080/（自带 Range 支持，断点续传返回 206）；仅供 App 内更新端到端测试。",
        "App 侧 RuntimeUpdater.verifyLayout 会跑 dsh version 与清单 version 比对，本载荷已核对两者一致（见 --verify）。",
    ],
}
with open(path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY

  info
  info "==> 清单完成：$MANIFEST"
  cat "$MANIFEST"
  info
  info "    版本     : $VERSION"
  info "    下载地址 : $url"
  info "    size     : $size（$(human "$size")）"
  info "    sha256   : $sha"
  info "    解压后   : $(human "$unpacked")"
  info "    需预留   : $(human "$required")"
  info "    启动服务 : bash scripts/make-test-runtime.sh --serve   → 再 --verify"
}

# ---------------------------------------------------------------- --serve
do_serve() {
  local tar pid code i
  tar="$(tarball)"
  mkdir -p "$DIR"
  [ -f "$tar" ] || warn "载荷还不存在：$tar（--serve 前先 --build）"

  if [ -f "$PIDFILE" ]; then
    pid="$(cat "$PIDFILE" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && grep -qa 'range_server.py' "/proc/$pid/cmdline" 2>/dev/null; then
      info "==> 服务已在运行（pid=$pid，http://$HOST:$PORT/），无需重复启动"
      return 0
    fi
    rm -f "$PIDFILE"
  fi

  # 端口被别的进程占着就直接报错，绝不杀（尤其不能碰 127.0.0.1:3080 的 GUI）
  if (exec 3<>"/dev/tcp/$HOST/$PORT") 2>/dev/null; then
    die "端口 $HOST:$PORT 已被其他进程占用；本脚本不会杀别人的进程，请换 --port"
  fi

  write_range_server
  setsid python3 "$PY_SERVER" "$PORT" "$DIR" >>"$LOGFILE" 2>&1 </dev/null &
  pid=$!
  echo "$pid" > "$PIDFILE"

  code=""
  for i in $(seq 1 50); do
    kill -0 "$pid" 2>/dev/null || break
    code="$(curl -sS -m 1 -o /dev/null -w '%{http_code}' "http://$HOST:$PORT/manifest.json" 2>/dev/null || true)"
    case "$code" in
      200|404) break ;;
    esac
    sleep 0.1
  done

  if ! kill -0 "$pid" 2>/dev/null; then
    tail -20 "$LOGFILE" >&2 2>/dev/null || true
    die "静态服务启动失败（pid=$pid 已退出，见 $LOGFILE）"
  fi

  info "==> 静态服务已启动（setsid 后台，pid=$pid，日志 $LOGFILE）"
  info "    根目录 : $DIR"
  info "    清单   : http://$HOST:$PORT/manifest.json"
  info "    载荷   : http://$HOST:$PORT/$(basename "$tar")（Range → 206）"
  info "    停止   : bash scripts/make-test-runtime.sh --stop"
  if [ "$code" != "200" ]; then
    warn "探测 manifest 返回 HTTP ${code:-无}；若还没 --manifest，先跑 --build --manifest"
  fi
}

# ---------------------------------------------------------------- --stop
do_stop() {
  local pid i
  if [ ! -f "$PIDFILE" ]; then
    info "没有 pid 文件（$PIDFILE），视为未运行"
    return 0
  fi
  pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$PIDFILE"
    info "服务未运行（pid 文件已过期，已清理）"
    return 0
  fi
  if ! grep -qa 'range_server.py' "/proc/$pid/cmdline" 2>/dev/null; then
    rm -f "$PIDFILE"
    info "pid=$pid 不是本脚本的静态服务（cmdline 无 range_server.py），未杀；已清理 pid 文件"
    return 0
  fi
  kill "$pid" 2>/dev/null || true
  for i in $(seq 1 30); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$PIDFILE"
  info "==> 已停止静态服务（pid=$pid）"
}

# ---------------------------------------------------------------- --verify
do_verify() {
  local tar mver msize msha mfn munpacked mreq url served_manifest code
  local out rcode rn dl dsize dsha cr pv missing
  tar="$(tarball)"
  [ -f "$MANIFEST" ] || die "缺清单 $MANIFEST（先 --manifest）"
  [ -f "$tar" ] || die "缺载荷 $tar（先 --build）"
  served_manifest="http://$HOST:$PORT/manifest.json"   # 清单本身也在静态服务根目录
  mver="$(jget "$MANIFEST" version)"
  msize="$(jget "$MANIFEST" size)"
  msha="$(jget "$MANIFEST" sha256)"
  mfn="$(jget "$MANIFEST" filename)"
  munpacked="$(jget "$MANIFEST" unpackedBytes)"
  mreq="$(jget "$MANIFEST" requiredFreeBytes)"
  url="$(jget "$MANIFEST" url)"                        # 清单里的 url = 载荷下载地址

  info "==> [1/5] 清单拉取（对齐 RuntimeUpdater.fetchManifest/parseManifest）"
  info "    GET $served_manifest"
  # 注意：本环境里 Android 的 /system/bin/curl 与 shell 的 uid 视图不同，curl 自己 -o 写不进
  # $DIR；所以 curl 只负责输出到 stdout/-o /dev/null，落盘交给 shell 重定向。
  code="$(curl -sS -m 15 -o /dev/null -w '%{http_code}' "$served_manifest")" || die "curl 清单失败"
  info "    HTTP $code"
  [ "$code" = "200" ] || die "清单 HTTP $code（期望 200）"
  curl -fsS -m 15 "$served_manifest" > "$DIR/verify-manifest.json" || die "下载清单体失败"

  python3 - "$DIR/verify-manifest.json" "$tar" "$VERSION" <<'PY'
import hashlib
import json
import os
import re
import sys

mpath, tarpath, expect = sys.argv[1], sys.argv[2], sys.argv[3]
m = json.load(open(mpath, encoding="utf-8"))
errs = []

def need(cond, msg):
    if not cond:
        errs.append(msg)

need(m.get("schema") == 1, "schema 必须为 1（实际 %r）" % m.get("schema"))
need(isinstance(m.get("version"), str) and m["version"].strip() != "", "缺 version")
need(m.get("version") == expect, "version %r != %r" % (m.get("version"), expect))
url = m.get("url", "")
need(isinstance(url, str) and (url.startswith("http://") or url.startswith("https://")), "url 必须是 http(s)：%r" % url)
size = m.get("size")
need(isinstance(size, int) and size > 0, "size 必须 > 0（实际 %r）" % size)
sha = m.get("sha256", "")
need(isinstance(sha, str) and re.fullmatch(r"[0-9a-fA-F]{64}", sha or ""), "sha256 必须是 64 位十六进制")
need(isinstance(m.get("filename"), str) and m["filename"].strip() != "", "缺 filename")
need(isinstance(m.get("minSdk"), int) and m["minSdk"] == 29, "minSdk 必须为 29（实际 %r）" % m.get("minSdk"))
need(isinstance(m.get("unpackedBytes"), int) and m["unpackedBytes"] > 0, "unpackedBytes 必须 > 0")
need(isinstance(m.get("requiredFreeBytes"), int) and m["requiredFreeBytes"] > 0, "requiredFreeBytes 必须 > 0")
need(isinstance(m.get("notes"), list) and len(m["notes"]) > 0, "notes 必须是非空数组")

real_size = os.path.getsize(tarpath)
need(size == real_size, "清单 size %r != 载荷实际 %d" % (size, real_size))
h = hashlib.sha256()
with open(tarpath, "rb") as f:
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
real_sha = h.hexdigest()
need((sha or "").lower() == real_sha, "清单 sha256 %r != 载荷实际 %s" % (sha, real_sha))
need(m.get("requiredFreeBytes", 0) >= real_size, "requiredFreeBytes 必须 >= size")

if errs:
    print("清单校验失败：")
    for e in errs:
        print("  - " + e)
    sys.exit(1)
print("    清单字段强校验通过：schema=1 version=%s minSdk=29 size=%d sha256=%s… notes=%d 条"
      % (m["version"], m["size"], m["sha256"][:16], len(m["notes"])))
print("    清单 size/sha256 与载荷实测一致：%d / %s" % (real_size, real_sha))
PY

  cmp -s "$DIR/verify-manifest.json" "$MANIFEST" || die "拉到的清单与本地 manifest.json 字节不一致（服务根目录不对？）"
  info "    拉到的清单与本地 $MANIFEST 字节一致"

  info "==> [2/5] Range 断点续传（curl -r 0-99，App 续传需要 206）"
  out="$(curl -sS -m 15 -r 0-99 -o /dev/null -w '%{http_code} %{size_download}' "$url")" || die "curl Range 失败"
  rcode="${out%% *}"
  rn="${out##* }"
  info "    HTTP $rcode，收到 $rn 字节"
  [ "$rcode" = "206" ] || die "Range 请求返回 $rcode（期望 206）"
  [ "$rn" = "100" ] || die "Range 0-99 应收到 100 字节，实际 $rn"
  curl -fsS -m 15 -r 0-99 "$url" > "$DIR/verify-range.bin" || die "Range 响应体下载失败"
  rn="$(stat -c %s "$DIR/verify-range.bin")"
  [ "$rn" = "100" ] || die "Range 0-99 落盘应 100 字节，实际 $rn"
  # -D - 把响应头 dump 到 stdout；body 丢 /dev/null（避免 curl 自己创建头文件）
  hdr="$(curl -sS -m 15 -r 0-99 -D - -o /dev/null "$url")" || die "curl Range 响应头失败"
  cr="$(printf '%s\n' "$hdr" | grep -i '^Content-Range:' | tr -d '\r' | head -1 || true)"
  [ -n "$cr" ] || die "Range 响应缺 Content-Range 头"
  info "    $cr"
  case "$cr" in
    "Content-Range: bytes 0-99/$msize") : ;;
    *) die "Content-Range 不符：$cr（期望 bytes 0-99/$msize）" ;;
  esac
  # App 的 download() 续传真实请求形如 Range: bytes=<have>-（开放区间），这里也验一遍
  hdr="$(curl -sS -m 15 -r 1000- -D - -o /dev/null "$url")" || die "curl 开放区间 Range 失败"
  status="$(printf '%s\n' "$hdr" | head -1 | tr -d '\r')"
  cr="$(printf '%s\n' "$hdr" | grep -i '^Content-Range:' | tr -d '\r' | head -1 || true)"
  [ "$status" = "HTTP/1.1 206 Partial Content" ] || die "续传形态 HTTP 状态异常：$status"
  case "$cr" in
    "Content-Range: bytes 1000-$((msize - 1))/$msize") : ;;
    *) die "续传形态 Content-Range 不符：$cr" ;;
  esac
  info "    App 续传形态 Range: bytes=1000- → 206，$cr"

  info "==> [3/5] 全量 GET + sha256（模拟 App download() → verifyFile()）"
  dl="$DIR/verify-download.part"
  out="$(curl -sS -m 15 -I "$url")" || die "HEAD 失败"
  rcode="$(printf '%s\n' "$out" | head -1 | tr -d '\r')"
  info "    载荷响应状态行：$rcode"
  case "$rcode" in
    "HTTP/1.1 200 OK"|"HTTP/1.0 200 OK") : ;;
    *) die "载荷 HEAD 状态行异常：$rcode（期望 200 OK）" ;;
  esac
  curl -fsS -m 180 "$url" > "$dl" || die "全量下载失败"
  dsize="$(stat -c %s "$dl")"
  [ "$dsize" = "$msize" ] || die "下载大小 $dsize != 清单 size $msize"
  dsha="$(sha256sum "$dl" | awk '{print $1}')"
  [ "$dsha" = "$msha" ] || die "下载 sha256 $dsha != 清单 $msha"
  info "    全量 GET（HTTP 200）后实测：size=$dsize sha256=$dsha（与清单一致）"
  rm -f "$dl"

  info "==> [4/5] tar 内 dsh/package.json 版本证据（App verifyLayout 的版本比对）"
  tar -xzOf "$tar" "vendor-current/node_modules/@deepseek-ai/dsh/package.json" > "$DIR/verify-dsh-pkg.json" \
    || die "从 tar 中抽取 dsh/package.json 失败"
  pv="$(jget "$DIR/verify-dsh-pkg.json" version)"
  info "    tar 内 dsh version = $pv（清单 version = $mver）"
  [ "$pv" = "$mver" ] || die "tar 内 dsh 版本 $pv 与清单 $mver 不一致（App 会拒绝更新）"

  info "==> [5/5] tar 关键条目（与 RuntimeUpdater.verifyLayout/ENTRIES 对齐）"
  # tar -t 给目录加尾部 '/'，去掉后再精确匹配
  tar -tzf "$tar" | sed 's|/$||' > "$DIR/verify-tar-list.txt"
  missing=0
  for key in bin/node lib etc/tls server/start.js \
             vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js \
             container-bootstrap.sh scripts/container-run.sh; do
    if grep -Fxq "$key" "$DIR/verify-tar-list.txt"; then
      info "    [ok] $key"
    else
      info "    [缺失] $key"
      missing=1
    fi
  done
  [ "$missing" = 0 ] || die "tar 缺关键条目（见上）"

  info
  info "==> 全部通过 ✅"
  info "    清单 200 / Range 206（100B，Content-Range 就位）/ 全量 200 + sha256 一致"
  info "    tar 内版本 $pv == 清单 $mver；载荷 size=$msize sha256=$msha"
}

# ---------------------------------------------------------------- 执行
for action in "${ACTIONS[@]}"; do
  case "$action" in
    build|manifest|serve|stop|verify) "do_$action" ;;
    *) die "内部错误：未知动作 $action" ;;
  esac
done
