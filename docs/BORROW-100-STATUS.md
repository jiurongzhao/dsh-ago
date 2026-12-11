# 借鉴清单状态（滚动更新）

> 对应 `docs/BORROW-100.md`（112 条）。状态：✅ 已落地 / 🟡 部分 / ⛔ 评估后不做（附原因）/ ⬜ 未开始。

| # | 项 | 状态 | 证据/说明 |
|---|---|---|---|
| 12 | 原子 symlink/事务升级 | ✅ | `runtime.next`→`runtime` 换入 + `runtime.prev`；坏包注入回滚实测（29.8s 恢复 200） |
| 77 | 健康检查/自愈 | ✅ | 启动 20s 健康检查；看门狗 kill 后 5.6s 恢复 |
| 7 | 并行解压 | ✅ | 3 写线程，解压 6.24s→1.72s |
| 2 | 控制面版本化/capabilities | ✅ | `/v1/capabilities`（features/paths/endpoints） |
| 86 | APK 自更新 | ✅ | check/download 本机 HTTP 实测通过（225,676,315B，sha 与源一致）；安装器复用 KernelUpdater（已有实测路径） |
| 1 | V8 启动快照 | ⛔ | 设备 node：CJS 快照可用；ESM 入口不支持且 esbuild 转 CJS 失败（TLA：`import.meta.main` / `await import`）→ 与 #3 组合路线也阻断 |
| 3 | esbuild 单文件 | ⛔ | DSH 入口 ESM+top-level await，CJS 打包报错；ESM 单文件不减少解析成本 |
| 6 | 文档导航 | ✅ | `docs/FEATURES.md` |
| 71 | 可观测性（启动打点/内存/审计/子进程） | ✅ | `GET /__dshago/metrics`（v0.3.40），量化 dsh 冷启动 5.77s |
| 43 | token 轮换 | ✅ | `POST /v1/token/rotate`：旧 401 / 新 200（v0.3.41 真机验证） |
| 75 | 重试+抖动 | ✅ | AppUpdater 下载 3 次重试/指数退避/抖动（v0.3.42，500→200 实测） |
| 76 | 幂等 | ✅ | 同大小文件复用；size 校验（v0.3.42） |
| 35 | 磁盘预检 | ✅ | 解压前检查剩余空间（<1.1GB 跳过解压并保留旧引擎），避免 ENOSPC 半解压 |
| 13 | seccomp-bpf | 🟡 | deep 档 seccomp denylist（--import seccomp-shim.mjs），非白名单 |
| 14 | mount namespace | ✅ | rootfastd `unshare(CLONE_NEWNS)` + MS_PRIVATE；user ns 未做 |
| 44 | 出站 allowlist | ✅ | deep 档 ptrace connect 白名单（audit/enforce 可切） |
| 93 | CI 护栏 | ✅ | `scripts/ci-check.sh`（语法/单测/payload/版本一致性），本地 CI OK |
| 100 | 原子发布+回滚 | ✅ | `scripts/publish-github.sh`（残片守卫、删旧版、回读校验）；`docs/RELEASE.md` |
| 49 | 接口 schema/契约 | ✅ | `docs/schema/control-api.schema.json` + `docs/fixtures/*` + `scripts/check-control-api.mjs`（已入 CI） |
| 8 | 用户数据分层 | ✅ | `files/dsh-home` 与引擎解耦（修复回滚丢会话） |
| 27 | noatime | ✅ | rootfast 挂载 noatime |
| 25 | overlayfs | ✅ | rootfast overlay rootfs |
| 26 | tmpfs /tmp | ✅ | 512M |
| 65 | prompt/上下文缓存 | ⬜ | 依赖 DSH 官方能力，待评估 |
| 99 | beta 通道 | ✅ | `publish-github.sh` 支持 `DRY_RUN=1` / `PRERELEASE=1` |
| 100 | 原子发布+回滚 | ✅ | 残片守卫、删旧版、回读校验（见 `docs/RELEASE.md`） |
