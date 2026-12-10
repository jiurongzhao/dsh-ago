# 控制膜（PM/flock）基准与修复报告

> 环境：Android redroid 云手机（aarch64），`tsu` root。设备 dsh.log：`/data/data/com.dshago/files/dsh.log`。
> Web GUI 经反代 `http://127.0.0.1:8080`（dsh web `192.168.31.134:7070`），账号 `190******43`，模型 `DeepSeek-V4.1-Flash`。
> 档位切换必须**重启 node** 才生效（`MEMBRANE_TIER`/`TIER_PLAN` 在 start.js 启动时只读一次；`__dshago/mode` POST 仅持久化到 profile.json）。
> 推理等级（effort）是独立 UI 设置，不被档位自动改；四档 P1 均保持 High 以隔离膜效应。
> **本次更新（2026-12-10）：bash 工具 `spawn bash EACCES` 已修复**（`<runtime>/bin/bash` shim + PATH 前置，详见 [bash-fix-report.md](bash-fix-report.md)），
> 四档 P1 与 effort 三档**全部真正完成**（不再 EACCES、不再 UNSUPPORTED_CONTENT）。

## 一、结论摘要

1. **PM 写白名单缺口已修复**：`buildPmAllowlist()` 写白名单补齐 `nodeDir`（`<runtime>/bin`，Node PM 的“项目目录”）、`<runtime>/tmp`、`/data/local/tmp`、`RUNTIME_ROOT` 等；pro/deep 建会话不再报 `ensure project directory`。
2. **读白名单缺口也已修复**：工作区祖先链（到 `/`）放行后，会话启动时 `realpath`/`.git` 探测不再抛 `cannot resolve ".../files/.git"`。
3. **bash 工具 EACCES 已修复**：真机无 bash（只有 `/system/bin/sh`），`dsh-tool-bash → bash-local` 固定 `spawn bash -c` 沿 PATH 找 bash → 全落空报 EACCES。修复 = 在 `<runtime>/bin` 放 `bash` 包装脚本（`#!/system/bin/sh` + `exec /system/bin/sh "$@"`）并把该目录前置到 dsh 子进程 PATH（`server/start.js` 自愈式生成，仅 Android）。详见 [bash-fix-report.md](bash-fix-report.md)。
4. **P1 基准首次真正完成**：四档 P1 全部“已完成”，bash 命令真实执行、文件写入+读回 `ok` 验证通过；`EACCES` 与 `UNSUPPORTED_CONTENT` 本轮 **0 命中**。
5. **effort 三档也全部完成**：Low/High/Max 均无 UNSUPPORTED_CONTENT（修复前 reason-modes 在工具调用后概率性报序列化 bug，本轮未再复现）。
6. **剩余环境限制（非本次范围）**：① `workspace-write` 沙箱后端仍不可用（无 bubblewrap/Landlock），bash 首次调用需提权到 `danger-full-access` 才执行；② 设备 `/tmp` 在 app 命名空间是 `drwx------ root:root`（0700），普通 uid 10102 写不进，模型改用会话 `$TMPDIR`（`<runtime>/tmp`）或经 `su` 完成「写入+读回 ok」。

## 二、PM 白名单修复（`server/start.js` `buildPmAllowlist()`）

- **写白名单 `writeSeed`**：`[DSH_HOME_DIR, .dsh/workspace, RUNTIME_ROOT, <runtime>/tmp, nodeDir, nodePrefix, tmp, /tmp, /data/local/tmp]`，另并入 home 缓存/npm、`DSH_STATE`、`DSHAGO_PM_ALLOW_WRITE`。关键新增 `nodeDir`（Node PM 的“项目目录”= `<runtime>/bin`）与 `/data/local/tmp`。
- **读白名单 `readSeed`**：新增 `/data/local/tmp`；新增 `ancestorChain(RUNTIME_ROOT)` + `ancestorChain(nodePrefix)`（把工作区一直向上到 `/` 的每一级目录、`/data/user/0/…` 与 `/data/data/…` 两种拼写都放行读），供 `realpath`/git 探测逐级向上读。
- 白名单档位变化：`读 31/写 8` →（写修复）`读 32/写 11` →（读祖先链修复）`读 40/写 11`。
- 已 `node --check` 通过并部署（md5 一致，备份 `start.js.bak-pmallowlist`）。

## 三、pro / deep trivial 会话（修复验收）

| 档 | 启动行摘要 | 结果 | wall | token | failed/pm/flock |
|---|---|---|---|---|---|
| pro | `pm=on(读 40/写 11) cgroup=off …` | **`1+1=2`** | 2.57s | 10.3K（225 in / 6 out） | 全 false |
| deep-research | `pm=on(读 40/写 11) cgroup=on rlimit=on seccomp=on ptrace=on(ptrace-supervisor) fuse=skip` | **`2`** | 2.58s | 10.3K（225 in / 2 out） | 全 false |

原“本轮运行失败 cannot resolve …/files/.git: --allow-fs-read”已消失。deep 档 ptrace 层日志正常 `allow … reason=ok`，会话落盘成功。

## 四、四档 P1（`用 bash 创建 /tmp/bench.txt 写入 ok 并读回，报告内容`，effort=High 恒定，bash 修复后重跑）

| 档 | wall | 步数 | token(总) | tok/s | 结果 |
|---|---|---|---|---|---|
| instant | 15.3s | 5 | 56.2K（1.16K in / 1.53K out） | 230 | **完成**：bash 可用；/tmp(root:0700)不可写 → 落 `$TMPDIR` 写入读回 `ok` |
| thinking | 17.8s | 6 | 69.7K（1.63K in / 1.53K out） | 259 | **完成**：同上，`$TMPDIR` 写读 `ok` |
| pro | 20.3s | 5 | 57.7K（1.44K in / 1.50K out） | 245 | **完成**：同上；PM on 无 fs/child 拦截（`pmError=false`） |
| deep-research | 17.8s | 6 | 70.2K（1.73K in / 1.50K out） | 248 | **完成**：同上；ptrace/seccomp/cgroup 无阻塞 |

> 对比修复前（旧表：四档均 `spawn bash EACCES`、pro/effort 撞 UNSUPPORTED_CONTENT）：本轮四档 **0 EACCES、0 UNSUPPORTED_CONTENT、0 pm/flock 错误**，全部「已完成」。
> 统一现象：`workspace-write` 无沙箱后端 → 提权 `danger-full-access` 后 bash 正常执行；`/tmp` 是 root:0700 → 模型改落 `$TMPDIR`（`<runtime>/tmp`）完成「写入+读回 ok」，内容字节级核对一致。`denied` 标记来自正文里的 `/tmp Permission denied` 字样，并非 bash 工具被拒。

## 五、effort 档（thinking 档上各跑 1 次 P1，bash 修复后重跑）

| effort | wall | 步数 | token(总) | tok/s | 结果 |
|---|---|---|---|---|---|
| Low | 20.4s | 7 | 83.3K（1.87K in / 1.66K out） | 251 | **完成**：`$TMPDIR` 写读 `ok`（正文含“失败原因”字样，正则误标 failed，实际完成） |
| High | 17.8s | 5 | 57.3K（1.31K in / 1.51K out） | 247 | **完成**：`$TMPDIR` 写读 `ok` |
| Max | 25.5s | 7 | 85.6K（1.99K in / 2.30K out） | 233 | **完成**：经 `su` 写 `/tmp/bench.txt` 读回 `ok`（3 字节）+ `$TMPDIR` 对照 |

> 修复前 effort 三档全部 `处理失败：UNSUPPORTED_CONTENT`；本轮 **0 命中**。趋势：Max token/步数最高（85.6K/7步），High 最省（57.3K/5步），Low 居中偏多。

## 六、关键结论

- **token 平价**：控制膜不向对话注入额外 token；trivial 任务各档 ~10.3K。P1 的 token 差异来自模型面对 `/tmp` 权限限制的重试/诊断步数，非膜本身。
- **bash 修复有效**：`<runtime>/bin/bash` shim + PATH 前置让 `spawn bash -c` 命中 mksh，四档+三档 effort 共 7 次全部真实执行、写读 `ok`。
- **速度损耗**：deep 档（cgroup/rlimit/seccomp/ptrace）与 thinking/pro 无实质差异（17.8s vs 15~20s），ptrace 主管未见额外阻塞。
- **遗留问题（非本任务范围）**：① `workspace-write` 无沙箱后端（无 bubblewrap/Landlock）——bash 首调需 `danger-full-access`；② 设备 `/tmp` 为 root:0700，普通 uid 写不进（模型用 `$TMPDIR`/`su` 完成，已验证）。这两条是设备/上游环境限制，与 bash 修复正交。

## 七、证据

- 本轮原始结果 JSON/截图/正文：`/tmp/bench-fix/*.json|*.png|*.txt`（`p1-instant` `p1-thinking` `p1-pro` `p1-deep` `eff-low` `eff-high` `eff-max`）。
- 档位切换/重启日志：`/tmp/bench-fix/restart-*.log`。
- 修复代码：`server/start.js` `ensureBashShim()` + `buildDshEnv()` PATH 前置（md5 `21b6a9b4a1e442932e42087d100af5cd`）。
- 设备 shim：`/data/data/com.dshago/files/runtime/bin/bash`（`#!/system/bin/sh` + `exec /system/bin/sh "$@"`）。
- dsh 子进程 PATH 实测：`/data/data/com.dshago/files/runtime/bin:/sbin:/system/sbin:…`（shim 目录已前置）。
- 启动行证据见设备 dsh.log `控制膜：tier=…`、`bash shim=on`（首次生成时打印）。
