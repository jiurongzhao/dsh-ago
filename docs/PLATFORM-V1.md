# 平台化 v1 控制面（PLATFORM-V1）

> 位置：`server/start.js`（反代 8080）。版本化路由 + capabilities 发现 + 统一错误。
> 这是**新增**层，旧 `/__dshago/*` 路由不改名/不删除/不迁移。

## v1 路由表
| 方法 | 路径 | 说明 |
|---|---|---|
| GET/HEAD | `/__dshago/v1/capabilities` | 能力发现 + app 版本 |
| GET/HEAD | `/__dshago/v1/health` | 复用旧 health（观测） |
| GET/HEAD | `/__dshago/v1/mode` | 复用旧 mode GET（只读档位） |
| 其他 | `/__dshago/v1/*` | 404 `route-not-found` |

> **票据门禁**：v1 全路径走现有控制票据（`isControlPath` 以 `/__dshago/` 前缀匹配）。
> 与旧 `/__dshago/health`、`/__dshago/metrics` 精确豁免不同，v1 **不豁免**，默认受控。

## capabilities 示例
```json
{
  "ok": true,
  "apiVersion": "v1",
  "app": { "version": "0.3.45", "runtime": "v24.22.3" },
  "capabilities": {
    "mode": true, "linux": true, "health": true, "tier": true,
    "operator": true, "flags": true, "bridges": true,
    "pluginInstall": true,
    "endpoints": ["/__dshago/v1/capabilities", "/__dshago/v1/health", "/__dshago/v1/mode"]
  }
}
```

## 统一错误结构
```json
{ "ok": false, "error": { "code": "route-not-found", "message": "unknown v1 route: /__dshago/v1/x" } }
```

| code | HTTP | 触发 |
|---|---|---|
| `route-not-found` | 404 | 未知 `/__dshago/v1/*` |
| `method-not-allowed` | 405 | 非 GET/HEAD |
| `bad-request` | 400 | 保留（当前只读路由暂不触发） |

## 旧路由别名兼容策略
- 旧路径（`/__dshago/mode`、`/__dshago/health`、`/__dshago/linux`、
  `/__dshago/tier`、`/__dshago/operator`、`/__dshago/flags`、`/__dshago/bridge*`）**全部保留**。
- v1 仅新增 `/__dshago/v1/*`，并**在上游代理分支前拦截**，保证 JSON 错误不被透传。
- 客户端按 `capabilities.endpoints` 做能力降级，旧客户端行为不变。

## 插件 SDK 入口
- `plugin-sdk/manifest.schema.json` — 插件 manifest schema。
- `plugin-sdk/validate.mjs` — 零依赖校验器。
- `plugin-sdk/mock-host.mjs` — 单测 mock host。
- `plugin-sdk/examples/hello-plugin/` — 示例插件。

## curl 验证（需票据）
```bash
T="<control-ticket>"
curl -s -H "X-DSH-Control-Ticket: $T" "http://127.0.0.1:8080/__dshago/v1/capabilities"
curl -s -H "X-DSH-Control-Ticket: $T" "http://127.0.0.1:8080/__dshago/v1/health"
curl -s -H "X-DSH-Control-Ticket: $T" "http://127.0.0.1:8080/__dshago/v1/mode"
```

## 与 docs/PLUGIN-BUNDLES.md 的关系
- 本文定义**控制面路由契约**（运行时 HTTP 面）；`PLUGIN-BUNDLES.md` 定义
  **插件打包/安装/分发**（bundle 生命周期）。
- 二者通过插件 manifest 的 `capabilities` 字段对齐：控制面声明平台能力，
  bundle 声明插件所需能力。

## CaMeL capability 词表映射注释
CaMeL 隔离膜（`control/capability-policy.json`）的运行时类别是
`fs.read` / `fs.write` / `exec` / `net` / `mem.write`。插件 SDK 的
`capabilities` 是**面向插件的声明式词表**，二者交集如下，其余为平台扩展：

| SDK capability | CaMeL 类别 |
|---|---|
| `exec` | `exec` |
| `memory.write` | `mem.write` |
| `memory.read` | —（CaMeL 无只读内存类别） |
| `mode.read`/`mode.write`/`tool.register`/`ui.settings`/`stats.read` | —（控制面/平台能力，非隔离膜） |
