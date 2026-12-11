# E/F 借鉴清单落地（Agent 架构/工具协议 + 记忆/上下文）

> 规则：不改官方 DSH vendor；全部落在 `server/` 壳层（Node），可用官方 `dsh headless`、`/api/session.*` 等扩展点。

## E. Agent 架构与工具协议

| # | 实现 | 证据 |
|---|---|---|
| 47 | `server/mcp-server.mjs` MCP stdio server（14 工具） | 设备 `tools/call dshago_metrics` 实时数据 |
| 48 | `server/acp-server.mjs` ACP（initialize/session/new/prompt/cancel），prompt→`dsh headless` | 设备握手成功；headless 需 provider key（与官方一致） |
| 49 | 控制面 schema+fixtures+CI 校验 | `scripts/check-control-api.mjs` |
| 50 | ReAct | DSH 官方内置 |
| 51 | `dshago_reflect`（Reflexion） | 失败/教训写记忆 + 下一步提示 |
| 52 | ⛔ Toolformer | 模型训练类，壳层不可实现 |
| 53 | ACI 错误信封 `{ok,error:{code,message,hint}}` | approval_required 实测带 hint |
| 54 | rootfast/proot 沙箱运行时 | 既有 e2e |
| 55 | `dshago_root_exec` 权限门（confirm=true） | 设备实测拒绝 |
| 56 | `server/workspace-snapshots.mjs`（snapshot/diff/restore） | 设备实测 snapshot/list |
| 57 | `server/repo-map.mjs` + MCP `repo_map` | 设备输出 131 文件地图 |
| 58 | ACP session 独立工作目录 `dsh-home/acp-sessions/<id>` | 代码路径 |
| 59 | DSH subagent 团队 | 内置 |
| 60 | MCP `dshago_eval` 冒烟评测 | 设备 4/4 pass（capabilities 193ms/metrics 12ms/memory/repo_map） |

## F. 记忆与上下文

| # | 实现 | 证据 |
|---|---|---|
| 61 | `server/memory-store.mjs` 分层 core/recall/archival | memory_stats |
| 62 | 长期记忆 put/search（sha 去重） | 设备实测 |
| 63 | 时序事实 facts.jsonl + memory_facts_* | 设备实测 version=0.3.42 |
| 64 | 哈希向量(256d 余弦)+BM25 双检索 | mode=vector 命中 |
| 65 | ⛔ prompt 缓存 | provider/DSH 请求层，壳层不可控（不 patch vendor 无法注入） |
| 66 | 查询缓存（规范化+60s TTL，写失效） | 第二次调用 cached:true |
| 67 | `dshago_compress` 预算截断+抽取摘要 | 单测/本地 |
| 68 | `/__dshago/session/markdown|export` + MCP 工具 | 设备 fake id 返回 session not found（链路通） |
| 69 | 抽取式摘要（句频打分） | dshago_compress summarize |
| 70 | token 估算 + 预算截断 | 同上 |

## 使用

```bash
# MCP（编辑器配置 command）
runtime/bin/node runtime/server/mcp-server.mjs
# ACP
runtime/bin/node runtime/server/acp-server.mjs   # 需要 provider key 才可执行 prompt
```
