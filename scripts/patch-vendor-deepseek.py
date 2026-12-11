#!/usr/bin/env python3
"""DSH AGO: DeepSeek adapter 兼容补丁（在 runtime 的 vendor 副本上执行）。

修复：
1. system update 错位（flushSystemUpdates 遇到非 user 结尾时丢弃更新而不是 400）
2. 发送前强制 tool_use -> tool_result 紧邻（移动/合并消息）
3. 结尾孤儿 tool_use 用 is_error 的 tool_result 兜底
"""
import sys, pathlib

def patch_serialize(path: pathlib.Path) -> bool:
    s = path.read_text()
    orig = s
    # 1) system update 不再抛错
    s = s.replace(
        'if (messages.at(-1)?.role !== "user") return unsupported("system update without a preceding user or tool-result turn");',
        'if (messages.at(-1)?.role !== "user") { systemUpdates.length = 0; return; }',
    )
    # 2) tool_use 后强制 tool_result 紧邻
    anchor = '\tlet pending = /* @__PURE__ */ new Set();'
    helper = '''\t// DSH AGO: enforce immediate tool_result after every tool_use (Android tool latency).
\tfor (let i = 0; i < messages.length; i++) {
\t\tconst m = messages[i];
\t\tif (!m || m.role !== "assistant") continue;
\t\tconst ids = m.content.filter((b) => b.type === "tool_use").map((b) => b.id);
\t\tif (ids.length === 0) continue;
\t\tconst immediate = messages[i + 1];
\t\tif (immediate && immediate.role === "user" && immediate.content.some((b) => b.type === "tool_result" && ids.includes(b.tool_use_id))) continue;
\t\tlet j = -1;
\t\tfor (let k = i + 1; k < messages.length; k++) {
\t\t\tconst mm = messages[k];
\t\t\tif (mm && mm.role === "user" && mm.content.some((b) => b.type === "tool_result" && ids.includes(b.tool_use_id))) { j = k; break; }
\t\t}
\t\tif (j < 0) {
\t\t\tmessages.splice(i + 1, 0, { role: "user", content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "tool execution did not produce a result" }], is_error: true })) });
\t\t\tcontinue;
\t\t}
\t\tconst keep = [];
\t\tfor (let k = i + 1; k < j; k++) {
\t\t\tconst mid = messages[k];
\t\t\tif (mid && mid.role === "assistant") m.content.push(...mid.content);
\t\t\telse keep.push(mid);
\t\t}
\t\tconst result = messages[j];
\t\tmessages.splice(i + 1, j - i, result, ...keep);
\t}
'''
    if anchor in s and 'DSH AGO: enforce immediate tool_result' not in s:
        s = s.replace(anchor, helper + anchor, 1)
    # 3) 结尾孤儿 tool_use 兜底
    s = s.replace(
        'if (pending.size > 0) throw new LlmError("DeepSeek Messages history ends with unresolved tools", "INVALID_REQUEST");',
        'if (pending.size > 0) { messages.push({ role: "user", content: [...pending].map((id) => ({ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "tool execution did not produce a result" }], is_error: true })) }); pending.clear(); }',
    )
    if s != orig:
        path.write_text(s)
        return True
    return False

def main():
    vendor = pathlib.Path(sys.argv[1])
    adapter = vendor / 'node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js'
    if not adapter.is_file():
        print(f'patch-vendor: missing {adapter}', file=sys.stderr); return 1
    changed = patch_serialize(adapter)
    print(f'patch-vendor: {adapter} {"patched" if changed else "already patched"}')
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
