# 子智能体任务书（指向 acme-gateway，模型 deepseek-v4-pro）

> 仅当 `list_subagent_models` 出现 `acme-gateway` 后执行；根 agent 只做验收，不改代码。

## 任务 A：agent 侧加强（推理档位自动切换 + 观测）

**目标**：在现有 dshago 插件体系上，增加「按任务复杂度自动选择推理档位」与可观测字段。

- 档位映射：短问答/简单工具 → `instant(low)`；一般编码 → `thinking(high)`；复杂/长链 → `pro(low? max)`；深度研究 → `deep-research(max)`。
- 判定信号（避免复杂模型）：消息长度、是否含代码/工具多步、连续失败次数、显式命令。
- 交付：
  1. `server/start.js` 增加 `GET /__dshago/mode/auto` 预览与 `POST /__dshago/mode/auto {"enabled":true}` 开关（写 `control/profile.json`，原子）；
  2. 自动判定逻辑（≤80 行，纯函数 + 日志）；
  3. 观测：`/__dshago/health` 返回 `{mode, autoEnabled, lastDecision, reason}`；
  4. 文档 `docs/AGENT-AUTO-MODE.md`。
- 约束：不改云 API 配置；不重启 DSH 之外的服务；单文件尽量小步提交；保留手动覆盖。
- 验收：curl 演示 4 档位判定；membrane 日志 profile 与档位一致；插件加载无 failed to import。

## 任务 B：本地模型加强（压缩提示 + 分块/预算调优）

**目标**：在 `LlmGateway.ContextEngine.localCompress` 上，降低云端 prompt token 与本地耗时，不改模型、不换模型。

- 现状：3.6KB 历史 → 云端 prompt 477、本地耗时 ~31s（Qwen3-1.7B 非思考）。
- 可动参数：per-chunk target 字数、chunk 大小（3000→1500/2000）、max_tokens、提示词模板（要点/事实/决策三段）、是否合并多块为一次调用。
- 交付：
  1. 改 `app/src/main/java/com/dshago/LlmGateway.kt` 的 `localCompress`；
  2. 增加 `docs/COMPRESS-TUNING.md` 记录前后参数；
  3. 编译通过（`scripts/check-app-compile.sh`）；
  4. 真机 A/B 数据（云端 prompt、耗时、事实保真）。
- 约束：不改 `model.gguf`；不改 APK 打包；不动网关其他模块。
- 验收：同一历史 prompt ≤477 且耗时 ≤31s 或（prompt −15% 且耗时 ≤35s）；早期事实不丢；无回归（短输入不压缩）。

## 共同纪律

1. 每项改动先 `git status` 确认干净，独立提交；写域不重叠；
2. 只在自己的写域内改动；遇到跨域需求，写进任务报告，不擅自改；
3. 报告必须包含：模型标识（provider/model）、改的文件列表、测试命令与结果、遗留问题。
