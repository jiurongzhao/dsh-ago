# DSH AGO v0.3.39 发布说明（相对 v0.3.22）

## 引擎与冷启动
- 事务式引擎升级：staging 解压 → 原子换入 → 20s 健康检查 → 失败自动回滚（坏包/ENOSPC 实测通过）。
- 并行解压（3 写线程）：6.2s → **1.6s**。
- 用户数据解耦 `files/dsh-home`（升级/回滚不丢会话）。
- 磁盘预检（<1.1GB 跳过解压，保留旧引擎）。
- 硬链接去重：APK 225.7MB → **222.8MB**。

## 深控（deep-research 六层全开）
- 审计轮转（16MB × 3，`MEMBRANE_AUDIT_MAX_BYTES` / `MEMBRANE_AUDIT_KEEP`）。
- 四档热切换（`/__dshago/mode`，`policy-reload` 审计）。
- ptrace / seccomp / rlimit / cgroup / fuse / 膜 全 on（root 授予 + `dsh-home/fuse-su.enabled`）。
- 新增 `/v1/root-probe`（用户触发 root 探测）、`/v1/root-exec`（token 保护的本机 root 执行，诊断用）。

## 控制面 / 更新
- `/v1/capabilities`（features/paths/endpoints）。
- APK 自更新：check/download/安装器 + 残片守卫（本机 HTTP 实测 225MB + sha 一致）。
- CI 护栏 + 原子发布脚本（残片守卫、删旧版、回读校验）。

## 已知限制
- V8 快照/esbuild CJS 打包被 ESM + top-level await 阻断（冷启动依赖开机预热）。
- 本版 APK 222,776,347 B，sha256 `d52659809a5095adccbea82a8c934ab2e0fdc464b192b820d2d9c44f42fed9bf`。
