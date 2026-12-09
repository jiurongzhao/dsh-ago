# 离线验证：server/ 链路真跑（2026-12-09）

> 适用范围：`server/` 的反向代理注入与 PTY 通道
> 版本：0.75.0（与 deepseek-agent 对齐的口径不适用于本仓库，此处仅记录本仓库实测）
> 口径：本机（Android 10 / arm64 / root）Node v24.11.1 实测，假上游模拟 dsh

## 为什么需要这个验证

`app/` 需要 Android SDK 才能编译，Chromium APK 与 node 二进制也需外部准备；
但 `server/` 是纯 Node，**可以脱离这些依赖单独验证**。这一层错了，装到手机上
也是白屏或终端无响应。所以先把它跑通。

## 验证方法

用一个**假上游**（`server/test/fake-vendor/lib/bin.js`）模拟 `dsh web --port 7070`：
它返回一个含 `</body>` 的 index.html 和一个 `/api/ping` JSON 接口。
然后启动真实的 `server/start.js`，按下面 8 条断言检查。

## 结果：8/8 通过

| # | 断言 | 结果 |
|---|---|---|
| 1 | 反向代理端口 8080 就绪 | PASS |
| 2 | HTML 被注入 `__TERM_TOKEN__` | PASS |
| 3 | HTML 被注入 `xterm.js` 与 `panel.js` | PASS |
| 4 | 注入位置在 `</body>` 之前 | PASS |
| 5 | 普通请求（`/api/ping`）被代理且不注入 | PASS |
| 6 | `/__dsh/*` 静态资源可访问 | PASS |
| 7 | 错误 token 被拒绝（close 4001） | PASS |
| 8 | 正确 token 下 PTY 以 root 执行 `id`（输出 `uid=0`） | PASS |

## 复现命令

```bash
cd server
export PATH=/opt/node24/bin:$PATH
npm_config_nodedir=/opt/node24 npm install   # node-pty 需用本机 node 头文件编译
node test/smoke.mjs
```

## 环境相关的两个坑（已记录）

1. **node-gyp 编译 node-pty 失败**：默认会去下载 node 头文件到容器路径，导致
   `make: No rule to make target ... include/node/common.gypi`。
   解法：`npm_config_nodedir=/opt/node24`（指向本机 node 安装目录）。
2. **`su -c` 无需密码**：本机 `su` 可直接提权（`su -c 'id'` 输出 `uid=0`），
   因此 PTY 能直接起 root shell；在需要密码或 Mágisk 弹窗的设备上要另配策略。

## 真实 dsh 上游验证（2026-12-09，成功）

不只假上游：本机 `npm install @deepseek-ai/dsh@0.2.2-rc.5`（671 个包）后，用真实
`dsh web` 作上游重跑，结果如下。

**关键发现：dsh web 自带鉴权**——启动时打印 `http://127.0.0.1:<port>/?token=...`，
不带 token 一律 401。因此反代必须替浏览器补 token，且**只在没有 `dsh-auth-*` cookie 时补**；
若每次都补，dsh 会无限 303。

| 检查项 | 结果 |
|---|---|
| 启动时捕获 dsh token | ✅ 日志出现「已捕获 dsh 鉴权 token」 |
| `GET http://127.0.0.1:8080/`（带 cookie 跟随重定向） | ✅ **200，41,452 字节** |
| 页面含真实 `__DSH_BOOT__` 引导载荷 | ✅ 出现 1 次 |
| 页面标题 | ✅ `<title>DeepSeek Harness</title>` |
| 注入 `panel.js`（悬浮终端） | ✅ 出现 1 次 |
| 注入 `__TERM_TOKEN__` | ✅ 出现 1 次 |

即：**官方 DSH Web 界面经我们的反向代理完整返回，并成功注入了终端面板**——这是本仓库
第一次用真实上游验证通过。

## 尚未验证（诚实边界）

- ~~真实 `dsh web` 上游~~ → 已于 2026-12-09 用 `@deepseek-ai/dsh@0.2.2-rc.5` 验证通过（见上一节）
- Android 端 ActivityView 嵌入与静默安装（需真机 + Chromium APK）
- xterm.js / fit.js 静态资源（需从 npm 包 `xterm@5`、`xterm-addon-fit` 复制）
