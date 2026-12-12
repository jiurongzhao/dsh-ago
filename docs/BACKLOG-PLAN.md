# 剩余事项与执行计划（含归属）

> 依据：`BORROW-100-STATUS.md`（112 条：✅53 / 🟡14 / ⬜30 / ⛔15）
> 口径：只把「我能独立做完」的排进计划；需要你拍板或动账号的单独列。
> 更新时间：2026-12-12

---

## A. 本轮已完成（有证据）

| 编号 | 项 | 证据 |
|---|---|---|
| #94 | SLSA / in-toto provenance | CI 产出 attestation（Rekor 已上链，仓库 attestations/80275027） |
| #96 | SBOM | `sbom.spdx.json`，SPDX-2.3，24 个包，58 KB |
| #95 | cosign keyless 签名 | `com.dshago.apk.sig` + `.pem`，随 artifact/Release 分发 |
| #98 | GitHub Actions 缓存 | Kotlin 编译器缓存到 `~/.cache/dshago-kotlin`，命中即跳过下载 |

## B. 我接下来做（Tier 1：可靠性）

| 编号 | 项 | 做法 | 验收 |
|---|---|---|---|
| #81 | 限流 | `start.js` 对 `/__dshago/*` 与控制调用加令牌桶（按路径分桶，401 前不消耗） | 单测：突发超过阈值返回 429，恢复后放行 |
| #74 | 熔断器 | 上游握手中连续失败 N 次 → 打开 30s，期间快速失败；成功即闭合 | 单测 + 假上游注入失败 |
| #82 | 优雅暂停/恢复 | `POST /__dshago/pause` → SIGSTOP 子进程、`/resume` → SIGCONT；带票据 | 真机：pause 后 8080 不响应，resume 后恢复 |
| #73 | 崩溃上报 | App `UncaughtExceptionHandler` 落盘 `crash/<ts>.txt`（含堆栈、版本、最近日志尾巴），控制面 `GET /crash` 列表/读取 | 编译 + 真机触发一次 |

## C. Tier 2（体验/可观测，能做但收益中等）

| 编号 | 项 | 说明 |
|---|---|---|
| #72 | 结构化日志 | `start.js` 主日志改 JSON 行（含 ts/level/event/fields），审计流保持 |
| #79 | 特性开关 | 统一 `DSHAGO_*` 开关解析与 `/__dshago/flags` 读取（替代散落 env） |
| #38 | HTTP 连接池 | 反代显式 `http.Agent({keepAlive:true, maxSockets})`，替换默认 agent |
| #46 | 请求合并 | GET 类同源请求 single-flight（复用握手已有的模式） |
| #110 | 冷/热路径分离 | 精简 `start.js` 启动前半段（延迟 require、合并探测） |
| #106 | 预取/预连接 | 启动后预热上游 TCP + 关键静态资源 |

## D. 评估后不做（写明原因，避免反复讨论）

| 编号 | 项 | 原因 |
|---|---|---|
| #31 | io_uring | Node 无绑定；App uid 下受限 |
| #32 | sendfile/splice 零拷贝 | 反向代理走用户态流，Node 不暴露该控制 |
| #33 | mlock 常驻 | Node 无 mlock 选项，需改二进制 |
| #34 | f2fs GC 调参 | 需 root 且改系统参数，收益不可测 |
| #36 | CoW 备份 | 需 reflink 文件系统 + root；rename 已够用 |
| #30 | sparse 文件 | 运行时无大空洞文件，收益为零 |
| #19 | WASI/Wasm 沙箱 | 与 DSH 的 Node 原生依赖冲突，属产品重构 |
| #21 | cgroup v2 | 本机内核只挂 v1，无 v2 unified |
| #22 | fanotify 审计 | 需改 C 组件且内核支持不明；ptrace/FUSE 已覆盖 |
| #13 | per-session seccomp | 需按会话换 seccomp 程序，代价高、收益低 |
| #4 | 预热池 | 单实例场景无并发收益 |
| #10 | 增量更新 | 需 bsdiff 工具链 + 双端改造，182 MB 级收益有限 |
| #97 | Bazel 密封构建 | 与现有手写 aapt2 流程冲突，迁移成本远大于收益 |
| #42 | QUIC/WebTransport | 反代目标端不支持，属产品方向 |
| #40 | WireGuard/Tailscale | 属用户网络方案，非 App 职责 |
| #41 | SSH 端口转发 | 同上，运维场景 |
| #45 | DoH | 系统 DNS 由代理层决定，收益不可控 |
| #88 | Shizuku/ADB | 需要外部 App 与用户授权，超出自洽目标 |
| #89 | 通知监听 | 属产品功能，需隐私评估 |
| #108 | NEON/SIMD | zstd 库已用 NEON，应用层无热点 |
| #109 | CPU 亲和 | 需 root，Android 调度策略会覆盖 |
| #107 | worker_threads | 解压已多线程，服务端无 CPU 热点 |
| #78 | 灰度发布 | 侧载分发无灰度通道；prerelease 已够用 |
| #37 | permessage-deflate | http-proxy 透传 WS，无法注入压缩；改动需换实现 |

## E. 需要你做（我不替代）

| 项 | 原因 |
|---|---|
| P0-3 凭据轮换 | keystore 口令、GitHub PAT、阿里云 AK 都在你账号侧 |
| P0-4 策略单源 | A/B/C 是产品决策 |
| 真实 `/apply` 安装 | 会替换设备上的 App，需你确认时机 |
| 镜像长期宿主 | OSS/CDN 涉及计费与账号 |

## 执行顺序

1. Tier 1 四项（#81 → #74 → #82 → #73），每项带测试/真机证据；
2. Tier 2 按上表顺序推进；
3. 每完成一项回写 `BORROW-100-STATUS.md` 与本文档，并推送。
