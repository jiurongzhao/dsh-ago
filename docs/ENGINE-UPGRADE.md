# 引擎事务升级（借鉴 #12）+ 健康检查（#77）

> 状态：2026-12-11 本地实现并真机验证；未发布。

## 做法

```
files/
├─ runtime/        ← 当前生效引擎（node + vendor + server + .dsh 用户数据）
├─ runtime.prev/   ← 上一版本，保留用于回滚（约 700MB）
└─ runtime.next/   ← 解压中的 staging（成功后原子换入）
```

1. 升级解压到 `runtime.next`（不再原地覆盖）；
2. 把旧 `runtime/.dsh` 移到 `runtime.next/.dsh`（用户数据跟随，不丢会话/凭据）；
3. 原子换入：`runtime → runtime.prev`、`runtime.next → runtime`；
4. 启动服务后做**健康检查**（20s 内 8080 就绪）；
5. 健康 → 保留 prev（下次升级时再替换）；不健康 → `runtime → runtime.bad`、`runtime.prev → runtime` 回滚并重启。

## 实测（v0.3.24）

- 强制重初始化：`已换入新 runtime（旧目录保留在 runtime.prev）`；
- `新 runtime 健康检查通过（20000ms 内 8080 就绪）`；
- boot 9.0s（含 6s 解压），8080=200；
- `runtime.prev` 699MB 完整（node_modules 存在），`.dsh` 会话目录保留；
- 标记写入 `{"version":"0.3.24","runtimeLen":…,"linuxLen":…}`。

## 限制

- 回滚分支（健康检查失败）已实现但尚未构造真实坏包触发，待做故障注入测试；
- 同时保留两份 runtime ≈ +700MB 磁盘（可加"成功后删 prev"策略）。

## 故障注入实测（2026-12-11）

构造坏 runtime（start.js 尾部语法错误）打包安装，删除标记强制重初始化：

```
[init] 已换入新 runtime（旧目录保留在 runtime.prev）
[init] 新 runtime 健康检查失败，开始回滚
[init] 已回滚到旧 runtime，重启服务
```

- 回滚后 8080=200，总耗时 29.8s（含 20s 健康超时）；
- `runtime.bad` 保留坏包现场，`runtime.prev` 换回为可用引擎；
- 随后重装正常 v0.3.25，boot 8.1s、200、标记 runtimeLen 更新 —— **回滚链路验证通过**。

## 并行解压（#7，v0.3.28）

- 多写线程：文件按 id 亲和到 3 条队列（同文件字节入同一队列，块级并行落盘）；
- 硬链接改为读取侧直接复制（避免并行下目标未落盘）；
- 实测解压：**6240ms → 1718ms（3.6×）**，20933 条目；boot 端到端 16.5s（冷页缓存）→ 热启 7.9s。

## 用户数据与引擎解耦（v0.3.29）

- 新布局：`files/dsh-home/`（DSH_HOME），**不随 runtime 目录替换**；
- 一次性迁移：`runtime/.dsh → files/dsh-home`（`EngineLayout.migrateUserData`）；
- root 与无 root 两条启动路径都设置 `DSH_HOME=filesDir/dsh-home`；
- 实测：v0.3.29 boot 5.8s、200，进程环境 `DSH_HOME=/data/user/0/com.dshago/files/dsh-home`；
- 修复了此前事务升级中把 `.dsh` 随引擎目录搬移、回滚时可能丢会话的缺陷。

## 回归验证（2026-12-11，v0.3.30）

- 审计轮转真机：临时把上限设 1024B，启动后 `audit-test.jsonl`(3280B) → `.1`，新文件 270B ✅
- 看门狗：`kill -9` node + dsh 子进程后，**5.6s** 内 8080 恢复 200 ✅
- 控制面 v1：`GET /v1/capabilities` 返回 features（engine_upgrade/rootfast/membrane/apk_update/deep_tier 全 true）、版本、路径、端点清单 ✅

## 硬链接去重（#29）与磁盘事故（2026-12-11）

- 扫描 vendor 881MB/63k 文件：6,090 个"重复"文件、192MB——但多为 **pnpm 已建的硬链接**；
  真正可去重仅 150 文件 / 7.1MB。
- `scripts/dedupe-hardlinks.py` 按 (size, mode, sha256) 去重并接入 `pack-runtime.sh`；
  tar 以 link 条目打包（154 条），APK 225.7MB → **222.8MB（−2.9MB）**。
- 解压端：硬链接改为**写线程结束后统一创建**（避免与并行写竞态）；创建失败自动退回复制。
- 期间发生 **ENOSPC**（/data 100%）：新 runtime 解压不完整 → 健康检查失败 → 自动回滚，服务未中断。
  根因是构建产物堆积 54 个 apkbuild 目录（36GB）；已清理旧目录，保留 v331–v333，/data 回到 35G 空闲。
- 清理后重装 v0.3.33：解压 1.6s、换入、健康检查通过、boot 4.4s、200，插件目录完整。
