# 验收清单：第三方 API（acme-gateway）接入与双线委托

> 目标：provider 注册后，把「agent 侧加强」「本地模型加强」委托给**指向该 API 的子智能体**，
> 我只做验收。以下为验收口径与已完成的前置验证。

## 0. Provider 配置（待用户在 Models 页创建，或 patch 后重启生效）

| 字段 | 值 |
|---|---|
| Provider ID | `acme-gateway` |
| 协议 | OpenAI Chat Completions |
| Base URL | `https://chat.duoyuanx.com/api/codex/v1` |
| API Key | `<REDACTED>`（密钥已脱敏） |
| 推荐模型 | `deepseek-v4-pro`、`deepseek-v4.1-flash`、`glm-5.4`、`kimi-k3` |

> 注：第三方 API Key 已脱敏为 `<REDACTED>`；实际配置时请向管理员获取，勿写入仓库。

## 1. 前置已验证（2026-12-14 13:4x，直连 curl）

| 验收项 | 结果 |
|---|---|
| `/v1/models` | ✅ 200，返回 30+ 模型（含 deepseek-v4-pro、glm-5.4、kimi-k3、qwen4-max…） |
| 非流式 chat | ✅ 200，content + reasoning_content 正常 |
| 流式 SSE | ✅ 200，`data:` 分块正常 |
| tool_calls（deepseek-v4-pro） | ✅ `bash {"cmd":"ls"}` |
| tool_calls（glm-5.4） | ✅ `bash` |
| tool_calls（kimi-k3） | ⚠️ 未触发（内容为空，需在正式任务中复测） |
| 错误模型 | ✅ 400 + 明确 error 文案 |
| 大 max_tokens（1500） | ✅ stop，usage 正常 |

## 2. 注册后的验收步骤（我执行）

1. `list_subagent_models` 出现 `acme-gateway`；
2. 用 `deepseek-v4-pro` 起一个健康子智能体（只回答，不写文件）验证链路；
3. 派发两个任务（agent 侧 / 本地模型侧），子智能体**必须报告模型标识**；
4. 核对：代码 diff 仅限各自写域、真机测试通过、文档已更新、`git status` 干净；
5. 汇总战报。

## 3. 子任务 A：agent 侧加强（验收口径）

- 交付：推理档位**自动切换**（按任务复杂度映射 instant/thinking/pro/deep-research）+ `/__dshago/mode` 可达的观测字段；
- 验收：真机调用接口返回预期档位；membrane 日志 profile 与档位一致；不破坏现有插件加载；
- 写域：`server/start.js`、`plugin/dshago-reasoning-modes/`、`control/` 相关文件。

## 4. 子任务 B：本地模型加强（验收口径）

- 交付：压缩提示工程与分块/预算调优（不改模型）；
- 验收：同一 3.6KB 历史，云端 prompt token 比当前 477 更低或持平且事实保真；单次压缩耗时下降；
- 写域：`app/src/main/java/com/dshago/LlmGateway.kt`（ContextEngine 部分）。
