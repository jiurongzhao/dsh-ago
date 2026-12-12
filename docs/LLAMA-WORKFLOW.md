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

## 4. JSON Schema 约束（比手写 GBNF 更适合 DSH）

这份构建的 `llama-server` 支持：

- 服务级默认：`-j/--json-schema <schema>` 或 `--json-schema-file <file>`；
- **每请求覆盖**：`/completion` body 里带 `json_schema` 字段（实测生效，适合按工具动态换 schema）。

实测（同一模板、5 个工具调用 prompt）：

| 方式 | schema 合法率 |
|---|---|
| 无约束 | 0/5（输出散文） |
| 手写 GBNF（扁平、枚举工具名） | 5/5 |
| **JSON Schema（`enum` 工具名 + 固定参数）** | **5/5** |

注意：`/v1/chat/completions` 不识别 `grammar`/`json_schema`（传了返回空），必须走 `/completion` + 手工模板。

### 代价：约束解码慢约 30%

固定 5 个 prompt，按服务端 timings 归一：

| 方式 | decode tok/s |
|---|---|
| 无约束 | 30.4 |
| 加 JSON Schema | 21.4 |

（1.5B 小模型上 grammar 的逐 token 掩码开销占比高；schema 越复杂越慢。
用「枚举 + 扁平参数」的小 schema 可以少付这个税。）

**净收益判断**：小模型无约束时工具调用合法率接近 0，一次重试的成本远超 30%，
所以约束解码在工具调用路径上**净赚**；自由文本对话路径则不该开。

### 集成约定

1. provider 层用 `/completion` + Qwen 模板 + 每请求 `json_schema`；
2. schema 由 DSH 的工具定义**自动生成**（它们本来就是 JSON Schema），不手写 GBNF；
3. 每个工具的参数用 `oneOf` 绑定，避免「read_file 却带 cmd 参数」这类语义错配；
4. 输出再做一次语义校验（schema 合法 ≠ 参数正确），失败回退文本解释；
5. 已知边界：`ignore_eos=true` + schema 会 400，不要这么调。

## 5. oneOf 绑定（#184）与语义校验（#186）

工具定义 → JSON Schema 的生成器：`tools/llama/schema-gen.mjs`（单测 4/4）。
两档输出：`--mode oneof`（每个工具一个分支，`name` 用 `const`、参数只允许该工具的）、
`--mode flat`（旧做法：工具名 enum + 参数并集，用于对照）。

真机 10 个工具意图 prompt（同一模板、同一模型 Q4_K_M）：

| schema | 合法 JSON | 工具选对 | 参数不串 |
|---|---|---|---|
| flat | 10/10 | 4/10 | **1/10** |
| oneOf | 10/10 | 4/10 | **4/10** |

结论：oneOf 把「参数串到别的工具」从 9/10 降到 6/10，但**工具选择（4/10）受模型能力限制**，
约束解码管不了意图理解——这需要更好提示/示例，不是语法问题。

约束解码的开销（5 prompt 归一）：

| 方式 | decode tok/s |
|---|---|
| 无约束 | 30.2 |
| flat | 22.4 |
| oneOf | 23.1 |

oneOf 与 flat 成本相当（23.1 vs 22.4），但正确性更高 → 应选 oneOf。

### 语义校验（#186）

`schema` 保证形状合法，但「选了 read 却带 command」这类语义错配仍可能发生。
`tools/llama/validate-tool-call.mjs`（单测 6/6）做第二道闸：未知工具 / 跨工具参数 /
缺必填 / 类型 / 枚举，全部拒绝。CLI 返回码 1，可接进 provider 的重试或回退逻辑。

## 6. Wave 1 收束：小模型的真实边界

在 Wave 1 的四个实验里，把「约束解码能修什么、不能修什么」量清楚了：

| 实验 | 结果 | 结论 |
|---|---|---|
| few-shot（0/2 shot） | 工具选对 2–4/10 → 3/10 | 示例帮助很小 |
| 单工具参数填充（DSH 定工具，模型只填参数） | 参数可用 1/5 | 1.5B 的**语义能力**是瓶颈 |
| 自修复重试（把校验错误反馈再生成） | 1/5 → **3/5（+2）** | 重试是有效兜底 |
| schema 压缩（`--no-desc`） | 4764 B → **3325 B（−30%）** | 省 grammar 开销 |

### 结论（决定集成方式）

- **语法**：GBNF / JSON Schema 能保证 100% 合法 JSON（已有数据）；
- **语义**：工具选择与参数内容，1.5B 做不到稳定正确，约束解码无能为力；
- 所以 DSH 侧的正确形态是：**由 DSH 选工具、模型只填该工具的参数**，配 schema 约束 +
  校验失败一次自修复 + 仍失败则回退云端/人工。这也和不训练的决定一致。

## 7. 已完成项（Wave 1）

- #183 schema 自动生成（单测 4/4）
- #184 oneOf 绑定（参数不串 4/10 vs 1/10）
- #185 约束解码开销（23.1 vs 22.4 tok/s，成本可接受）
- #186 语义校验（单测 6/6）
- #187 失败回退（自修复 1/5→3/5，回退策略已定）
- #188 提示模板缓存（前缀缓存 712/729 命中）
- #189 schema 压缩（−30%）
- #190 few-shot 裁剪（收益小，默认不用示例）

## 8. 延迟分解（#180）

`GET /llm/bench?n=64` 会跑一次固定短生成，返回拆开的延迟：

```json
{"ok":true,"ttftMs":210,"promptMs":186,"decodeMs":853,"predictedN":36,
 "promptTokPerSec":144.9,"decodeTokPerSec":41.0,"model":"model.gguf"}
```

同一进程连续两次：

| 次数 | TTFT | prompt | decode | 说明 |
|---|---|---|---|---|
| 首次 | 210 ms | 186 ms (144.9 tok/s) | 41.0 tok/s | 冷前缀 |
| 二次 | **49 ms** | 26 ms | 41.4 tok/s | 命中前缀缓存 |

TTFT 的组成清晰可见：**prompt（可被缓存）+ 首 token（decode 速度的倒数）**。
这就是为什么 system prompt 稳定 + slot 复用能把首次 210 ms 压到 49 ms。
