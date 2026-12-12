# 控制面 API（本机 127.0.0.1）

> 端口：`files/runtime/dshago-bridge.json` 的 `port`（当前 18091）；鉴权头 `X-DSHAGO-TOKEN: <token>`。
> 反代 8080 亦转发 `/__dshago/*`（浏览器同源，无需自定义头）。旧路径保持兼容，新路径 `/v1/*`。

## 反代侧 `/__dshago/*` 的票据鉴权（P0-1）

`/__dshago/*` 是同源路由，但 HTTP 层分不出「页面」和「同机其它进程」：任意本机 App 都能读
`bridge.json` 拿到控制令牌，再打 `/v1/root-exec` 拿 root。因此反代加了一道票据门禁：

- App 启动时生成一次性票据（`ControlTicket.kt`），以 `--control-ticket` 传给 `server/start.js`；
- 票据同时拼进 WebView 的 URL（`?ctrl=…`），页面插件把它放进 `X-Dshago-Ctrl` 请求头；
- 反代对除 `/__dshago/metrics` 外的所有 `/__dshago/*` 做常量时间比较，失败返回 **401**；
- 未传 `--control-ticket` 时门禁关闭（打印一条告警），保持旧行为 —— 所以它可以单独上线。

验证：`server/test/control-gate.test.mjs`（真起 start.js，8 条断言）。

## 通用约定

- 响应 JSON，`Content-Type: application/json`；
- 成功：`{"ok":true,...}`；失败：`{"ok":false,"error":"<中文消息>"}`；
- 控制面版本：`GET /v1/capabilities` → `control_version`；客户端应据此做能力降级。

## 端点

| 方法/路径 | 说明 |
|---|---|
| `GET /status` | 运行状态（版本、路径、进程、端口等） |
| `POST /check` | 触发更新检查 |
| `GET/POST /__dshago/mode`（start.js，走 8080） | 四档读取/设置 `{tier}`（写 `control/profile.json`，热生效） |
| `GET /v1/capabilities` | 控制面版本 + `features` + `paths` + `endpoints` |
| `GET /linux-probe` | rootfast/proot 探测：Alpine 版本、node、PWD（rootfast 时 `PWD=/`） |
| `GET /linux-bench` | Linux 侧基准 |
| `GET /apk-check` | GitHub Release 检查（不下载），含残片守卫 |
| `POST /v1/token/rotate` | 轮换控制面 token（旧 token 立即失效，bridge 原子重写） |
| `GET /v1/apk-check?url=<release-api>` | 自定义 API 检查（测试/镜像） |
| `GET /v1/apk-download?url=&name=&size=` | 下载到 cache/apk-update（测试/镜像，不安装），返回 size+sha256 |
| `GET /__dshago/bridge.json` | 端口/token（反代） |

## /v1/capabilities 示例

```json
{
  "ok": true, "schema": 1, "control_version": 1, "app_version": "0.3.30",
  "features": {
    "engine_upgrade": true, "engine_transactional": true, "rootfast": true,
    "membrane": true, "apk_update": true, "deep_tier": true
  },
  "paths": {"runtime": ".../files/runtime", "dsh_home": ".../files/dsh-home", "linux": ".../files/linux"},
  "endpoints": ["/status","/check","/tier","/v1/capabilities","/linux-probe","/linux-bench","/apk-check","/bridge.json"]
}
```

## 错误码约定（建议）

| code | 含义 |
|---|---|
| `unauthorized` | token 缺失/错误（401） |
| `method_not_allowed` | 方法不支持（405） |
| `not_supported` | 当前包/环境不支持（capabilities=false） |
| `internal` | 服务端异常（500） |
