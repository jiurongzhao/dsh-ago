#!/usr/bin/env bash
# dsh-ago 一键真机基线（curl 版）—— 给 root 在真机/转发环境执行。
# 用法：
#   bash scripts/bench/bench-quick.sh [ENDPOINT] [TOKEN]
#   ENDPOINT 默认 http://127.0.0.1:18091
#   TOKEN    可选；缺省读 $DSHAGO_TOKEN，再回退 bridge 文件 files/runtime/dshago-bridge.json
set -u

ENDPOINT="${1:-http://127.0.0.1:18091}"
ENDPOINT="${ENDPOINT%/}"

# --- token 解析 ---
TOKEN="${2:-${DSHAGO_TOKEN:-}}"
if [ -z "$TOKEN" ] && [ -f files/runtime/dshago-bridge.json ]; then
  TOKEN="$(grep -o '"token"[^,}]*' files/runtime/dshago-bridge.json 2>/dev/null | head -1 | sed 's/.*"token"[^:]*:[^"]*"\([^"]*\)".*/\1/')"
fi

AUTH=()
if [ -n "$TOKEN" ]; then
  AUTH=(-H "X-DSHAGO-TOKEN: $TOKEN" -H "Authorization: Bearer $TOKEN")
fi

echo "== dsh-ago 一键真机基线 =="
echo "endpoint: $ENDPOINT  token: ${TOKEN:+(已设置)}"

# 1) 健康检查（无需 token）
echo; echo "[1/6] 健康检查 /healthz /readyz"
curl -s --max-time 5 "$ENDPOINT/healthz"; echo
curl -s --max-time 5 "$ENDPOINT/readyz"; echo

# 2) 本地模型端口（/llm/metrics JSON；无则说明本地未运行）
echo; echo "[2/6] 本地模型端口 /llm/metrics"
curl -s --max-time 5 "${AUTH[@]}" "$ENDPOINT/llm/metrics"; echo

# 3) 本地模型延迟分解（/llm/bench：prefill/decode tok/s）
#    说明：promptTokPerSec=prefill 吞吐, decodeTokPerSec=decode 吞吐, ttftMs=首 token 延迟
echo; echo "[3/6] 本地模型延迟分解 /llm/bench?prompt=...&n=64"
curl -s --max-time 60 "${AUTH[@]}" "$ENDPOINT/llm/bench?prompt=%E8%AF%B7%E7%94%A8%E4%B8%80%E5%8F%A5%E8%AF%9D%E8%A7%A3%E9%87%8A%E4%BB%80%E4%B9%88%E6%98%AF%E9%80%92%E5%BD%92&n=64"; echo

# 4) 网关统计（lastMode/lastModeReason/usedTokens/缓存命中）
echo; echo "[4/6] 网关统计 /llm/gateway/stats"
curl -s --max-time 5 "${AUTH[@]}" "$ENDPOINT/llm/gateway/stats"; echo

# 5) 短问答（走 /llm/gateway/v1/chat/completions，记录 usage.prompt_tokens 与 _routed）
echo; echo "[5/6] 短问答（OpenAI 兼容路径）"
curl -s --max-time 30 "${AUTH[@]}" -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"1+1 等于几？"}],"max_tokens":512,"temperature":0,"stream":false}' \
  "$ENDPOINT/llm/gateway/v1/chat/completions"; echo

# 6) 依次切 4 种压缩配置，各打一次长会话，看 prompt_tokens 变化（压缩率）
#    说明：custom=无压缩基线；lean/frugal=规则压缩；hybrid=本地1.7B压缩→云端
echo; echo "[6/6] 4 种压缩配置长会话（prompt_tokens 相对 custom 基线）"
LONG_MSG=$(printf '%s' '{"model":"deepseek-chat","messages":[
  {"role":"system","content":"你是资深 SRE，请结构化给出根因、影响面、处置与回滚。"},
  {"role":"user","content":"第1批监控：CPU 92%%、内存64GB、磁盘IO延迟11ms、丢包0.2%%、P99 210ms，请分析。"},
  {"role":"assistant","content":"第1批结论：疑似热点服务资源争用，建议限流扩容并回滚最近发布。"},
  {"role":"user","content":"第2批监控：CPU 94%%、内存66GB、磁盘IO延迟13ms、丢包0.4%%、P99 230ms，请分析。"},
  {"role":"assistant","content":"第2批结论：资源争用加剧，建议扩容并检查连接池。"},
  {"role":"user","content":"第3批监控：CPU 95%%、内存67GB、磁盘IO延迟15ms、丢包0.6%%、P99 250ms，请分析。"},
  {"role":"assistant","content":"第3批结论：疑似内存泄漏，建议 dump 分析并回滚。"},
  {"role":"user","content":"第4批监控：CPU 96%%、内存68GB、磁盘IO延迟17ms、丢包0.8%%、P99 270ms，请分析。"},
  {"role":"assistant","content":"第4批结论：趋势恶化，建议立即扩容与限流。"},
  {"role":"user","content":"第5批监控：CPU 97%%、内存69GB、磁盘IO延迟19ms、丢包1.0%%、P99 290ms，请分析。"},
  {"role":"assistant","content":"第5批结论：建议触发熔断并回滚最近两次发布。"},
  {"role":"user","content":"第6批监控：CPU 98%%、内存70GB、磁盘IO延迟21ms、丢包1.2%%、P99 310ms，请分析。"},
  {"role":"assistant","content":"第6批结论：资源接近耗尽，建议紧急扩容。"},
  {"role":"user","content":"第7批监控：CPU 99%%、内存71GB、磁盘IO延迟23ms、丢包1.4%%、P99 330ms，请分析。"},
  {"role":"assistant","content":"第7批结论：建议全量熔断并回滚。"},
  {"role":"user","content":"第8批监控：CPU 99%%、内存72GB、磁盘IO延迟25ms、丢包1.6%%、P99 350ms，请分析。"}
],"max_tokens":512,"temperature":0,"stream":false}')
for MODE in custom lean frugal hybrid; do
  curl -s --max-time 10 "${AUTH[@]}" -H "Content-Type: application/json" \
    -d "{\"mode\":\"$MODE\"}" "$ENDPOINT/llm/config" >/dev/null
  RES=$(curl -s --max-time 180 "${AUTH[@]}" -H "Content-Type: application/json" \
    -d "$LONG_MSG" "$ENDPOINT/llm/gateway/v1/chat/completions")
  PT=$(printf '%s' "$RES" | grep -o '"prompt_tokens":[0-9]*' | head -1 | grep -o '[0-9]*')
  ROUTED=$(printf '%s' "$RES" | grep -o '"_routed":"[^"]*"' | head -1 | sed 's/.*:"\(.*\)"/\1/')
  printf '  %-8s prompt_tokens=%-8s routed=%s\n' "$MODE" "${PT:-?}" "${ROUTED:-?}"
done

echo; echo "完成。若需完整表格与 JSON 报告，请改用：node scripts/bench/bench.mjs --suite all --endpoint $ENDPOINT"
