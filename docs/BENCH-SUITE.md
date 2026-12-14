# BENCH-SUITE（统一基准套件）

可复跑的网关/本地模型/端到端基准，配合评测底座（`scripts/evals/run-eval.mjs`，见 `docs/EVAL-HARNESS.md`）使用。

## 文件
| 文件 | 作用 |
| --- | --- |
| `scripts/bench/bench.mjs` | 零依赖 Node 主脚本，真机 / `--dry-run` 双模式 |
| `scripts/bench/bench-quick.sh` | 一键真机基线（curl 版），给 root 执行 |
| `scripts/bench/reports/` | 输出 JSON + Markdown 报告 |

## 指标定义
| 指标 | 定义 | 来源 |
| --- | --- | --- |
| prefill tok/s | 本地 prefill 吞吐 | llama `/completion` `timings.prompt_per_second` |
| decode tok/s | 本地 decode 吞吐 | `timings.predicted_per_second` |
| TTFT | 首 token 延迟 | `timings.prompt_ms`（短提示） |
| prompt_tokens | 发往上游的 prompt token 数 | 网关响应 `usage.prompt_tokens` |
| 压缩率 | `1 − 该模式 prompt_tokens ÷ custom 基线 prompt_tokens` | 计算值 |
| `_routed` | 实际路由（local/cloud/fallback/cache） | 响应附加字段 |
| 延迟 | 请求往返毫秒（单轮非流式） | `Date.now()` 差值 |

## 命令
```bash
# 离线自检（确定性假数据，不联网）
node scripts/bench/bench.mjs --suite all --dry-run

# 真机全量（gateway + local）
node scripts/bench/bench.mjs --suite all --endpoint http://127.0.0.1:18091 --token <T>

# 单套件
node scripts/bench/bench.mjs --suite gateway --token <T>
node scripts/bench/bench.mjs --suite local   --local-port 18092   # 本地未运行则 skipped

# 一键 curl 基线（root）
bash scripts/bench/bench-quick.sh http://127.0.0.1:18091 <T>
```
token 优先级：`--token` → env `DSHAGO_TOKEN` → bridge 文件（`files/runtime/dshago-bridge.json` 等）→ HTTP 反代 `GET /__dshago/bridge.json`。

## 覆盖范围
- **gateway 套件**：长会话（约 3.2KB / 8 轮）+ 短会话，各测 4 种压缩配置
  `custom`（无压缩基线）/ `lean` / `frugal` / `hybrid`，经 `POST /llm/config {"mode":...}` 切换，
  请求走 `/llm/gateway/v1/chat/completions`，记录 `prompt_tokens`、延迟、`_routed`、`lastModeReason`，
  结束时恢复原始模式。
- **local 套件**：端口取 `/llm/metrics`（或 `--local-port`），对 llama-server 打 `/completion`
  （短提示 `n_predict=64` 测 tok/s；约 3.2KB 长文本 `n_predict=1` 测压缩 prefill 耗时），不可达记 `skipped`。

## 真机执行顺序
1. `bash scripts/bench/bench-quick.sh` 探活 + 读端口，确认网关与本地就绪。
2. 需要 hybrid 时先 `POST /llm/start?model=qwen3-1.7b-instruct-q4_k_xl.gguf` 预热本地。
3. `node scripts/bench/bench.mjs --suite all --token <T>`，核对报告无 skipped。
4. 切 `POST /llm/config {"mode":"auto"}` 还原自动策略（如需要）。

## 与评测底座配合
先跑本套件校准压缩/延迟/路由基线（尤其 hybrid 的本地压缩耗时与 4 模式压缩率），
再按阈值跑评测底座：`node scripts/evals/run-eval.mjs --dataset all --endpoint <E> --token <T>`。
评测底座负责事实命中率/注入拦截等质量口径，本套件负责性能口径（吞吐、延迟、压缩率、路由）。

## 历史基线
- **待真机**（当前 dry-run 为合成数值：custom 2159 tok / lean 1101 / frugal 1206 / hybrid 477，
  本地 prefill ≈110 tok/s、decode ≈25 tok/s，仅作表格样式示例，不可作验收依据）。
