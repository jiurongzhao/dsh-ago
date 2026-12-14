# 本地推理加速：训练-free 投机解码 + KV 量化（spec2）

面向本地 Qwen3-1.7B-Instruct（非思考）的免训练推理加速，改动集中在
`app/src/main/java/com/dshago/LlmEngine.kt` 与 `UpdateControlServer.kt` 的 `/llm/config`，
通过给 llama-server 追加参数实现，默认开启、可一键回滚，不破坏启动 / 健康检查 / 看门狗。

## 追加的启动参数（`LlmEngine.buildServerArgs`）

| 开关（字段） | 默认 | llama-server 参数 | 作用 |
|---|---|---|---|
| `kvQuantEnabled` | `true` | `--cache-type-k q8_0 --cache-type-v q4_0` | KV cache 量化，省内存/显存，允许更长上下文 |
| `lookupEnabled` | `true` | `--lookup-cache-dynamic -4,2` | Prompt Lookup 投机解码（训练-free） |
| `ubatchSize` | `512` | `--ubatch-size 512` | micro-batch 上限（`0` 表示不加） |
| `threads` | `6` | `-t 6` | 线程数（沿用实测最优 `-t 6`） |

原有参数（`-c 1024/8192`、`-lm mmap/dio`、`--slot-save-path`、`--port`、`--host`）保持不变；
全部加速项为条件追加，关闭时完整回退到改动前基线。

## 原理

- **Prompt Lookup（投机解码）**：llama.cpp 官方实现（`common/ngram-cache.cpp`，后缀自动机）。
  从上下文里查「与当前生成后缀匹配的最长 n-gram」作为草稿，一次验证多个 token；无需小模型、
  无需训练，纯 CPU 友好。收益与「输出对输入的复用度」强相关：结构化输出 / JSON / 代码 / 工具调用
  收益高，开放文本（自由创作）收益低。
  - `--lookup-cache-dynamic`：从 prompt 上下文自建缓存、随生成更新，`EXPR=行数,ngram`；
    默认 `-4,2` = 最近 4 行、2-gram。**无需预生成缓存文件**，适合 App 内默认开启。
  - `--lookup-cache-static <file>`：预生成的静态缓存文件（本方案未默认使用，无文件时不加）。
- **KV 量化**：K 用 `q8_0`、V 用 `q4_0`，在 8GB/无 GPU 设备上主要收益是内存占用下降，
  间接允许更长上下文、减少 swap 抖动；对吞吐是次要收益。

## 回滚 / 关闭

通过控制面 `/llm/config` 热调（下次启动生效），或改代码里字段默认值：

```json
POST /llm/config
{ "kvQuantEnabled": false, "lookupEnabled": false, "ubatchSize": 0 }
```

响应体回显当前值（`kvQuantEnabled`/`lookupEnabled`/`lookupExpr`/`threads`/`ubatchSize`），
便于确认是否生效。字段校验：`lookupExpr` 须形如 `-?\d+,\d+`，`threads` 1..32，`ubatchSize >= 0`。

## 基准脚本（A/B）

```bash
node scripts/bench-local-infer.mjs --baseline    # KV 量化 + lookup 关闭的启动配置下跑
node scripts/bench-local-infer.mjs --optimized   # 开启的启动配置下跑
node scripts/bench-local-infer.mjs --url http://127.0.0.1:8080 --runs 3 --history-kb 3.6 --n-predict 256
```

直连 llama-server `/completion`（自带 `timings`），输出每次 wall / prefill tok/s / decode tok/s
与 prompt / predicted token 数，最后给加权平均。端口见 `filesDir/llm/llm-port.json` 或 `/llm/status`。
`--baseline`/`--optimized` 只改输出标签；真正的开关在启动参数里，故 A/B 要分别在两种启动配置下跑。

## 验收

`bash scripts/check-app-compile.sh`（离线 kotlinc）必须退出码 0。

## 已知风险（未做真机 A/B）

1. 吞吐提升是估算：lookup 收益取决于输出重复度，KV 量化收益主要在内存。
2. `--lookup-cache-dynamic` 的 EXPR 格式依据 llama-server 二进制字符串校验（`ngram n-min/n-max` 等），
   最终以真机 `llama-server --help` 为准；若格式不符，启动会失败并落入健康检查超时（看门狗可恢复）。
3. KV 量化 `q8_0/q4_0` 要求 head_dim 被 block 整除（Qwen3-1.7B head_dim=128，block 32 整除，应可用）；
   若真机报不整除警告需降级或关闭。
4. `--prio` 未默认启用：App uid 下 `setpriority` 返回 EPERM，实测只在 root 下生效。


## 真机二进制实测（2026-12-15）
- 设备 llama-server `--help` 不含 `--lookup-cache-dynamic`（该 flag 在当前编译版本不可用），因此 `lookupEnabled` 默认 **false**，默认只启用 KV 量化（`-ctk q8_0 -ctv q4_0`）+ `--ubatch-size 512` + `-t 6`；如需 Prompt Lookup 需先重编 llama.cpp。
