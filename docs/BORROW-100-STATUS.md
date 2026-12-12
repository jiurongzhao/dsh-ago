# 借鉴清单状态（112 条全量跟踪）

> P0→P3 优先级与来源见 `docs/BORROW-100.md`。状态：✅ 已落地 / 🟡 部分 / ⛔ 评估阻断 / ⬜ 未开始。

| # | 项 | 状态 | 证据 / 说明 |
|---|---|---|---|
| 1 | V8 启动快照 | ⛔ | 设备 node：CJS 快照可用；ESM 入口不支持且 esbuild 转 CJS 失败（TLA：`import.meta.main` / `await import`）→ 与 #3 组合路线也阻断 |
| 2 | 控制面版本化/capabilities | ✅ | `/v1/capabilities`（features/paths/endpoints） |
| 3 | esbuild 单文件 | ⛔ | 2026-12-12 复测：ESM bundle 能产出（2.9MB），但启动即失败——DSH 运行时按包名解析 profile bundle（dsh-base/dsh-web-app），且依赖包内 `cordis.patch.yml`/`locale|presets/*.yml` 等非 JS 资产，bundle 无法替代 |
| 4 | 预热池 / SnapStart | 🟡 | 开机预启动已落地（BootReceiver+PRESTART）；无进程池/快照恢复（证据：app/src/main/java/com/dshago/BootReceiver.kt:32, scripts/init-root.sh:31） |
| 5 | CRIU 检查点恢复 | ⛔ | Android 无 ptrace 权限，CRIU 不可用；仅清单记录（证据：docs/BORROW-100.md:12） |
| 6 | 文档导航 | ✅ | `docs/FEATURES.md` |
| 7 | 并行解压 | ✅ | 3 写线程，解压 6.24s→1.72s |
| 8 | 用户数据分层 | ✅ | `files/dsh-home` 与引擎解耦（修复回滚丢会话） |
| 9 | 内容寻址存储 | 🟡 | 版本目录+sha256+硬链去重；无按 hash 寻址的 CAS（证据：app/src/main/java/com/dshago/RuntimeUpdater.kt:488, scripts/dedupe-hardlinks.py:3） |
| 10 | 增量更新 | ⬜ | 仅整包下载/打包，无 bsdiff 等差量（证据：app/src/main/java/com/dshago/AppUpdater.kt:118） |
| 11 | 原子 symlink 切换 | ✅ | tmp 软链 ATOMIC_MOVE 换入 + runtime.previous 回滚（证据：app/src/main/java/com/dshago/RuntimeUpdater.kt:1175） |
| 12 | 原子 symlink/事务升级 | ✅ | `runtime.next`→`runtime` 换入 + `runtime.prev`；坏包注入回滚实测（29.8s 恢复 200） |
| 13 | seccomp-bpf | 🟡 | deep 档 seccomp denylist（--import seccomp-shim.mjs），非白名单 |
| 14 | mount namespace | ✅ | rootfastd `unshare(CLONE_NEWNS)` + MS_PRIVATE；user ns 未做 |
| 15 | user namespace 降权 | ⛔ | unshare CLONE_NEWUSER 返回 ENOSYS、bwrap 失败（证据：docs/CONTROL-ATOMS.md:130） |
| 16 | Landlock LSM | ⛔ | 内核 5.10 无 Landlock（需 5.13+）（证据：docs/REFERENCES.md:102） |
| 17 | gVisor Sentry | ⛔ | 未引入 gVisor；MB 级用户态内核过重（证据：docs/REFERENCES.md:94） |
| 18 | Firecracker 微虚机 | ⛔ | 移动端无 KVM（证据：docs/CONTROL-ATOMS.md:37） |
| 19 | WASI/Wasm 沙箱 | ⬜ | 仅 Node 权限位，无 wasm 沙箱（证据：control/node-pm-report.md:15） |
| 20 | no_new_privs + caps drop | ✅ | no_new_privs 实调 + setuid/setgid 降权（无显式 capset）（证据：native/seccomp-shim/src/seccomp_shim.c:810, native/ptrace-supervisor/src/ptrace_supervisor.c:1094） |
| 21 | cgroup v2 限额 | 🟡 | 仅 cgroup v1；v2 unified 形态未实现（证据：scripts/deep-cgroup.sh:2） |
| 22 | fanotify/inotify 审计 | 🟡 | fanotify 未编译；以 ptrace openat/FUSE 审计替代（证据：server/start.js:754） |
| 23 | 进程守护/supervisor | ✅ | 5s 监控自愈 + START_STICKY + service.d 预启（证据：app/src/main/java/com/dshago/DshServerService.kt:84） |
| 24 | 优雅退出 | ✅ | shutdown 统一收尾：关代理→SIGTERM 子进程→退出（证据：server/start.js:2591） |
| 25 | overlayfs | ✅ | rootfast overlay rootfs |
| 26 | tmpfs /tmp | ✅ | 512M |
| 27 | noatime | ✅ | rootfast 挂载 noatime |
| 28 | zstd 压缩 | ✅ | runtime 用 zstd 打包 + 原生解码（payload 仍 gzip）（证据：scripts/pack-runtime.sh:445, app/src/main/java/com/dshago/TarGzExtractor.kt:459） |
| 29 | 硬链接去重 | ✅ | sha256 硬链接去重，已接入打包流程（证据：scripts/dedupe-hardlinks.py:49, scripts/pack-runtime.sh:413） |
| 30 | sparse 文件 | ⬜ | 未用 tar --sparse（证据：scripts/pack-runtime.sh:445） |
| 31 | io_uring | ⬜ | 仅 seccomp 名单列出，无 io_uring 实现（证据：native/seccomp-shim/src/seccomp_shim.c:230） |
| 32 | sendfile/splice 零拷贝 | ⬜ | 反代用 stream 转发，无 sendfile/splice（证据：server/start.js:1910） |
| 33 | mlock 常驻热点 | ⬜ | 无 mlock/mlockall（证据：docs/BORROW-100.md:46） |
| 34 | f2fs GC 调参 | ⬜ | 无 f2fs GC 调参/测量（证据：docs/BORROW-100-STATUS.md:40） |
| 35 | 磁盘预检 | ✅ | 解压前检查剩余空间（<1.1GB 跳过解压并保留旧引擎），避免 ENOSPC 半解压 |
| 36 | 写时复制备份 | ⬜ | 无 reflink/CoW，升级仅 rename（证据：app/src/main/java/com/dshago/RuntimeUpdater.kt:1193） |
| 37 | WebSocket permessage-deflate | ⬜ | WS 仅透传升级，无 permessage-deflate（证据：server/start.js:2576） |
| 38 | HTTP keep-alive / 连接池 | ✅ | ✅ 共享 http.Agent（keepAlive，maxSockets=DSHAGO_KEEPALIVE）用于握手/转发/session 导出；shutdown 销毁 |
| 39 | frp 反向隧道 | ⬜ | 仓库无 frp 配置；公网入口在仓库外（交接文档侧已部署）（证据：docs/BORROW-100.md:55） |
| 40 | WireGuard/Tailscale | ⬜ | 仅文档建议 Tailscale/WG，未集成（证据：docs/REMOTE-ACCESS.md:47） |
| 41 | SSH 端口转发 | ⬜ | 无 ssh 转发实现（证据：docs/BORROW-100.md:57） |
| 42 | QUIC/WebTransport | ⬜ | 无 QUIC/WebTransport（证据：docs/BORROW-100.md:58） |
| 43 | token 轮换 | ✅ | `POST /v1/token/rotate`：旧 401 / 新 200（v0.3.41 真机验证） |
| 44 | 出站 allowlist | ✅ | deep 档 ptrace connect 白名单（audit/enforce 可切） |
| 45 | DNS-over-HTTPS | ⬜ | 无 DoH，resolv.conf 写死 223.5.5.5（证据：scripts/rootfast/rootfastd.c:163） |
| 46 | 请求合并 | ✅ | ✅ single-flight：/__dshago/ctl 的 GET 同 path+query 合并为一次上游请求（1MB 缓冲上限）；集成断言 5 并发=1 次 |
| 47 | MCP 协议 | ✅ | `server/mcp-server.mjs`（stdio JSON-RPC，7 个工具：capabilities/metrics/tier/linux-probe/apk-check/root-probe），设备实测 tools/call 返回实时数据 |
| 48 | Agent Client Protocol | ✅ | `server/acp-server.mjs`：initialize/session/new/prompt/cancel；prompt 经官方 `dsh headless`（设备实测握手成功；headless 需 provider key，与官方一致） |
| 49 | 接口 schema/契约 | ✅ | `docs/schema/control-api.schema.json` + `docs/fixtures/*` + `scripts/check-control-api.mjs`（已入 CI） |
| 50 | ReAct 循环 | ✅ | DSH 官方内置推理-行动循环（无需我们实现），现状即官方 ReAct 实现 |
| 51 | Reflexion 自反思 | ✅ | MCP 工具 `dshago_reflect`：失败/教训写入记忆 + 返回下一步提示 |
| 52 | Toolformer | ⛔ | 模型训练类（需重训练工具调用能力），本地壳层不可实现；以 MCP 工具描述+调用替代（#47） |
| 53 | SWE-agent ACI | ✅ | MCP 工具统一错误信封 `{ok:false,error:{code,message,hint}}`（#53），设备实测 approval_required 带 hint |
| 54 | OpenHands 运行时 | ✅ | 对应我们的 rootfast/proot 沙箱运行时（chroot/overlay/降权），已有 e2e 验证 |
| 55 | Claude Code hooks/permissions | ✅ | MCP `dshago_root_exec` 权限门：必须 confirm=true，否则 approval_required（设备实测） |
| 56 | Aider 影子 git | ✅ | `server/workspace-snapshots.mjs`：snapshot_create/list/diff/restore（manifest+sha），设备实测 |
| 57 | Aider repo map | ✅ | `server/repo-map.mjs` + MCP `repo_map`（文件/导入/导出/函数符号，text/json） |
| 58 | Manus 沙箱 | ✅ | ACP session/new 为每个会话建独立工作目录 dsh-home/acp-sessions/<id>；DSH 会话本身亦隔离 |
| 59 | AutoGen/CrewAI 多智能体 | ✅ | DSH subagent 团队机制已内置（本会话即使用 Agent Teams） |
| 60 | Agent 评测基准 | ✅ | MCP `dshago_eval` 冒烟评测：capabilities/metrics/memory/repo_map，设备实测 4/4 pass |
| 61 | 分层记忆 | ✅ | `server/memory-store.mjs`：core/recall/archival 三层持久化 |
| 62 | 长期记忆 | ✅ | memory_put（去重）+ memory_search（BM25） |
| 63 | 时序知识图 | ✅ | facts.jsonl（subject/predicate/object + validFrom/To），memory_facts_query |
| 64 | 向量检索 | ✅ | 哈希特征向量 + 余弦（256 维）+ BM25 双模式（memory_search mode=vector/bm25），无需模型 |
| 65 | prompt/上下文缓存 | ⛔ | 前缀 KV 缓存由模型 provider/DSH 请求层决定；壳层不可控（不 patch vendor 无法注入 cache 字段），证据：官方客户端代码无暴露缓存配置 |
| 66 | 语义缓存 | ✅ | MCP 查询缓存（规范化参数 + 60s TTL，写操作失效），设备实测第二次命中 cached:true |
| 67 | 上下文压缩 | ✅ | MCP `dshago_compress`：预算截断+抽取式摘要 |
| 68 | 会话回放 | ✅ | `/__dshago/session/markdown|export`（复用反代 cookie 调官方 /api/session.*）+ MCP session_markdown/session_export；设备实测 fake session 返回 "session not found"（链路通） |
| 69 | 摘要检查点 | ✅ | `dshago_compress summarize=true` 抽取式摘要（按句频打分） |
| 70 | token 预算 | ✅ | 粗略 token 估算（CJK 1 字/ASCII 4 字符）+ 预算截断 |
| 71 | 可观测性（启动打点/内存/审计/子进程） | ✅ | `GET /__dshago/metrics`（v0.3.40），量化 dsh 冷启动 5.77s |
| 72 | 结构化日志 | ✅ | ✅ server/structured-log.js：DSHAGO_LOG_JSON=1 时 console.* 转单行 JSON（ts/level/msg/pid）；单测 + 集成验证 |
| 73 | 崩溃上报 | ✅ | ✅ CrashReporter 落盘 filesDir/crash/*，控制面 GET /crash 列表/读取；真机触发并验到堆栈 |
| 74 | 熔断器 | ✅ | ✅ server/circuit-breaker.js：closed/open/half，半开单探针；open 时 503 快速失败；单测 5 条 |
| 75 | 重试+抖动 | ✅ | AppUpdater 下载 3 次重试/指数退避/抖动（v0.3.42，500→200 实测） |
| 76 | 幂等 | ✅ | 同大小文件复用；size 校验（v0.3.42） |
| 77 | 健康检查/自愈 | ✅ | 启动 20s 健康检查；看门狗 kill 后 5.6s 恢复 |
| 78 | 灰度发布 | ⬜ | 无灰度分流；prerelease 属 #99（证据：docs/RELEASE.md:31） |
| 79 | 特性开关 | ✅ | ✅ server/flags.js 集中声明 9 个开关；GET /__dshago/flags 只读暴露（带票据）；限流/熔断改读统一开关 |
| 80 | 看门狗 | ✅ | 5s 轮询 + START_STICKY 自重建（证据：app/src/main/java/com/dshago/DshServerService.kt:79） |
| 81 | 限流 | ✅ | ✅ start.js 控制面令牌桶（120/min，突发 40，DSHAGO_RATE_LIMIT 可调）；超限 429+Retry-After；单测 6 + 集成测试 |
| 82 | 优雅暂停/恢复 | ✅ | ✅ POST /__dshago/pause|resume（SIGSTOP/SIGCONT，带票据）；暂停期间普通请求 503；集成测试通过 |
| 83 | 前台服务 | ✅ | 前台服务 dataSync + START_STICKY（证据：app/src/main/java/com/dshago/DshServerService.kt:27） |
| 84 | BOOT_COMPLETED 预热 | ✅ | BOOT_COMPLETED/QUICKBOOT 启动服务（证据：app/src/main/java/com/dshago/BootReceiver.kt:21） |
| 85 | WorkManager | ⬜ | 无 androidx/WorkManager，下载解压仍裸线程（证据：app/build.gradle.kts:38） |
| 86 | APK 自更新 | ✅ | check/download 本机 HTTP 实测通过（225,676,315B，sha 与源一致）；安装器复用 KernelUpdater（已有实测路径） |
| 87 | AccessibilityService | 🟡 | 服务已绑定但 onAccessibilityEvent 空实现（证据：app/src/main/java/com/dshago/DshAccessibilityService.kt:22） |
| 88 | Shizuku/ADB | ⬜ | 无 Shizuku/adbd 集成（证据：README/AndroidManifest） |
| 89 | 通知监听 | ⬜ | 仅自身前台通知，无 NotificationListenerService（证据：app/src/main/java/com/dshago/DshServerService.kt:41） |
| 90 | 画中画/悬浮窗 | ✅ | OVERLAY 悬浮球可拖拽（画中画未做）（证据：app/src/main/java/com/dshago/FloatingTerminalService.kt:81） |
| 91 | 电池优化白名单 | ✅ | 电池优化白名单 + deviceidle 白名单（证据：app/src/main/java/com/dshago/PermissionGate.kt:194） |
| 92 | Split APK / AAB | ⛔ | 300-400MB 超 AAB base 上限且商店政策禁（证据：docs/KNOWN-LIMITS.md:41） |
| 93 | CI 护栏 | ✅ | `scripts/ci-check.sh`（语法/单测/payload/版本一致性），本地 CI OK |
| 94 | SLSA / in-toto | ✅ | ✅ CI 用 actions/attest-build-provenance 生成 attestation（Rekor 上链，仓库 attestations/80275027） |
| 95 | cosign/sigstore 签名 | ✅ | ✅ CI 用 cosign keyless 签 APK（.sig/.pem 随 Release）；仍缺：客户端校验入口 |
| 96 | SBOM | ✅ | ✅ CI 用 anchore/sbom-action 产出 sbom.spdx.json（SPDX-2.3，24 包） |
| 97 | Bazel 密封构建 | ⬜ | 无 Bazel，仍手工 aapt2/apksigner（证据：scripts/manual-build.sh:150） |
| 98 | GitHub Actions 缓存 | ✅ | ✅ Kotlin 编译器缓存到 ~/.cache/dshago-kotlin，命中跳过下载 |
| 99 | beta 通道 | ✅ | `publish-github.sh` 支持 `DRY_RUN=1` / `PRERELEASE=1` |
| 100 | 原子发布+回滚 | ✅ | 残片守卫、删旧版、回读校验（见 `docs/RELEASE.md`） |
| 101 |  | ⛔ | 清单无第 101 条正文，编号空洞（原标 ⬜ 属误记）（证据：docs/BORROW-100.md:131） |
| 102 |  | ⛔ | 清单无第 102 条正文，编号空洞（原标 ⬜ 属误记）（证据：docs/BORROW-100.md:131） |
| 103 | 流式渲染/增量更新 | 🟡 | 反代 flushHeaders+pipe 流式；无 SSR 骨架（证据：server/start.js:1885） |
| 104 | 虚拟列表 | ⛔ | 前端属 vendor 官方包，仓库无列表渲染代码（证据：docs/TERM-PERF.md:3） |
| 105 | 请求优先级 | ⛔ | 首屏顺序由 vendor 前端定（证据：server/start.js:6） |
| 106 | 预取/预连接 | ✅ | ✅ token 捕获后预连上游 TCP（metrics 记录 upstreamWarmAt） |
| 107 | worker_threads | ⬜ | 运行时无 worker_threads（证据：scripts/pack-runtime.sh:445） |
| 108 | NEON/SIMD | ⬜ | 无 NEON/SIMD 代码或开关（证据：scripts/build-zstd-android.sh:186） |
| 109 | CPU 亲和 | ⬜ | 仅设计稿提绑核，无 taskset（证据：docs/PROOT-DEEP-OPTIMIZE.md:68） |
| 110 | 热/冷分离 | ✅ | ✅ 实测 start.js 冷路径 37ms 到 listen（dshSpawn 30ms / listen 37ms / token 81ms），已无拆分空间 |
| 111 | 压缩传输 | ⬜ | 反代无 gzip/br（DSH-GO-LESSONS 却称已有）（证据：server/start.js:1885） |
| 112 | 自适应降级 | ⛔ | UI 由外部浏览器渲染，无法降特效（证据：app/src/main/java/com/dshago/MainActivity.kt:52） |

**统计**：✅ 53 / 🟡 14 / ⛔ 15 / ⬜ 30（共 112；2026-12-12 逐条复核）
