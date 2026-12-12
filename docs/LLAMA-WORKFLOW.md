# 本地小模型的「工作流层」优化（DSH agent 场景）

这一层不改模型、不改量化，只改**怎么调用**，收益往往比模型本身更大。

## 1. 前缀缓存：TTFT 20.6×

`llama-server --cache-idle-slots --slot-save-path <dir>`，同一 system prompt（729 tokens）连续两问：

| 请求 | cached_tokens | prompt eval | 耗时 |
|---|---|---|---|
| 第 1 次 | 0 | 729 | 4245.86 ms |
| 第 2 次 | 712/729 | 17 | **206.18 ms** |

DSH 每轮都带同一份 system prompt + 工具 schema，这个收益直接体现在对话手感上。

## 2. 语法约束工具调用：0/5 → 5/5

小模型直接生成工具调用 JSON，格式成功率很低；用 GBNF 约束解码可以把它变成「语法上不可能出错」。

复现（真机 `llama-server`，DeepSeek-R1-Distill-Qwen-1.5B Q4_K_M）：

| 方式 | 合法 JSON |
|---|---|
| `/v1/chat/completions` + 自然语言提示 | 2/5 |
| `/completion` + 手工 Qwen chat 模板，无语法 | **0/5** |
| `/completion` + 手工 Qwen chat 模板 + **GBNF 语法** | **5/5** |

关键点：

1. 该构建的 `/v1/chat/completions` **不识别** `grammar` 字段（传了会返回空）；
   要用原始 `/completion` 端点，模板自己拼：
   ```
   <|im_start|>system\n…<|im_end|>\n<|im_start|>user\n…<|im_end|>\n<|im_start|>assistant\n
   ```
2. 语法文件见 `tools/llama/dsh-tool.gbnf`：`arguments` 限制为一层扁平对象、
   值只允许 string/number/bool/null，并**枚举工具名**——小模型容易陷入
   「name/arguments 自引用」递归，收紧文法能直接消除这类退化。
3. 配合 `stop=["<|im_end|>"]`，避免生成模板外的内容。

参考：GCR（Grammar-Constrained Decoding）、Outlines、llama.cpp grammars。

## 3. 对接 DSH 的调用约定（建议）

- provider 用 `/completion` + 手工模板（而非 chat completions），并带 `grammar`；
- 每轮复用同一 slot（`--cache-idle-slots`），system prompt 前缀不变以命中缓存；
- 工具清单变化时清 slot / 换 grammar；
- 输出仍要过一遍 JSON schema 校验（语法合法 ≠ 语义正确），失败一次就回退到「文本解释 + 人工工具选择」。
