# 借鉴清单状态（112 条全量跟踪）

> P0→P3 优先级与来源见 `docs/BORROW-100.md`。状态：✅ 已落地 / 🟡 部分 / ⛔ 评估阻断 / ⬜ 未开始。

| # | 项 | 状态 | 证据 / 说明 |
|---|---|---|---|
| 1 | V8 启动快照 | ⛔ | 设备 node：CJS 快照可用；ESM 入口不支持且 esbuild 转 CJS 失败（TLA：`import.meta.main` / `await import`）→ 与 #3 组合路线也阻断 |
| 2 | 控制面版本化/capabilities | ✅ | `/v1/capabilities`（features/paths/endpoints） |
| 3 | esbuild 单文件 | ⛔ | DSH 入口 ESM+top-level await，CJS 打包报错；ESM 单文件不减少解析成本 |
| 4 | 预热池 / SnapStart | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 5 | CRIU 检查点恢复 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 6 | 文档导航 | ✅ | `docs/FEATURES.md` |
| 7 | 并行解压 | ✅ | 3 写线程，解压 6.24s→1.72s |
| 8 | 用户数据分层 | ✅ | `files/dsh-home` 与引擎解耦（修复回滚丢会话） |
| 9 | 内容寻址存储 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 10 | 增量更新 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 11 | 原子 symlink 切换 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 12 | 原子 symlink/事务升级 | ✅ | `runtime.next`→`runtime` 换入 + `runtime.prev`；坏包注入回滚实测（29.8s 恢复 200） |
| 13 | seccomp-bpf | 🟡 | deep 档 seccomp denylist（--import seccomp-shim.mjs），非白名单 |
| 14 | mount namespace | ✅ | rootfastd `unshare(CLONE_NEWNS)` + MS_PRIVATE；user ns 未做 |
| 15 | user namespace 降权 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 16 | Landlock LSM | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 17 | gVisor Sentry | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 18 | Firecracker 微虚机 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 19 | WASI/Wasm 沙箱 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 20 | no_new_privs + caps drop | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 21 | cgroup v2 限额 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 22 | fanotify/inotify 审计 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 23 | 进程守护/supervisor | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 24 | 优雅退出 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 25 | overlayfs | ✅ | rootfast overlay rootfs |
| 26 | tmpfs /tmp | ✅ | 512M |
| 27 | noatime | ✅ | rootfast 挂载 noatime |
| 28 | zstd 压缩 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 29 | 硬链接去重 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 30 | sparse 文件 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 31 | io_uring | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 32 | sendfile/splice 零拷贝 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 33 | mlock 常驻热点 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 34 | f2fs GC 调参 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 35 | 磁盘预检 | ✅ | 解压前检查剩余空间（<1.1GB 跳过解压并保留旧引擎），避免 ENOSPC 半解压 |
| 36 | 写时复制备份 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 37 | WebSocket permessage-deflate | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 38 | HTTP keep-alive / 连接池 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 39 | frp 反向隧道 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 40 | WireGuard/Tailscale | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 41 | SSH 端口转发 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 42 | QUIC/WebTransport | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 43 | token 轮换 | ✅ | `POST /v1/token/rotate`：旧 401 / 新 200（v0.3.41 真机验证） |
| 44 | 出站 allowlist | ✅ | deep 档 ptrace connect 白名单（audit/enforce 可切） |
| 45 | DNS-over-HTTPS | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 46 | 请求合并 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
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
| 72 | 结构化日志 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 73 | 崩溃上报 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 74 | 熔断器 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 75 | 重试+抖动 | ✅ | AppUpdater 下载 3 次重试/指数退避/抖动（v0.3.42，500→200 实测） |
| 76 | 幂等 | ✅ | 同大小文件复用；size 校验（v0.3.42） |
| 77 | 健康检查/自愈 | ✅ | 启动 20s 健康检查；看门狗 kill 后 5.6s 恢复 |
| 78 | 灰度发布 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 79 | 特性开关 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 80 | 看门狗 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 81 | 限流 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 82 | 优雅暂停/恢复 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 83 | 前台服务 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 84 | BOOT_COMPLETED 预热 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 85 | WorkManager | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 86 | APK 自更新 | ✅ | check/download 本机 HTTP 实测通过（225,676,315B，sha 与源一致）；安装器复用 KernelUpdater（已有实测路径） |
| 87 | AccessibilityService | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 88 | Shizuku/ADB | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 89 | 通知监听 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 90 | 画中画/悬浮窗 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 91 | 电池优化白名单 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 92 | Split APK / AAB | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 93 | CI 护栏 | ✅ | `scripts/ci-check.sh`（语法/单测/payload/版本一致性），本地 CI OK |
| 94 | SLSA / in-toto | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 95 | cosign/sigstore 签名 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 96 | SBOM | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 97 | Bazel 密封构建 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 98 | GitHub Actions 缓存 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 99 | beta 通道 | ✅ | `publish-github.sh` 支持 `DRY_RUN=1` / `PRERELEASE=1` |
| 100 | 原子发布+回滚 | ✅ | 残片守卫、删旧版、回读校验（见 `docs/RELEASE.md`） |
| 101 |  | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 102 |  | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 103 | 流式渲染/增量更新 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 104 | 虚拟列表 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 105 | 请求优先级 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 106 | 预取/预连接 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 107 | worker_threads | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 108 | NEON/SIMD | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 109 | CPU 亲和 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 110 | 热/冷分离 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 111 | 压缩传输 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |
| 112 | 自适应降级 | ⬜ | 未启动（P2/P3 或环境不适用，保留在清单） |

**统计**：✅ 21 / 🟡 1 / ⛔ 2 / ⬜ 88（共 112）
