#!/usr/bin/env python3
"""撤销 patch-vendor-deepseek.py 对 DeepSeek adapter 的兼容补丁。"""
import sys, pathlib, re

def revert(path: pathlib.Path) -> bool:
    s = path.read_text(); orig = s
    s = s.replace('if (messages.at(-1)?.role !== "user") { systemUpdates.length = 0; return; }',
                  'if (messages.at(-1)?.role !== "user") return unsupported("system update without a preceding user or tool-result turn");')
    s = re.sub(r"\t// DSH AGO: enforce immediate tool_result after every tool_use \(Android tool latency\)\.\n.*?\n\t(?=let pending)", "\t", s, flags=re.S)
    s = s.replace('if (pending.size > 0) { messages.push({ role: "user", content: [...pending].map((id) => ({ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "tool execution did not produce a result" }], is_error: true })) }); pending.clear(); }',
                  'if (pending.size > 0) throw new LlmError("DeepSeek Messages history ends with unresolved tools", "INVALID_REQUEST");')
    # 去掉临时 wire dump
    s = re.sub(r"\n\t\t\ttry \{ \(await import\(\"node:fs\"\)\)\.writeFileSync\(\"/data/local/tmp/wire\.json\", JSON\.stringify\(body\)\); \} catch \{\}", "", s)
    if s != orig:
        path.write_text(s); return True
    return False

def main():
    vendor = pathlib.Path(sys.argv[1])
    adapter = vendor / 'node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js'
    if not adapter.is_file():
        print(f'revert-vendor: missing {adapter}', file=sys.stderr); return 1
    print('revert-vendor:', 'reverted' if revert(adapter) else 'nothing to revert')
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
