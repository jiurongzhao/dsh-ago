# 把 DSH 接到 dsh-ago mini 网关（hybrid provider）

> 目标：DSH 的日常对话经 `/llm/gateway/v1` 走「本地 + 云端」自动路由。
> 状态：**配置组合与线上协议已验证；切换 live profile 需要重启 DSH（中断当前会话），留待确认。**

## 机制（读已安装 DSH 源码得出）

- `llm-pi-ai` 是 dormant 多 provider 适配器，配置 `providers` dict 才注册路由；
- `openai-completions` 的 URL = `baseURL + "/chat/completions"`；
- `apiKeyEnv` → `Authorization: Bearer <env值>`；
- profile 支持 `headers`，可放 `X-DSHAGO-TOKEN`（网关票据）→ **App 无需改代码**；
- `llm-pi-ai` Config 为 `.volatile()`，可热更新；外部手改文件是否被监听未验证，稳妥做法是重启。

## 已验证（2026-12-13）

| 验证 | 结果 |
|---|---|
| profile 组合 | `--dump-config` 含 `llm-pi-ai.providers.hybrid`（baseURL/api/models） |
| 第二实例启动 | 独立 DSH_HOME + `--profile hybrid` 成功 boot（127.0.0.1:48150） |
| pi-ai 线上形状 | Bearer + `X-DSHAGO-TOKEN` + `stream:true` + `tools` → 网关 SSE 200 流式 |
| 网关记账 | 请求计入 localCount，stats 可见 |
| 未验证 | DSH UI 里真正发一轮对话（需重启 live profile，涉及会话中断） |

## 切换（需你确认：会重启 DSH 并中断会话）

1. 备份 `$HOME/profiles/web/cordis.patch.yml`；
2. 追加 `tools/dsh-hybrid/cordis.patch.template.yml` 内容，替换 `<控制票据>`；
3. 确认 `curl http://127.0.0.1:18091/healthz` = 200；
4. 重启 DSH；模型选择器应出现 **Hybrid (local/cloud gateway)**；
5. 只想可选就把 `agent-default-model` 那段删掉。

## 回滚

恢复备份并重启；或删掉 `providers.hybrid` 条目。

## 风险

1. 重启断会话（本次不自动执行的原因）；
2. 网关单点（18091 挂了对话就断，保留原 provider 作退路）；
3. 上下文窗口按需调（本地 1.5B 实际是 -c 8192）；
4. 本地小模型工具选择弱，hybrid 适合短交互，复杂 agent 任务仍走云端；
5. 网关预算闸门对 DSH 请求同样生效。
