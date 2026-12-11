# 可借鉴清单（论文 / Agent 项目 / 系统工程）— 112 条

> 规则不变：**不改官方 DSH vendor**；只动我们的壳（Kotlin）、`server/start.js`、Alpine payload、构建/发布/文档。
> 每条格式：**编号. 名称**（来源）— 做法 → 我们用在哪 / 价值。

## A. 引擎与冷启动（1–12）

1. **V8 启动快照**（V8 snapshots；Node `--build-snapshot`）— 预执行模块图，启动直接反序列化堆 → 打包时预载 DSH vendor，冷启 5.7s 有望砍半。
2. **V8 code cache / 编译缓存**（V8 blog；Node `NODE_COMPILE_CACHE`）— 缓存 JS 字节码 → 已注入，但 vendor 以 ESM 为主收益≈0，留作 CJS 场景。
3. **esbuild 单文件打包**（esbuild；serverless cold-start 实践）— 6714 个 JS 合成 1 个，减少 open/parse → 引擎 vendor 打包方案。
4. **预热池 / SnapStart**（AWS Lambda SnapStart；Firecracker NSDI'20）— 提前启动好进程 → 我们已有 `BootReceiver` 预热，可扩展为"开机即起 dsh"。
5. **CRIU 检查点恢复**（CRIU）— 进程快照恢复 → Android 上不可用（无 ptrace 权限），仅记录。
6. **page cache 预热**（vmtouch；readahead）— 开机 `cat` 关键文件进缓存 → runtime 首启后预热 vendor 热点文件。
7. **并行解压**（pigz / zstd `-T`）— 多线程解压 → runtime + payload 双包并行；zstd MT 解码实验。
8. **按需分层解压**（lazy loading；EROFS）— 先解首屏所需，其余后台 → 先起 node 再解大 vendor 目录（需要 tar 重排）。
9. **内容寻址存储**（Nix / Bazel CAS）— 按 hash 存资产、去重 → 引擎升级目录按版本 hash 管理、校验。
10. **增量更新**（bsdiff / courgette / zstd --patch-from）— 只传差量 → APK 自更新用 bsdiff 包。
11. **原子 symlink 切换**（Nix profiles；A/B OTA）— 新版本目录就绪后切链接 → 引擎事务升级核心。
12. **镜像化只读根**（EROFS / squashfs）— 压缩只读镜像 + overlay → Alpine rootfs 可选 squashfs 省空间、少解压。

## B. 进程与沙箱（13–24）

13. **seccomp-bpf 白名单**（Chromium sandbox）— 限制危险 syscall → 给 guest 工具降风险（user-notif 已证慢，BPF 静态过滤不慢）。
14. **mount namespace + pivot_root**（bubblewrap）— 私有挂载 + 换根 → rootfastd 已用 unshare，可补 pivot_root 防逃逸。
15. **user namespace 降权**（bubblewrap / rootless 容器）— 无 root 映射 → rootfast 可选 idmap 隔离。
16. **Landlock LSM**（Linux 5.13+）— 文件访问白名单 → 本机内核 5.10 不支持，记录待新内核。
17. **gVisor Sentry**（SOSP'20）— 用户态内核隔离 → 性能不符，仅隔离场景参考。
18. **Firecracker 微虚机**（NSDI'20）— 最小设备模型 → 移动端不可用，借鉴"最小攻击面"。
19. **WASI/Wasm 沙箱**（Wasmtime）— 插件级隔离 → 第三方插件运行时可选。
20. **no_new_privs + caps drop**（systemd/容器实践）— 进程降权后不可提权 → rootfastd 已 setuid，可加 prctl(NNP)。
21. **cgroup v2 限额**（kernel docs）— memory.high/cpu.weight/io.weight → 我们 v1 已做部分，Android 设备 v2 时迁移。
22. **fanotify/inotify 审计**（Linux）— 文件访问审计 → 深控膜审计可参考。
23. **进程守护/supervisor**（systemd / s6）— 掉线自动拉起 → 我们已有 service.d + shim 自启，可统一成 watchdog。
24. **优雅退出**（SIGTERM handling）— 收尾再退出 → node/dsh child 退出顺序优化。

## C. 文件系统与存储（25–36）

25. **overlayfs**（Docker）— 只读 lower + 可写 upper → 已实现（rootfast）。
26. **tmpfs /tmp**（Linux）— 内存临时目录 → 已实现（512M）。
27. **noatime**（Linux mount）— 省元数据写 → 已实现。
28. **zstd 压缩**（Facebook zstd）— 高压缩/快解码 → 已用于 runtime/payload。
29. **硬链接去重**（rdfind / duperemove）— 重复文件只存一份 → payload 内 node_modules 去重。
30. **sparse 文件**（tar --sparse）— 空洞不占盘 → payload 打包/解包优化。
31. **io_uring**（Linux 5.1+）— 异步 IO → 解压写入流水线。
32. **sendfile/splice 零拷贝**（Linux）— 文件直传 socket → 反代静态/下载路径。
33. **mlock 常驻热点**（mlock）— 锁内存防换出 → 谨慎：会占内存，仅 node 热页。
34. **f2fs GC 调参**（f2fs docs）— 减少写放大 → 设备相关，先测量再动。
35. **quota/磁盘预检**（StatFs）— 升级前检查剩余空间 → 引擎升级前必做。
36. **写时复制备份**（reflink / cp --reflink）— 秒级快照 → 升级前对用户数据快照。

## D. 网络与远程（37–46）

37. **WebSocket permessage-deflate**（RFC 7692）— 压缩流 → 反代 WS 压缩（终端/流式）。
38. **HTTP keep-alive / 连接池**（HTTP/1.1）— 复用连接 → 反代到 7070 已有 keep-alive，可加池。
39. **frp 反向隧道**（fatedier/frp）— 内网穿透 → 公网入口已用，可做 App 内置一键隧道。
40. **WireGuard/Tailscale**（WireGuard）— 零配置组网 → 用户远程接入备选。
41. **SSH 端口转发**（OpenSSH）— 远程主机模式 → 借鉴 dsh-Go 的"遥控电脑"。
42. **QUIC/WebTransport**（RFC 9000）— 弱网低延迟 → 移动网络下流式输出备选。
43. **token 轮换/mTLS**（OAuth2 mTLS）— 控制面鉴权 → 控制接口 token 定期轮换。
44. **出站代理 + allowlist**（Anthropic sandbox 网络白名单）— 限制工具网络 → bash 工具出站管控。
45. **DNS-over-HTTPS**（RFC 8484）— 稳定解析 → guest DNS 备选（现在写死 223.5.5.5）。
46. **请求合并**（request coalescing）— 相同请求合并 → 反代层合并并发探测。

## E. Agent 架构与工具协议（47–60）

47. **MCP 协议**（Anthropic MCP）— 标准工具/资源接口 → 我们的设置页/深控可 MCP 化。
48. **Agent Client Protocol**（Zed ACP）— 客户端-智能体协议 → 未来编辑器接入。
49. **JSON Schema 工具校验**（OpenAI function calling）— 参数校验 → 控制面/插件接口 schema 化。
50. **ReAct 循环**（ReAct, ICLR'23）— 推理+行动 → DSH 已有，无需改。
51. **Reflexion 自反思**（NeurIPS'23）— 失败后自我复盘 → 重试策略可借鉴。
52. **Toolformer**（NeurIPS'23）— 学习何时调工具 → 工具路由优化（不现实，记录）。
53. **SWE-agent ACI**（Princeton）— Agent-计算机接口设计 → bash 工具输出格式/错误信息优化。
54. **OpenHands 运行时**（ICLR'24）— 沙箱 + IPython → 交互式 Python 工具设计。
55. **Claude Code hooks/permissions**（Anthropic）— 工具前后钩子 + 权限门 → 我们 hook 机制可参考其权限模型。
56. **Aider 影子 git**（Aider）— 每次改动可回滚 → 在 bash 工具层加"改动快照/undo"。
57. **Aider repo map**（Aider）— tree-sitter 生成仓库地图 → 长会话上下文压缩。
58. **Manus 沙箱**（Manus）— 每会话独立 VM → 会话隔离可选。
59. **AutoGen/CrewAI 多智能体**（AutoGen）— 角色协作 → DSH subagent 团队已有。
60. **Agent 评测基准**（SWE-bench、OSWorld、τ-bench、WebArena）— 标准化评测 → 我们工具链的回归评测集。

## F. 记忆与上下文（61–70）

61. **分层记忆**（MemGPT/Letta, arXiv 2310.08560）— 主上下文+外部记忆分页 → 长会话记忆管理。
62. **长期记忆**（Mem0, arXiv 2504.19413）— 抽取/去重/检索 → 用户偏好记忆。
63. **时序知识图**（Graphiti/Zep）— 带时间的事实图 → 项目知识库。
64. **向量检索**（HNSW/FAISS）— 近似最近邻 → 本地记忆检索。
65. **上下文缓存**（DeepSeek context caching；Anthropic prompt caching）— 复用前缀 KV → 长系统提示/工具定义省钱省时。
66. **语义缓存**（GPTCache）— 相似问题命中 → 重复查询优化。
67. **上下文压缩**（LLMLingua）— 低信息 token 裁剪 → 长会话/长输出压缩。
68. **会话回放**（dsh-Go Transcript）— 记录可重放 → 我们已有 transcript，可加导出。
69. **摘要检查点**（summary checkpoint）— 定期摘要替换历史 → 长会话续接。
70. **token 预算**（tiktoken）— 按预算裁剪 → 工具输出截断策略。

## G. 观测与可靠性（71–82）

71. **OpenTelemetry GenAI**（OTel semconv）— 统一 span/指标 → node/dsh 调用链追踪。
72. **结构化日志**（pino）— JSON 日志 → 现日志可结构化，便于检索。
73. **崩溃上报**（Sentry/Breakpad）— 原生崩溃收集 → Android NDK 崩溃上报。
74. **熔断器**（Hystrix；Polly）— 失败快速熔断 → 上游/dsh 短暂不可用的保护。
75. **重试+抖动**（AWS exponential backoff jitter）— 避免惊群 → 下载/更新重试。
76. **幂等键**（Stripe idempotency）— 重复请求安全 → 更新/下载接口。
77. **健康检查**（k8s liveness/readiness）— 启动/存活探针 → 引擎升级后必查 8080/7070。
78. **灰度发布**（canary）— 小流量先试 → 引擎新版本先自用再放量。
79. **特性开关**（Unleash）— 配置驱动开/关 → 设置页实验开关。
80. **看门狗**（systemd watchdog）— 超时重启 → rootfastd/node 守护。
81. **限流**（token bucket）— 控制面保护 → 18091 控制接口限流。
82. **优雅暂停/恢复**（SIGSTOP/续跑）— 省电 → 后台暂停 dsh 可选。

## H. Android 平台（83–92）

83. **前台服务**（Android FGS）— 保活 → 已有 `DshServerService`。
84. **BOOT_COMPLETED 预热**（Android）— 开机启动 → 已有 `BootReceiver`。
85. **WorkManager**（Android）— 约束后台任务 → 下载/解压可调度到充电+WiFi。
86. **FileProvider + 安装器**（Android）— 应用内安装 APK → APK 自更新必备。
87. **AccessibilityService**（Android）— 无障碍自动化 → 手机操控（dsh-Go 的做法）。
88. **Shizuku/ADB**（Shizuku）— 免 root 特权 → 不 root 用户的增强能力。
89. **通知监听**（NotificationListenerService）— 通知集成 → 进度/完成提醒。
90. **画中画/悬浮窗**（Android PiP/OVERLAY）— 常驻小窗 → 状态悬浮球。
91. **电池优化白名单**（Doze whitelist）— 防杀 → 引导用户加白。
92. **Split APK / AAB**（Android App Bundle）— 减小下载体积 → 225MB 可选拆分。

## I. 构建、发布与供应链（93–102）

93. **可复现构建**（Debian reproducible builds）— 同输入同输出 → 构建脚本固定时间戳/顺序。
94. **SLSA / in-toto**（SLSA）— 供应链证明 → 发布产物来源证明。
95. **cosign/sigstore 签名**（Sigstore）— 产物签名 → APK/runtime 发布签名校验。
96. **SBOM**（syft/SPDX）— 依赖清单 → 发行附带 SBOM。
97. **Bazel 密封构建**（Bazel）— 可缓存/可重放 → 构建缓存加速（重）。
98. **GitHub Actions 缓存**（GitHub）— 依赖缓存 → 构建提速。
99. **发布通道**（beta/stable）— 灰度 → GitHub prerelease 作 beta。
100. **原子发布+回滚**（蓝绿部署）— 发布可回退 → runtime/APK 双版本保留。

## J. 性能与 UX（103–112）

103. **流式渲染/增量更新**（React streaming SSR）— 先骨架后内容 → WebUI 首屏。
104. **虚拟列表**（react-window）— 只渲染可见行 → 长会话滚动优化。
105. **请求优先级**（HTTP priority）— 关键请求优先 → 首屏资源优先。
106. **预取/预连接**（speculative prefetch）— 提前建立连接 → 打开前预热 8080/7070。
107. **worker_threads**（Node）— CPU 并行 → 解压/打包任务。
108. **NEON/SIMD**（ARM NEON）— 向量化 → zstd/memcpy（库已用）。
109. **CPU 亲和**（taskset）— 绑核 → 16 vCPU 场景减少迁移。
110. **热/冷分离**（hot/cold path）— 快路径少分配 → start.js 启动路径精简化。
111. **压缩传输**（gzip/br）— 减流量 → 反代已有 gzip，可加 br。
112. **自适应降级**（adaptive quality）— 慢设备降特效 → WebUI 低端机轻量模式。

## 使用建议

- **P0（先做）**：12（symlink 原子切换）+ 1（V8 快照实验）+ 7（并行解压）+ 77（健康检查）；
- **P1**：3（单文件打包）+ 86（APK 自更新）+ 47/49（MCP/schema 控制面）+ 65（上下文缓存）；
- **P2**：6/8/9/10/99/100（预热、去重、增量、发布）；
- **P3/记录**：17/18/16/5（内核/虚拟化限制项）、52/53/54（agent 学术项）。
