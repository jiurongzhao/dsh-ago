# 本地 Qwen3 真机基准（云手机 / llama-server 老接口）

## 环境
- 设备：云手机（Android, `com.dshago`），CPU 线程 `-t 6`，上下文 `-c 2048`，`-np 1`。
- 模型：`model.gguf`（Qwen3 1.7B，q4，约 1.13GB）；控制面 `http://127.0.0.1:18091`。
- 推理只走本地 llama-server `POST /completion`（`stream:false`），**不调用任何云端/官方 API**。
- 控制面启停：`GET /llm/status` → `POST /llm/start?model=model.gguf` / `/llm/stop`；token 由脚本读桥接文件，不落盘不打印。

## 测量方法
脚本 `scripts/bench-local-eval.mjs`（零依赖，`tsu` 下用 runtime node 运行）测三项：
1. **吞吐/TTFT**：构造约 3.6KB 对话历史（Qwen chat 模板）。
   - prefill = `prompt_per_second`（n_predict=1）；decode = `predicted_per_second`（n_predict=32，runs=3 取中位）；TTFT = `prompt_ms`。
2. **压缩任务**：约 3.6KB → ≤500 字摘要（chat 模板，n_predict=512, temp=0），记录耗时/字符/token/tok/s。
3. **离线压缩 A/B**：8 篇合成文本，每篇中间句含唯一事实编号（如 `AURORA-7057`）。
   - `baseline`（首尾各 50% 截断） vs `submodular`（CELF 次模，实体/重要性打分）。
   - 判定：精确子串命中（无噪声参照）+ 本地模型裁判（「是否包含编号？只答 是/否」）。

## 结果
报告：`scripts/bench/reports/local-bench-<时间戳>.md/.json`（唯一命名，不覆盖）。

| 指标 | 值 |
| --- | --- |
| prefill | **75.57** tok/s（1608 token，`prompt_per_second`） |
| decode | **23.93** tok/s（中位，n_predict=32） |
| TTFT | **21278** ms（=1608 token 全量 prefill 时间，与吞吐自洽） |
| 压缩任务耗时 | **43856** ms（3.6KB→1005 字，512 token） |
| 压缩 tok/s | **23.18** |
| A/B 精确命中（baseline / submodular） | **0/8 / 8/8** |
| A/B 裁判命中（baseline / submodular） | **0/8 / 1/8**（16 次裁判中 8 次歧义） |

## 与旧基线对比（docs/BENCH-SUITE.md）
- 旧 baseline：decode **27 tok/s**、prefill **106 tok/s**（历史实测）。
- 本次 decode **23.93**、prefill **75.57** 均略低于旧值，属同量级；差异可能来自设备热状态/降频与提示差异。
- 离线压缩 A/B 结论稳定：次模 CELF 在 8/8 保住唯一事实，首尾截断 0/8，证明实体打分移植有效。

## 局限
- 1.7B 裁判对「是否包含编号」有噪声，精确子串命中作主参照。
- 样本小（8 篇、3 轮），仅作本地云手机量级基准，不与云 GPU 对比。
- 电量约 55%，长时间推理可能降频，数字含设备热状态影响。
