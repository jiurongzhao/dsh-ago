#!/usr/bin/env bash
#
# apply-ultra-patch.sh — 给「staged runtime」里的官方 DeepSeek Messages adapter 打 `ultra` 推理档位补丁
#
# 为什么是补丁：用户定案走「官方 vendor 补丁」路径，不 fork adapter、不自造 UI：
#   DSH 层多出一个 reasoning effort `id=ultra` / `name=Ultra`（细粒度控制模式），
#   官方 UI 的模型选择器直接按 adapter 上报的 efforts 渲染，因此自动出现 "Ultra"；
#   选中后会话 `model/selection` 事件记录 reasoningEffort:"ultra"；
#   真正发往 provider 时映射成 `max`（provider 只认 low/high/max，无法更高）。
#
# 补丁落点（@deepseek-ai/dsh-llm-deepseek/lib/index.js）：
#   1. MAX_REASONING_EFFORT 常量后加 `const ULTRA_REASONING_EFFORT = brandString("ultra");`
#   2. REASONING_EFFORTS 数组末尾加 `{ id: ULTRA_REASONING_EFFORT, name: "Ultra",
#      description: "Fine-grained control mode for high-stakes tasks." }`（UI 文案来源）
#   3. 配置 union `reasoningEffort: z.union(["off","low","high","max"])` 加 "ultra"
#   4. defaultEffort 三目链补 ultra→ULTRA_REASONING_EFFORT
#   5. 请求校验数组 `["off","low","high","max"].includes(effort)` 加 "ultra"
#   6. 请求构造 `output_config: { effort }` → `{ effort: effort === "ultra" ? "max" : effort }`
#      （wire 只发 low/high/max）
#
# 只打 staged 副本（pack-runtime / release-runtime 的 staging 目录），**不要**直接跑在仓库的
# `vendor-current/` 上：那份要保持 pristine，`scripts/update-vendor.sh` 才不会把它当差异。
#
# 幂等：重复执行安全（已存在的落点跳过）；锚点找不到/不唯一 → 非零退出；打完 `node --check`。
#
# 用法：
#   scripts/apply-ultra-patch.sh <runtime-dir>
#     <runtime-dir> 可以是 staging 根（内含 vendor-current/），也可以是 vendor 根（内含 node_modules/）。
#
# 环境变量：
#   NODE   用于语法检查的 node（默认依次尝试 PATH 上的 node、/opt/node-current/bin/node、/opt/node/bin/node）
set -euo pipefail

usage() { awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"; }

TARGET="${1:-}"
case "$TARGET" in
  ''|-h|--help) usage; [ -z "$TARGET" ] && exit 2 || exit 0 ;;
esac
[ -d "$TARGET" ] || { echo "错误：目录不存在：$TARGET" >&2; exit 1; }

ADAPTER=""
for cand in \
  "$TARGET/vendor-current/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js" \
  "$TARGET/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js"; do
  if [ -f "$cand" ]; then ADAPTER="$cand"; break; fi
done
[ -n "$ADAPTER" ] || {
  echo "错误：在 $TARGET 下找不到 @deepseek-ai/dsh-llm-deepseek/lib/index.js（期望 <runtime>/vendor-current/node_modules/… 或 <vendor>/node_modules/…）" >&2
  exit 1
}

echo "==> apply-ultra-patch：$ADAPTER"

python3 - "$ADAPTER" <<'PY'
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as fh:
    src = fh.read()
orig = src
applied = []
skipped = []

T = "\t"

def sub(marker, old, new, label):
    """幂等替换：marker 已在文件中 → 跳过；否则 old 必须恰好出现一次。"""
    global src
    if marker in src:
        skipped.append(label)
        return
    n = src.count(old)
    if n != 1:
        raise SystemExit(f"ultra-patch：锚点失败（{label}）：期望 1 处，实际 {n} 处")
    src = src.replace(old, new, 1)
    applied.append(label)

# 1) 常量
sub(
    'const ULTRA_REASONING_EFFORT = brandString("ultra");',
    'const MAX_REASONING_EFFORT = brandString("max");\n',
    'const MAX_REASONING_EFFORT = brandString("max");\n'
    'const ULTRA_REASONING_EFFORT = brandString("ultra");\n',
    "常量 ULTRA_REASONING_EFFORT",
)

# 2) REASONING_EFFORTS 数组条目（UI 文案来源）
max_entry = (
    T + "{\n"
    + T + T + 'id: MAX_REASONING_EFFORT,\n'
    + T + T + 'name: "Max",\n'
    + T + T + 'description: "Reserve for the hardest quality-first tasks."\n'
    + T + "}\n];"
)
ultra_entry = (
    T + "{\n"
    + T + T + 'id: MAX_REASONING_EFFORT,\n'
    + T + T + 'name: "Max",\n'
    + T + T + 'description: "Reserve for the hardest quality-first tasks."\n'
    + T + "},\n"
    + T + "{\n"
    + T + T + "id: ULTRA_REASONING_EFFORT,\n"
    + T + T + 'name: "Ultra",\n'
    + T + T + 'description: "Fine-grained control mode for high-stakes tasks."\n'
    + T + "}\n];"
)
sub("id: ULTRA_REASONING_EFFORT", max_entry, ultra_entry, "REASONING_EFFORTS 增加 Ultra 条目")

# 3) 配置 union
conf_old = (
    T + "reasoningEffort: z.union([\n"
    + T + T + '"off",\n'
    + T + T + '"low",\n'
    + T + T + '"high",\n'
    + T + T + '"max"\n'
    + T + "]).volatile(),"
)
conf_new = (
    T + "reasoningEffort: z.union([\n"
    + T + T + '"off",\n'
    + T + T + '"low",\n'
    + T + T + '"high",\n'
    + T + T + '"max",\n'
    + T + T + '"ultra"\n'
    + T + "]).volatile(),"
)
sub('"ultra"\n' + T + "]).volatile(),", conf_old, conf_new, "config union 增加 ultra")

# 4) defaultEffort 三目链（ultra → ULTRA_REASONING_EFFORT）
chain_old = (
    'connection.defaults.reasoningEffort === "max" '
    "? MAX_REASONING_EFFORT : HIGH_REASONING_EFFORT"
)
chain_new = (
    'connection.defaults.reasoningEffort === "max" '
    "? MAX_REASONING_EFFORT : "
    'connection.defaults.reasoningEffort === "ultra" '
    "? ULTRA_REASONING_EFFORT : HIGH_REASONING_EFFORT"
)
sub("ULTRA_REASONING_EFFORT : HIGH_REASONING_EFFORT", chain_old, chain_new, "defaultEffort 三目链")

# 5) 请求校验数组
check_old = (
    T + "if (![\n"
    + T + T + '"off",\n'
    + T + T + '"low",\n'
    + T + T + '"high",\n'
    + T + T + '"max"\n'
    + T + "].includes(effort)"
)
check_new = (
    T + "if (![\n"
    + T + T + '"off",\n'
    + T + T + '"low",\n'
    + T + T + '"high",\n'
    + T + T + '"max",\n'
    + T + T + '"ultra"\n'
    + T + "].includes(effort)"
)
sub('"ultra"\n' + T + "].includes(effort)", check_old, check_new, "请求校验数组增加 ultra")

# 6) wire 映射：ultra → max
sub(
    'effort === "ultra" ? "max" : effort',
    '{ output_config: { effort } }',
    '{ output_config: { effort: effort === "ultra" ? "max" : effort } }',
    "wire 映射 ultra→max",
)

if src == orig:
    print("   已是最新（补丁全部在位，跳过写入）")
else:
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(src)
    print("   已写入：" + ", ".join(applied))
if skipped:
    print("   幂等跳过：" + ", ".join(skipped))
PY

# ---------------------------------------------------------------- 断言：三处关键补丁必须在
python3 - "$ADAPTER" <<'PY'
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as fh:
    src = fh.read()
T = "\t"
checks = [
    ("常量 ULTRA_REASONING_EFFORT", 'const ULTRA_REASONING_EFFORT = brandString("ultra");'),
    ("REASONING_EFFORTS 的 Ultra 条目（UI 文案）",
     'id: ULTRA_REASONING_EFFORT,\n' + T + T + 'name: "Ultra",\n'
     + T + T + 'description: "Fine-grained control mode for high-stakes tasks."'),
    ("reasoningEffort 配置 union 的 ultra",
     '"high",\n' + T + T + '"max",\n' + T + T + '"ultra"\n' + T + "]).volatile(),"),
    ("请求校验数组的 ultra",
     '"high",\n' + T + T + '"max",\n' + T + T + '"ultra"\n' + T + "].includes(effort)"),
    ("wire 映射 ultra→max",
     '{ output_config: { effort: effort === "ultra" ? "max" : effort } }'),
]
missing = [label for label, snippet in checks if snippet not in src]
if missing:
    print("错误：补丁断言失败，缺：" + "；".join(missing) + " → " + path, file=sys.stderr)
    raise SystemExit(1)
print("==> 断言通过：Ultra 条目 / 配置 union / 请求校验 / wire 映射 均在位")
PY

# ---------------------------------------------------------------- 语法检查
NODE_BIN="${NODE:-}"
if [ -z "$NODE_BIN" ]; then
  for cand in "$(command -v node 2>/dev/null || true)" /opt/node-current/bin/node /opt/node/bin/node; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then NODE_BIN="$cand"; break; fi
  done
fi
if [ -z "$NODE_BIN" ]; then
  echo "警告：未找到 node，跳过 node --check（补丁已写入并通过 grep 断言）" >&2
else
  if ! "$NODE_BIN" --check "$ADAPTER" >/dev/null 2>&1; then
    echo "错误：node --check 失败：$ADAPTER" >&2
    "$NODE_BIN" --check "$ADAPTER" || true
    exit 1
  fi
  echo "==> node --check 通过（$NODE_BIN）"
fi

echo "==> ultra 补丁就位：$ADAPTER"
