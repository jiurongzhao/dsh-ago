# 监督者协议（Supervisor Protocol）：云端深控本地模型

> 用户定调：**云端 API 是主脑，本地小模型是可被深度操控的执行体**。云端可改本地模型的
> 上下文/记忆/提示词/工具链/思维链/参数，并可远程启停与调用本地推理。
> 借鉴：MemGPT（外部记忆管理）、ReAct/工具调用循环、MCP（工具暴露形态）、
> SwiftSage（快慢分工）、AutoGen/CrewAI（多智能体编排）。

## 1. 机制

网关在每次云端请求里注入一个隐藏工具：

```
local_model_control(action, text?, prompt?, name?, value?, items?)
```

云端（DeepSeek）在对话中可以直接 `tool_calls` 调它；网关执行后把结果作为
`role:"tool"` 消息回填，再请求云端（最多 4 轮）——**云端完全掌控本地模型**。

### 可执行动作

| action | 作用 |
|---|---|
| `status` | 读本地模型状态（模型名/运行/rss/提示词/温度/maxTokens/记忆条数） |
| `set_system` | 改本地模型 system prompt（云端的"指令"） |
| `add_memory` / `set_memory` / `reset` | 增删本地记忆（上限 50 条，持久到网关状态） |
| `set_temperature` / `set_max_tokens` | 调本地采样参数 |
| `set_model` / `start_model` / `stop_model` | 换模型、远程启停本地推理 |
| `invoke` | **直接调用本地模型推理**，结果回给云端（云端把本地当工具用） |

## 2. 与共享上下文（SCP）的关系

- SCP 的**稳定前缀**里每轮带 `## 本地模型状态`（model/running/temperature/memory 条数），
  云端无需额外工具调用即可看到本地状态；
- 云端可通过 `set_system`/`add_memory` 改写这份状态，下一轮 SCP 包会体现变化；
- 控制调用本身计入 `/llm/gateway/stats` 的 `controlCalls`。

## 3. 安全

- 允许动作白名单（enum），未知 action 返回 error 而不执行；
- `set_model` 只接受 `^[A-Za-z0-9_.-]+\.gguf$`；
- 推理进程仍受内存守卫/cgroup/看门狗保护（8GB 上限）；
- 云端控制不绕过网关预算记账。

## 4. 手动入口（调试/脚本）

- `GET /llm/local/status`
- `POST /llm/local/control {"action":"set_temperature","value":0.7}`
- `POST /llm/local/control {"action":"invoke","prompt":"2+2=?"}`
