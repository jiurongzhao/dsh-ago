#!/usr/bin/env bash
# tool.bash — L0 示例实现（shell 参考版）。
# 语义：包 sandbox-exec（若可用）或直接 sh -c 执行一条命令。
# 与 runtime 内置 handler `control/operator-runtime.mjs#tool.bash` 等价。
#
# 输入（stdin 或 $1，JSON 或裸字符串）：
#   {"command":"echo hi","timeoutMs":5000}    或    echo hi
# 输出（stdout，JSON）：
#   {"ok":true,"exitCode":0,"stdout":"hi","stderr":""}
set -u
raw="${1:-}"
if [ -z "$raw" ]; then raw="$(cat)"; fi

# 用 node 解析 command（优先 JSON.command，否则当裸命令）
command="$(printf '%s' "$raw" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  try{const j=JSON.parse(s||"null");process.stdout.write(typeof j==="string"?j:(j&&j.command)||"")}
  catch(e){process.stdout.write(s.trim())}
})')"

if [ -z "$command" ]; then
  printf '{"ok":false,"exitCode":1,"stdout":"","stderr":"empty command"}\n'
  exit 1
fi

if command -v sandbox-exec >/dev/null 2>&1; then
  out="$(sandbox-exec -p '(version 1) (allow default)' sh -c "$command" 2>&1)"; code=$?
else
  out="$(sh -c "$command" 2>&1)"; code=$?
fi

printf '{"ok":%s,"exitCode":%s,"stdout":%s,"stderr":""}\n' \
  "$([ "$code" -eq 0 ] && echo true || echo false)" \
  "$code" \
  "$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s.replace(/\n$/,""))))')"
