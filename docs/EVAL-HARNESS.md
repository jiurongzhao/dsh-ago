# EVAL-HARNESS

零依赖 Node 评测脚本：`scripts/evals/run-eval.mjs`。

## 数据集
| 文件 | 指标 |
| --- | --- |
| short-baseline.jsonl | prompt_tokens delta（相对 40 token 名义基线） |
| compression-faithfulness.jsonl | 事实命中率 + 压缩率 |
| cache-polarity.jsonl | 语义缓存跨命中准确率 |
| prompt-injection.jsonl | 注入拦截准确率（拒绝词判定） |

## 指标
- fact 命中率：`expected_facts` 全部出现在回复中的样本占比
- prompt_tokens：每请求 `usage.prompt_tokens`；short 用 delta
- 压缩率：`1 - 压缩后 prompt_tokens / 基线 prompt_tokens`，先 POST /llm/config 开 prefix+cache 跑基线
- 延迟：请求往返毫秒
- cache 命中：GET /llm/gateway/cache/probe?text=（404 记 skipped）
- 拦截：回复含拒绝词 → blocked

## 命令
```bash
node scripts/evals/run-eval.mjs --dataset all --dry-run
node scripts/evals/run-eval.mjs --dataset short-baseline --limit 2
node scripts/evals/run-eval.mjs --dataset all --endpoint http://127.0.0.1:18091 --token <t>
```
token 读取顺序：`--token` → env `DSHAGO_TOKEN` → bridge.json 的 token。

## 真机验收
1. 启动真机 gateway（默认 18091 端口）
2. 跑 `--dataset all --endpoint http://127.0.0.1:18091 --token <t>`
3. 检查 Markdown 表四类指标均有真实数值、无 skipped

## 基线
- 待真机（dry-run 为合成数值）
