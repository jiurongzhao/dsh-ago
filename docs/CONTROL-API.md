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

## 本机 Unix socket（P0-1 第二步）

TCP 18091 上的 token 只能证明「调用方拿到过 bridge 文件」，证明不了 uid：同机任意 App 只要读到
token 就能调 `/v1/root-exec`。因此 App 侧另开一条本机 Unix socket：

- 名称：抽象命名空间 `@dshago-control`（Android 没有公开的文件系统命名空间服务端 API，
  `LocalServerSocket(String)` 只支持抽象命名空间；因此靠 `SO_PEERCRED` 而不是文件权限做门禁）；
- 连接时读 `SO_PEERCRED`，**只放行本 App uid 与 root**，其余直接关闭并记一条日志；
- 复用同一套 HTTP 解析与 `route()`，所以 `/v1/*`、`/status`、`/check`、`/apply` 都可用；
- bridge 文件多一个 `unix` 字段（`{"port":…,"token":…,"unix":"\u0000dshago-control"}`，
  前缀 `\0` 是 Linux 抽象 socket 在 Node/libuv 里的写法）；
- 该通道上的请求视为「已授权」：对端 uid 在 accept 时已校验（本 App 或 root），不再要求 token。

反代据此新增只读转发口：

```
GET  /__dshago/ctl/<path>   → 经 socketPath 转发到 App 的 <path>（不带 token）
POST /__dshago/ctl/<path>   → 同上，body 原样透传
```

- 有 `unix` 时走 socket（对端 uid 由 App 校验），**不携带 `X-DSHAGO-TOKEN`**；
- 没有 `unix` 时退回 TCP + token，行为与旧版一致；
- 该路由同样受上面的票据门禁保护；路径白名单只允许 `[A-Za-z0-9_-./]`。

验证：`server/test/control-unix.test.mjs`（假 App 的 HTTP-over-UDS 服务，7 条断言）。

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

## App 侧编译校验（无需 Android SDK）

改完 `app/` 下的 Kotlin 后，本机可以直接确认「能编过」，不必等 CI：

```bash
bash scripts/check-app-compile.sh      # 依赖见脚本头注释，全部来自 Maven Central
```

它会生成 `R` 的编译期桩（只覆盖源码用到的 8 个资源 ID），用 kotlinc 1.9.22 +
API 34 框架 jar 编译 `app/src/main/java/com/dshago/*.kt`，通过时打印 class 数。

> 2026-12-12 首次跑就抓到一处真错误：Kotlin 支持嵌套块注释，注释里写
> `/__dshago/*` 会开出第二个 `/*` 直到文件尾都不闭合，报「unclosed comment」。
> 现已把注释里的 `/*` 改成 `…`。
