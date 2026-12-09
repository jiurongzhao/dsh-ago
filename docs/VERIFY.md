# 离线验证：server/ 链路真跑（2026-12-09，改用 DSH 官方内置终端后重跑）

> 适用范围：`server/start.js` 的反向代理链路（dsh 子进程 + token 捕获/补齐 + 转发），
> **不再包含 HTML 注入、`/__dsh/*` 静态资源与自研 PTY（8081）**。
> 口径：本机（Android 10 / arm64 / root）Node **v26.14.0**（`/opt/node26/bin/node`）实测；
> 离线部分用假上游（`server/test/fake-vendor/lib/bin.js`）模拟 `dsh web`，
> 端到端部分用真实 vendor（`vendor-current/node_modules/@deepseek-ai/dsh` = `0.2.3-alpha.4`）。

## 本轮实现变更（自研注入终端 → 官方内置终端）

- `server/start.js` 删除了：HTML 注入（`window.__TERM_TOKEN__` + xterm 资源 + `panel.js`）、
  `/__dsh/*` 本地静态服务、整个 PTY WebSocket 服务（8081）、`TERM_TOKEN`、
  `node-pty`/`ws` 的 `require`。
- 保留：dsh 子进程管理、token 捕获与「无 `dsh-auth-*` cookie 时按需补齐」、
  反代转发、**WebSocket 升级转发**（官方终端面板走 dsh 自身的 WS，经反代透传）。
- 删除文件：`server/panel.js`、`server/static/`（xterm.js/webgl.js/fit.js/xterm.css/README.md）、
  `server/test/term-bench.mjs`。
- 终端能力改由 dsh 官方插件提供，已在 `vendor-current` 核实：
  `dsh-terminal`、`dsh-terminal-bash`、`dsh-terminal-panel`、`dsh-client-ui-sidebar-terminal`、
  `dsh-tool-terminal`、`dsh-api-terminal-controller`（均 `0.2.3-alpha.4`），并在
  `@deepseek-ai/dsh-web-app/cordis.patch.yml` 的 `terminal-controller` / `ui-sidebar-terminal` 条目中默认启用。

## 一、离线冒烟：11/11 通过

命令（隔离端口，可在与本地服务共存的情况下跑）：

```bash
cd server
SMOKE_PROXY_PORT=18080 SMOKE_TERM_PORT=18081 SMOKE_DSH_PORT=17070 \
  /opt/node26/bin/node test/smoke.mjs
```

| # | 断言 | 结果 |
|---|---|---|
| 1 | 反代端口（18080）就绪 | PASS |
| 2 | `GET /` → 200 且 `content-type: text/html` | PASS |
| 3 | 页面含官方 `window.__DSH_BOOT__` 引导载荷 | PASS |
| 4 | 页面响应体与上游**逐字节一致**（未被改写） | PASS |
| 5 | 页面不含自研注入标记（`__TERM_TOKEN__` / `/__dsh/` / `__TERM_OPTIONS__` / `xterm.css`） | PASS |
| 6 | 普通请求 `/api/ping` 被转发 | PASS |
| 7 | 旧注入路径 `/__dsh/panel.js`、`/__dsh/xterm.js` → 404（本地不再提供服务） | PASS |
| 8 | 上游裸访问 `/auth-probe`（无 token）→ 401 | PASS |
| 9 | 经反代访问（无 cookie）→ 200，并下发 `dsh-auth-*` cookie（证明 token 被补齐） | PASS |
| 10 | 已带 `dsh-auth-*` cookie 再访问 → 200（不再补 token，避免无限 303） | PASS |
| 11 | 旧 PTY 端口（18081）无人监听 | PASS |

## 二、真实 vendor 端到端验证：通过

用**真实** `vendor-current`（`0.2.3-alpha.4`）起 `server/start.js`（默认端口 8080/7070），
模拟浏览器 cookie jar 跟随 303：

```text
hop0: status=303  set-cookie=dsh-auth-…（已脱敏）
hop1: status=200
最终：200，text/html，48,163 字节
PASS  200
PASS  含 __DSH_BOOT__
PASS  不含 __TERM_TOKEN__
PASS  不含 /__dsh/
PASS  不含 __TERM_OPTIONS__
GET /__dsh/panel.js 经反代 → 404（上游无此路径，本地注入服务已删除）
8081 端口 → 连接被拒（refused=true）
```

服务端日志（token 已脱敏）：`反向代理已监听 http://127.0.0.1:8080`、
`[start] 已捕获 dsh 鉴权 token`、`dsh web: http://127.0.0.1:7070/?token=<脱敏>`。

取回的官方页面中，插件清单里确实包含
`@deepseek-ai/dsh-api-terminal-controller/client.js` 与
`@deepseek-ai/dsh-client-ui-sidebar-terminal/client.js`——
即官方终端前端确实随官方页面下发（**是否在浏览器里可见，见下节**）。

## 三、其它测试

```bash
cd server && DSH_UPDATE_CHECK_ONLY=1 /opt/node26/bin/node test/update-check.test.mjs
# 47/47 通过（本轮未触碰 checkUpdates 逻辑，仅回归确认）
```

## 四、尚未验证（诚实边界）

- **官方侧边栏终端在真机/浏览器里是否真的可见、可交互**：本机无 GUI（无 Android 桌面、
  没有可用的浏览器窗口），只能证明「官方页面返回 200 + 官方终端前端插件在页面清单里」，
  **不能证明打开页面后右侧边栏真的出现 shell 标签、输入命令真的回显**。
- Android 端 ActivityView 嵌入与静默安装（需真机 + Chromium APK）。
- 应用内流程（`app/` 侧拉起 node、首启解压、runtime 更新）不在本轮验证范围。
- 反代对官方终端 WebSocket 的**实际数据面**（终端 I/O 经 8080 升级链路双向跑通）未做端到端
  I/O 断言——只能证明升级请求会被转发（`proxy.ws`），未在无 GUI 环境下驱动真实终端会话。

## 五、历史记录（已作废，保留供追溯）

2026-12-09 早先一版项目自研终端时的验证是 **8/8 通过**，断言为「HTML 被注入 `__TERM_TOKEN__` /
`xterm.js` + `panel.js` / 注入在 `</body>` 前 / `/__dsh/*` 静态可达 / PTY 以 root 执行 `id`」。
这些断言随本轮改动全部作废（对应的性能记录见 [TERM-PERF](TERM-PERF.md) 顶部说明）。
