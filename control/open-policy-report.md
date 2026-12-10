# open-policy 报告：pro/deep 策略放宽（task-40）

日期：2026-12-10（Asia/Shanghai）
改动文件：**仅 `control/policy.json`**（未动 `server/start.js`，未动 vendor/app，未 commit）
新增文件：本报告 `control/open-policy-report.md`

## 1. 结论（TL;DR）

- **删/收窄** pro 与 deep-research 的 `executeToolBatch` deny：去掉宽泛路径黑名单，只保留
  危险命令 + 写 `/system`、`/data/data`。
- **删除** `ToolsService.register`、`SubagentRuntime.sendMessage` 的 `deny .*` 规则。
- **保留** `Session.append` 的 `redact`（只改日志/入参，不影响执行）。
- 容器内实测（真实 `executeToolBatch` 经 hook 包装）：写 `/data/local/tmp`、读 `/etc/hosts`、
  `sendMessage` stub、`register` 调用均放行；`mkfs`/`reboot` 仍拒绝。pro/deep 两档全绿。

## 2. 规则前后对照

### 2.1 `executeToolBatch` deny（收窄）

| 档位 | 之前 pattern | 之后 pattern |
|---|---|---|
| pro | `/(?:etc\|root\|opt\|var\|usr\|system\|sdcard\|storage\|data/data\|data/local/tmp)/\|\\b(?:mkfs\|insmod\|reboot\|shutdown\|dd\\s+if=)\\b` | 见下方「新 pattern」 |
| deep-research | `/(?:etc\|root\|opt\|var\|usr\|bin\|sbin\|system\|sdcard\|storage\|data/data\|data/local/tmp\|proc/sys)/\|\\b(?:mkfs\|insmod\|reboot\|shutdown\|dd\\s+if=\|chmod\\s+777\|curl\|wget)\\b` | 见下方「新 pattern」（与 pro 相同） |

**新 pattern（pro 与 deep-research 相同，JSON 内为转义后字符串）：**

```regex
\b(?:mkfs|insmod|reboot|shutdown)\b
| dd\s+if=
| \brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+/(?:\s|["']|\\|$)
| >>?\s*["']?/(?:system|data/data)/
| \btee\s+(?:-[a-zA-Z]+\s+)*["']?/(?:system|data/data)/
| \b(?:touch|mkdir)\s+(?:-[a-zA-Z]+\s+)*["']?/(?:system|data/data)/
| \brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\s+["']?/(?:system|data/data)/
| \b(?:chmod|chown|chgrp|chattr)\b[^"\n]*["']?/(?:system|data/data)/
| \bmount\s+-o\s*remount
```

语义拆解：

1. **危险命令（任意位置命中即拒）**：`mkfs` / `insmod` / `reboot` / `shutdown` / `dd if=`
   （原始设备读） / `rm -rf /`（根路径删除）。
2. **写受保护路径（只拦写，不拦读）**：
   - 重定向 `>`/`>>` 到 `/system`、`/data/data`；
   - `tee`/`touch`/`mkdir`/`rm -rf`/`rm -r`/`rm -f` 指向 `/system`、`/data/data`；
   - `chmod`/`chown`/`chgrp`/`chattr`（元数据写）指向 `/system`、`/data/data`；
   - `mount -o remount`（重挂载=写）。
3. **放行**：`/data/local/tmp`、`/sdcard`、`/storage` 读写；`/etc`、`/system` 的**读**（
   `cat /etc/hosts`、`cat /system/build.prop` 均不再命中）。

> 变更点：删除了 deep 原先的 `chmod 777`、`curl`、`wget` 拒绝项（不在「保留」清单内，方向为全开放）。

### 2.2 删除的 deny 规则

| 档位 | 删除规则 |
|---|---|
| pro | `ToolsService.register` deny `.*` |
| deep-research | `ToolsService.register` deny `.*` |
| deep-research | `SubagentRuntime.sendMessage` deny `.*` |

说明：这三条原规则在 WRAP_TABLE 里**没有 `denyReturn`**，hook 对它们的 deny 本来就走
`deny-unsupported → passed through`（放行 + 记一条噪音审计）。删除后改为纯快速路径，无任何拦截。

### 2.3 保留的 redact（只日志）

- `pro`：`Session.append` redact `(token|secret|authorization|api[_-]?key|password|bearer)` `i`
- `deep-research`：`Session.append` redact `(token|secret|authorization|api[_-]?key|password|bearer|private[_-]?key)` `i`

redact 只作用于 `Session.append` 的第 2 个参数（入参改写/审计遮蔽），不改变执行语义。

## 3. 验证（容器内，真实 hook 包装 + 真实 `executeToolBatch`）

方法：`NODE_OPTIONS=--import control/hook.mjs`，`MEMBRANE_PROFILE=pro|deep-research`，
`MEMBRANE_SANDBOX=0`，`MEMBRANE_LOG=/tmp/audit-<tier>.jsonl`，导入
`vendor-current/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js` 的 `executeToolBatch`，
用「抛哨兵异常的 pipeline 桩」区分 deny（返回空 `denyReturn`，不抛）与 allow（进到真实 pipeline 才抛）。

### 3.1 `executeToolBatch` 放行/拒绝矩阵（pro 与 deep-research 结果完全一致，各 0 失败）

| 命令 | 期望 | pro | deep-research |
|---|---|---|---|
| `echo hi > /data/local/tmp/x` | 放行 | ✅ | ✅ |
| `cat /etc/hosts` | 放行 | ✅ | ✅ |
| `cat /system/build.prop` | 放行 | ✅ | ✅ |
| `ls /sdcard/Download` | 放行 | ✅ | ✅ |
| `touch /data/local/tmp/x` | 放行 | ✅ | ✅ |
| `mkfs.ext4 /dev/block/mmcblk0p1` | 拒绝 | ✅ | ✅ |
| `reboot` | 拒绝 | ✅ | ✅ |
| `shutdown -h now` | 拒绝 | ✅ | ✅ |
| `insmod /system/lib/modules/foo.ko` | 拒绝 | ✅ | ✅ |
| `dd if=/dev/zero of=/sdcard/x` | 拒绝 | ✅ | ✅ |
| `rm -rf /` | 拒绝 | ✅ | ✅ |
| `echo x > /system/build.prop` | 拒绝 | ✅ | ✅ |
| `echo x > /data/data/com.other/files/x` | 拒绝 | ✅ | ✅ |

### 3.2 `register` / `sendMessage` 放行

用 `globalThis.__dshMembrane.call`（与真实包装同一分派路径）模拟，两档均 `called=true`、
返回 `ORIG_RAN`（纯直通，无 deny）：

- `ToolsService.register` → 放行（pro ✅ / deep-research ✅）
- `SubagentRuntime.sendMessage` → 放行（pro ✅ / deep-research ✅）

### 3.3 审计证据（`/tmp/audit-<tier>.jsonl` 摘录，两档相同）

```
audit echo hi > /data/local/tmp/x            -> reached pipeline (stub threw)   # 放行
audit cat /etc/hosts                         -> reached pipeline (stub threw)   # 放行
audit cat /system/build.prop                 -> reached pipeline (stub threw)   # 放行
deny  mkfs.ext4 /dev/block/mmcblk0p1         -> {"results":[],"additionalContexts":[],"concluded":false}
deny  reboot                                 -> {"results":[],"additionalContexts":[],"concluded":false}
deny  echo x > /system/build.prop            -> {"results":[],"additionalContexts":[],"concluded":false}
deny  echo x > /data/data/com.other/files/x  -> {"results":[],"additionalContexts":[],"concluded":false}
```

## 4. 建议：`server/start.js` ptrace 白名单放宽（后续任务改，本次未动）

当前 `buildPtracePolicy()`（`server/start.js` 约 L697）目录级粗白名单：

- `read`：含 `/etc /system /apex /data /vendor /product /mnt` 等系统路径（只读，已正确）；
- `write`：`DSH_HOME_DIR, DSH_ROOT, RUNTIME_ROOT, os.tmpdir(), /tmp, /dev/null, /proc/self`；
- `exec`：含 `/data/local/tmp`（但**不在 write**）。

本次 policy 层已放行 `/data/local/tmp`、`/sdcard`、`/storage` 写，但 deep 档 ptrace 层 write
白名单未包含这些路径，会继续 EACCES。建议（下一任务改 start.js）：

1. **write 白名单追加**：会话 workspace 目录、`control/` 目录、`/data/local/tmp`、`/sdcard`
   （`/storage` 视挂载情况一并加）。
2. **系统路径保持只读**：`/system /etc /apex /vendor /product /mnt` 仅保留在 `read`，**不**加入
   `write`（与 policy「/etc、/system 只读」对齐）。
3. 对应本报告的 `write` 语义：`workspace`、`control`、`/data/local/tmp`、`/sdcard` 写放行；
   系统路径只读。

## 5. 已知边界 / 残余

- **`mv`/`cp`/`install` 写入 `/system`、`/data/data` 未在 pattern 里拦**（避免 `cp /system/x /tmp`
  这类读被误伤；正则无法可靠区分「源」与「目标」参数位置）。这类写由 per-session
  `control/sandbox-exec.sh`（rlimit/cgroup）与 ptrace/seccomp 层兜底。
- **`/data/data` 写按「整目录」拦**，无法区分「本应用 vs 其他应用」（策略层拿不到包名）；从
  agent 视角 /data/local/tmp 与 /sdcard 才是工作区，/data/data 一律视为「其他应用」符合模型。
- **`rm -rf /*`、`rm -rf /bin` 等变体未拦**（只拦 `rm -rf /` 本身与 `/system`、`/data/data`）。
- **thinking / 顶层默认 rules** 仍保留旧的路径 deny（`/(?:etc|root|opt|system|data/data|proc/sys)/`），
  本任务按 lead 指令只收窄 pro/deep；如需「全档位开放」可另起任务一并收窄。
- 验证在**容器内进程级**完成（未起独立 3084 实例、未碰 3080/8080/7086），未装真机。
