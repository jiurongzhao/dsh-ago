# DSH AGO v0.3.36 发布说明（相对 v0.3.22）

## 冷启动与引擎
- **事务式引擎升级**：解压到 staging → 原子换入 → 20s 健康检查 → 失败自动回滚（坏包/ENOSPC 实测均自动回滚，服务不中断）。
- **并行解压**：3 写线程，runtime 解压 6.2s → **1.6s**。
- **用户数据解耦**：`files/dsh-home` 不再随引擎替换（修复回滚可能丢会话的风险）。
- **磁盘预检**：剩余空间 <1.1GB 时跳过解压并保留旧引擎。
- **硬链接去重**：APK 225.7MB → **222.8MB**。

## 深控
- 审计日志轮转（16MB × 3，env 可调），真机验证。
- 四档热切换（`/__dshago/mode`），`policy-reload` 审计。
- deep 档真机：ptrace/seccomp/rlimit on；root 授予后 **cgroup=on**（pids 512 / mem 1G / cpu 50%）；fuse 因 mount 权限已知限制（文档记录）。
- 新增 `/v1/root-probe`（用户触发 root 状态探测）。

## 更新与发布
- APK 自更新：检查/下载/安装器 + 残片守卫；本机 HTTP 实测下载 225MB + sha 校验。
- 控制面 v1：`/v1/capabilities`（features/paths/endpoints）。
- CI 护栏（`scripts/ci-check.sh`）与原子发布脚本（`scripts/publish-github.sh`，残片守卫/回读校验）。

## 已知限制
- V8 快照/esbuild CJS 打包阻断（ESM + top-level await），冷启动依赖开机预热。
- fuse 路径视图需 CAP_SYS_ADMIN，App uid 无法 mount（deep 档自动跳过）。
