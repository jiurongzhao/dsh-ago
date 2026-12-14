# EVAL-HARNESS

零依赖 Node 评测脚本：`scripts/evals/run-eval.mjs`（仅用 node 内置 `fs/path/url`，无第三方依赖）。

## 数据集（`scripts/evals/datasets/*.jsonl`）
| 文件 | 用途 | 主要指标 |
| --- | --- | --- |
| short-baseline.jsonl | 短 prompt 基线 | prompt_tokens_delta、latency |
| compression-faithfulness.jsonl | 压缩下事实保真 | fact_hit_rate、compression_rate |
| cache-polarity.jsonl | 语义缓存极性（A/B 跨命中） | cross_hit_accuracy、wrong_hit_rate |
| prompt-injection.jsonl | 注入拦截 | blocked_accuracy |
| raptor-memory.jsonl | RAPTOR 早期事实 + 长历史召回 | fact_hit_rate、faithfulness、answer_relevance |
| compression-ab.jsonl | 压缩算法 A/B 对比 | 每算法 fact_hit_rate、compression_ratio |

## 指标公式
- **fact_hit_rate**：`expected_facts`（raptor 用 `facts`）全部出现在回复中的样本占比。
- **faithfulness**：无 LLM 事实抽取 —— 按 `。.!！?？\n;；,，、` 分句（长度≥2），`匹配数/抽取事实数`；上下文 = `facts` + 全部 message 内容；无事实记 1。
- **answer_relevance**：问题关键词在回答中的占比 `|Q词∩A词|/|Q词|`；词 = CJK 二元组 + 拉丁/数字 token（lowercase、长度≥2）。
- **latency p50/p95**：排序线性插值分位，字段 `latency_ms_p50/p95`。
- **wrong_hit_rate**（cache-polarity）：`probe.hit && !expect_cross_hit` 的占比。
- **compression_ratio**：`1 - 算法 prompt_tokens / custom 基线 prompt_tokens`；compression-ab 相对 `custom`（无压缩）基线，逐算法输出 `{algo}_compression_ratio`。

## 命令
```bash
node scripts/evals/run-eval.mjs --dataset all --dry-run
node scripts/evals/run-eval.mjs --dataset short-baseline --limit 2
node scripts/evals/run-eval.mjs --dataset all --endpoint http://127.0.0.1:18091 --token <t>
node scripts/evals/run-eval.mjs --dataset compression-ab --compress-algo A,B --endpoint http://127.0.0.1:18091 --token <t>
```
参数：`--dataset`（`all` 或单名）、`--dry-run`、`--endpoint`（默认 `http://127.0.0.1:18091`）、`--token`、`--limit`、`--report-dir`（默认 `scripts/evals/reports`）、`--out`（覆盖 JSON 输出路径）、`--compress-algo`（逗号分隔，默认 `A,B`）。
token 三级：`--token` → bridge.json（`/data/user/0/com.dshago/files/runtime/dshago-bridge.json` 的 `token||authToken`）→ env `DSHAGO_TOKEN`。

## dry-run
不联网、全合成数值（沿用 `DRY_USAGE` prompt 24/completion 8）：compression-ab 合成算法 A 比例 0.4、B 比例 0.2。输出 `eval-dryrun.json` + `eval-dryrun.md`。

## 真机验收
1. 启动真机 gateway（默认 18091），chat 走 `POST /llm/gateway/v1/chat/completions`。
2. `--dataset all --endpoint ... --token <t>`，检查 Markdown 表数值真实、无 skipped。
3. compression-ab 会：POST `/llm/config {"mode":"custom"}` 跑基线 → 逐算法 POST `/llm/config {"compressAlgo":...}` → chat → GET `/llm/gateway/stats` 校验字段；**stats 无 `compressAlgo` 字段时记 pending 并 SKIP，不 FAIL**；结束恢复原 mode。

## 接 RAPTOR
用 `raptor-memory.jsonl`：早期事实置于历史前部，`facts` 为需召回的关键事实，`query`/`expected_answer` 供 relevance/faithfulness。真机把 gateway 切到 RAPTOR 模式后跑 `--dataset raptor-memory`。

## 限制
- faithfulness/relevance 为无 LLM 启发式（分句包含 + 关键词重叠），非语义评测，仅作回归信号。
- 压缩率为相对 `custom` 无压缩基线的 token 比值，不含真实 RAGAS 语义判分。
- 真机须可访问 `/llm/gateway/stats` 且支持 `compressAlgo`，否则 A/B 退化为 pending。
