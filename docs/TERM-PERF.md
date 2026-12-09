# 内嵌终端性能优化（TERM-PERF）——历史文档，已被官方终端取代

> **状态（2026-12-09）：本文记录的是项目自研注入式终端（`server/panel.js` +
> `server/start.js` 的 PTY/WS 段 + `server/static/*`）的性能优化，相关代码与文件已全部删除，
> 本文仅作历史留存，不再代表当前实现。**
>
> 当前实现改为 **DSH 官方内置终端**（`dsh-terminal` / `dsh-terminal-panel` /
> `dsh-client-ui-sidebar-terminal` / `dsh-tool-terminal` / `dsh-api-terminal-controller`，
> 在 `@deepseek-ai/dsh-web-app/cordis.patch.yml` 中默认启用）。`server/start.js` 只做
> dsh 子进程管理 + token 捕获/补齐 + 反向代理（含 WebSocket 升级转发），不再注入任何前端资源，
> 也不再监听 8081。此处列出的 xterm 资源、`/__dsh/*` 路径、`term-bench.mjs` 基准与
> 批量/背压参数**均已不存在**。相关验证见 [VERIFY](VERIFY.md)。

本文记录 `server/panel.js` + `server/start.js`（PTY/WS 段）+ `server/static/*` 的性能优化：
优化项、前后实测对比、WebGL 生效证据、背压阈值依据、回退策略与未验证项。

## 1. 优化项

| # | 优化 | 位置 | 说明 |
| --- | --- | --- | --- |
| 1 | xterm 资源入库 | `server/static/` | 真实 UMD 产物：`xterm@5.3.0`、`xterm-addon-fit@0.8.0`、`xterm-addon-webgl@0.16.0`（`xterm.js`/`xterm.css`/`fit.js`/`webgl.js`），见 `server/static/README.md` |
| 2 | 渲染层 | `server/panel.js` | 优先 `WebglAddon`，失败/上下文丢失自动回退默认 DOM 渲染器；`scrollback` 默认 2000，可用 `window.__TERM_OPTIONS__` 覆盖 |
| 3 | 服务端输出批量 | `server/start.js` | 累积 pty 输出，12ms 定时或 64KB 硬上限触发一次发送（不再逐 `onData` 块发一条） |
| 4 | 客户端输出批量 | `server/panel.js` | 单条队列 + `requestAnimationFrame` 合并 `term.write`，同一帧只重排一次 |
| 5 | 背压 | `server/start.js` | `bufferedAmount` ≥ 1MB 时 `shell.pause()`，≤ 256KB 时 `resume()`；断连清理 |
| 6 | 输入合并 | `server/panel.js` | 键盘输入 ~8ms 合并成一次 `{t:'i'}` 发送 |
| 7 | resize 防抖 | `server/panel.js` | `term.onResize` → 100ms 防抖后发 `{t:'r'}` |
| 8 | 协议优化 | 两端 | 客户端发 `{t:'p',v:2}` 协商后，输出帧改二进制原始字节（`Uint8Array` 直接喂 `term.write`）；控制帧仍 JSON，老客户端（如 smoke）自动回退 JSON 输出 |

## 2. 前后实测对比

基准：`node server/test/term-bench.mjs`。吞吐用 `head -c 20M /dev/zero | base64`，
背压用 `head -c 30M /dev/zero | base64`（慢消费者：客户端暂停 socket 读取 ~800ms）。
「优化前」来自 `git show HEAD:server/start.js`（真实旧版），同机同参数各跑一次。

| 指标 | 优化前（JSON，逐条） | 优化后（二进制+批量+背压） | 变化 |
| --- | --- | --- | --- |
| 吞吐·输出字节 | 28,698,196 B | 28,698,593 B | ≈ 相同 |
| 吞吐·线缆字节（wire） | 29,607,597 B | 28,698,593 B | **−3.2%**（去掉 JSON 包装/转义） |
| 吞吐·消息数 | 10,846 | 431 | **−96%（约 25×）** |
| 吞吐·耗时 | 612 ms | 627 ms | ≈ 相同 |
| 吞吐·MB/s（解码后） | 46.9 | 45.8 | ≈ 相同（本地回环，见下） |
| 背压·消息数 | 92,326 | 647 | **−99.3%（约 143×）** |
| 最大 bufferedAmount | 无背压机制（无上限） | 1,081,550 B（≈1.03 MB） | 新增 |
| 是否触发 shell.pause | 否（未实现） | 是（everPaused=true，随后恢复） | 新增 |

### 关键结论（诚实说明）

- **MB/s 吞吐并未提高**：本地回环上 `head | base64` 的吞吐由 PTY 与 shell 的 base64 生产者决定，
  两端都在 ~46 MB/s 打满；JSON→二进制在回环上不是瓶颈，因此解码后 MB/s 基本持平（46.9 vs 45.8，
  差值在单次运行噪声 + 末批 12ms flush 延迟范围内）。
- **真正的收益是消息数**：服务端批量把 10,846→431（25×）、92,326→647（143×），
  大幅降低两端 JSON 序列化/解析、系统调用与 GC 压力；线缆字节也因去 JSON 包装而 −3.2%。
- **背压是新增能力**：优化前慢消费者会让 server 无界缓冲（无 pause/resume），优化后
  bufferedAmount 封顶在 ~1.03 MB 并暂停 PTY 读，drain 后自动恢复（实测 everPaused=true、查询时已恢复）。

复现：

```sh
# 优化后（当前 server/start.js）
node server/test/term-bench.mjs

# 优化前（真实旧版）
git show HEAD:server/start.js > server/_old-start.cjs
node server/test/term-bench.mjs --start-js "$PWD/server/_old-start.cjs"
rm -f server/_old-start.cjs
```

## 3. WebGL 是否生效

- 资源已真实落地并可通过 `/__dsh/webgl.js` 访问（HTTP 200，`application/javascript`，98,694 B）；
  注入的 HTML 同时包含 `/__dsh/xterm.js`、`/__dsh/xterm.css`、`/__dsh/fit.js`、`/__dsh/webgl.js`、`/__dsh/panel.js`。
- `server/panel.js` 在 `try/catch` 中 `new WebglAddon.WebglAddon()` 并 `term.loadAddon(...)`；
  构造失败（无 WebGL 上下文）或运行中 `onContextLoss` 时，自动回退 xterm 默认 DOM 渲染器
  （`webglActive=false`，保留 FitAddon 与全部功能）。
- **局限（未验证）**：本环境无浏览器/GPU，基准是 headless Node 直连 ws，**无法实测 GPU 光栅化是否真正启用**。
  「WebGL 生效」仅验证到「资源被正确下发 + 加载逻辑正确 + 有回退」，真实 GPU 渲染需在带 WebGL 的 WebView 里
  打开面板后用 `window.__DSH_TERM__.webglActive()` 确认。

## 4. 背压阈值依据

- **高水位 1 MB**：低于内核/`ws` 常见 2–4 MB 发送缓冲，既能在短暂抖动时不误伤快生产者，
  又把每个慢连接的内存封顶在 ~1 MB（可预测的 O(1) 上限）。
- **低水位 256 KB**：与高水位形成 4× 滞回，避免 `pause`/`resume` 在临界点抖动（chatter），
  并给恢复后的生产者留出充足余量。
- `ws` 无 `drain` 事件，暂停后用 25 ms 轮询探测 `bufferedAmount` 回落到低水位再 `resume()`，
  恢复到正常后即停止轮询。

## 5. 批量触发策略说明

- 触发发送：**12ms 定时** 或 **≥64 KB** 硬上限。
- **刻意不在每个 `\r`/`\n` 边界刷新**：PTY 默认 ONLCR 会把 `\n` 转成 `\r\n`，逐行刷新会让
  `cat 大文件`/`seq` 退化成数千条小消息，正好是本次要消除的反模式。12ms 已远低于人眼与进度条刷新阈值（~80fps），
  交互延迟与进度条体验不受影响。

## 6. 回退 / 兼容策略

- 协议：老客户端不发 `{t:'p',v:2}`，输出仍走 JSON `{t:'o',d}`（smoke 依赖此路径，8/8 通过）。
- 渲染：WebGL 不可用 → 默认 DOM 渲染器；`window.WebglAddon` 缺失时直接跳过 WebGL 分支。
- 二进制帧：客户端 `socket.binaryType='arraybuffer'`，`Uint8Array` 直接交给 `term.write`；
  服务端发送时 `socket.send(buffer,{binary:true})`。

## 7. 未验证项

1. **WebGL 真实 GPU 渲染**：headless 环境无法验证（见第 3 节）。
2. **客户端 rAF 合并 / 输入 8ms 合并 / resize 100ms 防抖的端到端效果**：依赖真实浏览器与 xterm，
   仅代码实现 + `node --check`，未做浏览器内测量。
3. **多连接并发**：基准为单连接；多 PTY 并发下的总内存/CPU 未单独压测。
4. **非 base64 负载**：JSON 包装开销对含大量控制字符/非 ASCII 的负载更大（本测负载几乎无转义字符，
   wire 节省 −3.2% 是下界）。
