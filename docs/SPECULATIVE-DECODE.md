# 本地推理加速：免训练投机解码 + KV 量化（spec2）

面向本地 Qwen3-1.7B-Instruct（非思考）的免训练推理加速，改动集中在
`app/src/main/java/com/dshago/LlmEngine.kt` 与 `UpdateControlServer.kt` 的 `/llm/config`，
通过给 llama-server 追加参数实现，默认开启、可一键回滚，不破坏启动 / 健康检查 / 看门狗。

## 追加的启动参数（`LlmEngine.buildServerArgs`，目标形态）

| 开关（字段） | 默认 | llama-server 参数 | 作用 |
|---|---|---|---|
| `kvQuantEnabled` | `true` | `--cache-type-k q8_0 --cache-type-v q4_0` | KV cache 量化，省内存/显存，允许更长上下文 |
| `specType` | `"ngram-simple"` | `--spec-type ngram-simple` | 免训练 ngram 投机解码 |
| `ubatchSize` | `512` | `--ubatch-size 512` | micro-batch 上限（`0` 表示不加） |
| `threads` | `6` | `-t 6` | 线程数（沿用实测最优 `-t 6`） |

原有参数（`-c 1024/8192`、`-lm mmap/dio`、`--slot-save-path`、`--port`、`--host`）保持不变；
全部加速项为条件追加，关闭时完整回退到改动前基线。

## 原理

- **ngram 免训练投机解码**（`--spec-type ngram-simple`）：llama.cpp 从上下文里查「与当前生成
  后缀匹配的最长 n-gram」作为草稿，一次验证多个 token；无需小模型、无需训练，纯 CPU 友好。
  收益与「输出复用输入结构」强相关：结构化输出 / JSON / 代码 / 工具调用收益高，开放文本收益低。
  代码默认只追加 `--spec-type ngram-simple`（实测组合），不显式传 `--spec-ngram-simple-*`，
  依赖 llama.cpp 默认 `-size-n 12`/`-size-m 48`/`-min-hits 1`、草稿长度 `-spec-draft-n-max 3`；
  这些额外参数未在设备实测，暂不启用（如需调参须先真机验证）。
  - `--spec-type` 可选：`none,draft-simple,draft-eagle3,draft-mtp,draft-dflash,draft-dspark,
    draft-flash2,draft-lilicorr,ngram-simple,ngram-map-k,ngram-map-k4v,ngram-mod,ngram-cache`。
  - ⚠️ 旧 `--lookup-cache-dynamic/-static`（`-lcd/-lcs`）参数是**缓存文件路径 FNAME**，不是
    `-4,2` 这类表达式；已从启动参数中删除，统一走 `--spec-type ngram-*`。
    `lookupEnabled` 现为 `specType != "none"` 的兼容别名；`lookupExpr` deprecated（仅回显 +
    格式校验，不参与启动参数）。
- **KV 量化**：K 用 `q8_0`、V 用 `q4_0`，在 8GB/无 GPU 设备上主要收益是内存占用下降，
  间接允许更长上下文、减少 swap 抖动；对吞吐是次要收益。

## 真机实测（2026-12-15，设备 llama-server，Qwen3-1.7B，`-t 6 -c 8192 -np 1 -lm dio`）

- 结构化高重复基准（3.6KB 历史 / 1615 tok，`n_predict=256`，`scripts/bench-local-infer.mjs`）：
  解码 **23.5 → 46.5 tok/s（≈1.98×）**，prefill 不变（75.9 → 75.7）。服务器日志证据：
  `draft acceptance = 1.00000 (249 accepted / 249 generated), mean len = 42.50`。
- 真实工具调用提示（129 tok、4 个示例、`n_predict=200`）：解码 **31.7 → 55.8 tok/s（≈1.76×）**。
- 两条均 ≥1.5×：ngram 免训练路线在设备上首次实测通过，无需草稿模型、无需训练。
  注意高重复基准接受率 100% 是上限场景，真实收益落在 1.76× 一档。

## 回滚 / 关闭

通过控制面 `/llm/config` 热调（下次启动生效），或改代码里字段默认值：

```json
POST /llm/config
{ "kvQuantEnabled": false, "specType": "none", "ubatchSize": 0 }
```

响应体回显当前值（含 `specType`，`lookupEnabled` 回显 `specType != "none"`）。字段校验：
`specType` ∈ `{none, ngram-simple}`（其余 `--spec-type` 枚举暂不开放），`threads` 1..32，
`ubatchSize >= 0`；`lookupExpr` 仍校验 `-4,2` 格式（deprecated）。

## 基准脚本（A/B）

```bash
node scripts/bench-local-infer.mjs --baseline    # spec 关闭的启动配置下跑
node scripts/bench-local-infer.mjs --optimized   # 开启的启动配置下跑
node scripts/bench-local-infer.mjs --url http://127.0.0.1:8090 --runs 3 --history-kb 3.6 --n-predict 256
```

直连 llama-server `/completion`（自带 `timings`），输出每次 wall / prefill tok/s / decode tok/s
与 prompt / predicted token 数，最后给加权平均。端口见 `filesDir/llm/llm-port.json` 或 `/llm/status`。
`--baseline`/`--optimized` 只改输出标签；真正的开关在启动参数里，故 A/B 要分别在两种启动配置下跑。

## 验收

`bash scripts/check-app-compile.sh`（离线 kotlinc）必须退出码 0。

## 已知风险 / 遗留

1. ngram 收益取决于输出对输入的复用度：高重复结构化可达 ~2×（接受率 100%），
   开放文本 / 自由创作收益低（甚至略负，draft 验证浪费算力）。
2. `--spec-type` / `--spec-ngram-*-*` 参数名依赖 llama-server 版本；本设备二进制已确认存在，
   旧 `--draft*` / `--spec-ngram-size-*` 系列参数已移除（`--help` 标注 removed）。
3. KV 量化 `q8_0/q4_0` 要求 head_dim 被 block 整除（Qwen3-1.7B head_dim=128，block 32 整除，可用）。
4. `--prio` 未默认启用：App uid 下 `setpriority` 返回 EPERM，实测只在 root 下生效。
5. `lookupEnabled`/`lookupExpr` 为兼容字段：`lookupEnabled` ⇔ `specType != "none"`，
   `lookupExpr` deprecated（仅回显 + 格式校验，不再参与启动参数）；新配置一律用 `specType`。
