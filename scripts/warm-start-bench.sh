#!/usr/bin/env bash
#
# warm-start-bench.sh — 量化「秒开」关键耗时
#
# 测量三项（见 docs/WARM-START.md）：
#   (a) node server/start.js 从进程启动到 8080 返回非 5xx 的耗时（冷/热各 RUNS 次取中位）
#   (b) dsh web 自身启动耗时（含插件加载，不含反代层）
#   (c) （需真机 App 侧配合，见 docs/WARM-START.md；本脚本只做 a/b）
#
# 用法：
#   在真机（root）上，runtime 已解压到 /data/local/tmp/dsh-ago 之后：
#     tsu -c "bash /data/local/tmp/dsh-ago/scripts/warm-start-bench.sh"
#   在仓库内（自测，glibc node）：
#     RUNTIME_DIR=/home/sfghhb/work/dsh-ago \
#       NODE=/tmp/glibc-rootfs/usr/bin/node \
#       bash scripts/warm-start-bench.sh
#
# 环境变量：
#   RUNTIME_DIR   runtime 根目录（含 bin/node|node、server/start.js、vendor-current）
#                 默认 /data/local/tmp/dsh-ago
#   NODE          node 二进制路径；默认自动探测 $RUNTIME_DIR/bin/node → node → PATH
#   RUNS          每轮次数（冷/热各 RUNS），默认 5
#   PORTS         用到的端口（7070/8080），默认 7070 8080
#   DROP_CACHES   冷启动前是否 echo 3 > /proc/sys/vm/drop_caches（root），默认 1
#
set -u

RUNTIME_DIR="${RUNTIME_DIR:-/data/local/tmp/dsh-ago}"
RUNS="${RUNS:-5}"
DROP_CACHES="${DROP_CACHES:-1}"

# ---- node 探测 ----
detect_node() {
  if [ -n "${NODE:-}" ] && [ -x "$NODE" ]; then echo "$NODE"; return; fi
  for c in "$RUNTIME_DIR/bin/node" "$RUNTIME_DIR/node"; do
    if [ -x "$c" ]; then echo "$c"; return; fi
  done
  if command -v node >/dev/null 2>&1; then command -v node; return; fi
  echo ""
}
NODE_BIN="$(detect_node)"
if [ -z "$NODE_BIN" ]; then
  echo "FATAL: 找不到 node 二进制（RUNTIME_DIR=$RUNTIME_DIR）" >&2
  exit 1
fi

START_JS="$RUNTIME_DIR/server/start.js"
DSH_BIN="$RUNTIME_DIR/vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js"
if [ ! -f "$START_JS" ]; then
  # 仓库内自测：server/start.js 在本脚本上一级
  START_JS="$(cd "$(dirname "$0")/.." && pwd)/server/start.js"
fi
if [ ! -f "$DSH_BIN" ]; then
  DSH_BIN="$(cd "$(dirname "$0")/.." && pwd)/vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js"
fi

echo "== warm-start-bench =="
echo "node      = $NODE_BIN ($("$NODE_BIN" --version 2>/dev/null || echo '?'))"
echo "runtime   = $RUNTIME_DIR"
echo "start.js  = $START_JS"
echo "dsh bin   = $DSH_BIN"
echo "runs      = $RUNS"

# ---- 探测工具：用 node 自己发 GET，返回 HTTP 状态码（连不上返回 000） ----
probe() { # probe <url> <timeout_ms>
  "$NODE_BIN" - "$1" "$2" <<'JS'
const url = process.argv[2];
const timeout = Number(process.argv[3] || 2000);
const http = require('http');
const req = http.get(url, (res) => {
  res.resume();
  console.log(res.statusCode);
  process.exit(0);
});
req.setTimeout(timeout, () => { req.destroy(); console.log(0); process.exit(0); });
req.on('error', () => { console.log(0); process.exit(0); });
JS
}

# ---- 等待某 URL 返回非 5xx（排除 0），返回耗时 ms（失败返回 -1）----
wait_ready() { # wait_ready <url> <timeout_ms> <start_epoch_ms>
  local url="$1" timeout="$2" start="$3"
  local now deadline
  deadline=$(( start + timeout ))
  while :; do
    code="$(probe "$url" 2000)"
    if [ "$code" != "0" ] && [ "$code" -lt 500 ]; then
      now=$(date +%s%3N)
      echo $(( now - start ))
      return 0
    fi
    now=$(date +%s%3N)
    [ "$now" -ge "$deadline" ] && { echo -1; return 0; }
    sleep 0.1
  done
}

# ---- 结束残留 start.js / dsh ----
kill_server() {
  pkill -f 'server/start.js' 2>/dev/null
  pkill -f 'lib/bin.js.*web' 2>/dev/null
  sleep 0.3
}

drop_caches() {
  [ "$DROP_CACHES" = "1" ] && echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true
}

# ---- 启动 node server/start.js，返回其 pid（失败返回空）----
start_proxy() { # start_proxy <logfile>
  local log="$1"
  DSH_VENDOR="$(dirname "$DSH_BIN")/.." DSH_ROOT="$RUNTIME_DIR" DSH_STATE="$RUNTIME_DIR" \
    DSH_HOME="$RUNTIME_DIR/.dsh" DSH_UPDATE_CHECK=off \
    nohup "$NODE_BIN" "$START_JS" --port 7070 --proxy-port 8080 >> "$log" 2>&1 &
  echo $!
}

# ---- 启动 dsh web（不含反代），返回其 pid ----
start_dshweb() { # start_dshweb <logfile>
  local log="$1"
  DSH_UPDATE_CHECK=off \
    nohup "$NODE_BIN" "$DSH_BIN" web --port 7070 --host 127.0.0.1 --no-open >> "$log" 2>&1 &
  echo $!
}

# ---- 一轮测量：start_fn + 就绪 url ----
measure_round() { # measure_round <label> <start_fn:proxy|dshweb> <url>
  local label="$1" fn="$2" url="$3"
  local samples=() ms pid log
  local i
  for i in $(seq 1 "$RUNS"); do
    log="/tmp/warm-start-$fn-$i.log"
    : > "$log"
    if [ "$label" = "cold" ]; then drop_caches; fi
    kill_server
    start_ms=$(date +%s%3N)
    pid=$("start_$fn" "$log")
    if [ -z "$pid" ]; then echo "$label $fn #$i: 启动失败"; continue; fi
    ms="$(wait_ready "$url" 30000 "$start_ms")"
    if [ "$ms" -lt 0 ]; then
      echo "$label $fn #$i: 30s 内未就绪（tail $log）"
      tail -5 "$log" 2>/dev/null | sed 's/^/    /'
    else
      echo "$label $fn #$i: ${ms}ms"
      samples+=("$ms")
    fi
    kill_server
  done
  if [ "${#samples[@]}" -gt 0 ]; then
    # 排序取中位
    sorted=$(printf '%s\n' "${samples[@]}" | sort -n)
    med=$(printf '%s\n' "${samples[@]}" | sort -n | awk 'NR==int(('"${#samples[@]}"'+1)/2){print $1}')
    echo ">>> $label $fn 中位: ${med}ms  (样本: $(printf '%s ' "${samples[@]}"))"
  else
    echo ">>> $label $fn: 无有效样本"
  fi
}

# ================= 执行 =================
echo ""
echo "== (a) node server/start.js → 8080 非 5xx =="
measure_round cold proxy "http://127.0.0.1:8080/"
measure_round hot  proxy "http://127.0.0.1:8080/"

echo ""
echo "== (b) dsh web 自身（7070 非 5xx，含插件加载）=="
measure_round cold dshweb "http://127.0.0.1:7070/"
measure_round hot  dshweb "http://127.0.0.1:7070/"

kill_server
echo ""
echo "== 完成 =="
