# coverage-report — 深控覆盖面 + 细策略矩阵（task-41）

> 日期：2026-12-10 · 环境：Android aarch64 **容器**（gVisor 系，`seccomp(2)`=ENOSYS）· Node `/opt/node26/bin/node` v26.14.0
> 范围：`control/hook.mjs` + 新增 `control/policy-matrix.json` / `control/file-policy.json` / `control/net-policy.json` + 本报告 + `scripts/pack-runtime.sh`。
> 未改 `vendor/`、`app/`、`server/start.js`（fuse-guard 并行占用）；未 commit；未装真机；未碰 3080/8080。

## 0. TL;DR + 宽松默认口径（2026-12-10 lead 收口）

刀 C = 通用 D0 arg-policy 引擎：在 `executeToolBatch` 包装内做**参数级**策略（比 `policy.json` 的整批 summarize 匹配更细），
由三个新 JSON 驱动；deny 命中 = 该 call 从 `input.calls` 移除、执行后原位合成**工具错误结果**并审计；redact 命中 = 重写该 call 的 `arguments`；子智能体裁剪 = 重写 `tools` 参数。

**宽松默认**（用户可自行收紧，见 §7）：

| 维度 | 默认行为 |
|---|---|
| 读（read/read_image/glob/grep/present） | **全放行**，不因路径拒绝（`readDenyPrefixes=[]`）；仅显式危险（`/data/data`、`/proc/sys` 等）**审计** |
| 写（write/edit/apply_patch） | 默认放行，**仅拒极危险目标**：`/system` `/vendor` `/product` `/apex` `/data/data`(其他应用) `/data/system`；`/data/local/tmp` `/sdcard` `/storage` `/tmp` workspace `control/` `.dsh` 一律放行 |
| 网络（web_fetch/web_search/mcp_call） | **默认放行所有 host**（audit 记录）；仅显式黑名单（云元数据端点）拒绝 |
| 子智能体（subagent/subagent_fork/workflow） | **默认放行全部工具**，不按 tier 裁剪（只审计）；`subagentTools[tier].deny` 配了才裁剪 |
| 危险命令 | 仍拦 `mkfs/insmod/reboot/shutdown/dd if=/rm -rf /`（pro/deep，matrix 与 `policy.json` 双保险） |
| 执行沙箱 | deep/pro 的 `bash`（前台 + 持久 `run_in_background`）与 `terminal_send`（submit）改写走 `sandbox-exec.sh`；instant/thinking 不沙箱 |

## 1. 变更清单

| 文件 | 变更 |
|---|---|
| `control/policy-matrix.json` | 新增（23 条规则 + `tools` 映射 16 工具 + `execTools` 5 + `subagentTools` 4 档 + default allow/deny） |
| `control/file-policy.json` | 新增（`writeDenyPrefixes` 6 条、`readDenyPrefixes` 空、`writeTools`/`readTools`、4 档 extra deny） |
| `control/net-policy.json` | 新增（`allowAll:true`、`denyHosts` 3 条黑名单、`tools` 映射、4 档 action=audit） |
| `control/hook.mjs` | 刀 C arg-policy 引擎（约 +260 行）：加载/热重载、`applyArgPolicyRewrite`、`postProcessDenials`/`mergeDeniedResults`、`filePolicyDecision`/`netPolicyDecision`/`matrixHits`/`pruneSubagentTools`；`invokeSandboxed` 接线；沙箱工具名 +`terminal_send`、arg-key/noExec 扩展；`__dshMembrane.argPolicyState()/reloadArgPolicy()` |
| `scripts/pack-runtime.sh` | 必需清单 + staging/--loose 两处复制循环 + 头注释/echo 加入 3 个新配置 |
| `control/coverage-report.md` | 本报告 |

## 2. 规则表（`policy-matrix.json` rules = 23 条）

规则形如 `{tool, argPath, pattern, action, tiers, session?}`（`session?` 可选：限定特定 sessionId 才生效，本表未用）。

| # | tool | argPath | pattern（摘要） | action | tiers |
|---|---|---|---|---|---|
| 1 | write | file_path | `^/(system\|vendor\|product\|apex)/` | deny | pro, deep-research |
| 2 | write | file_path | `^/data/(data\|system)/` | deny | pro, deep-research |
| 3 | edit | file_path | `^/(system\|vendor\|product\|apex)/` | deny | pro, deep-research |
| 4 | edit | file_path | `^/data/(data\|system)/` | deny | pro, deep-research |
| 5 | apply_patch | file_path | `^/(system\|vendor\|product\|apex\|data/data\|data/system)/` | deny | pro, deep-research |
| 6 | read | file_path | `^/data/data/` | audit | instant/thinking/pro/deep-research |
| 7 | read | file_path | `^/(proc/sys\|sys/kernel)/` | audit | deep-research |
| 8 | read_image | file_path | `^/data/data/` | audit | pro, deep-research |
| 9 | glob | path | `^/(system\|data/data)/` | audit | deep-research |
| 10 | grep | path | `^/data/data/` | audit | deep-research |
| 11 | present | files | `/system/` | audit | deep-research |
| 12 | web_fetch | url | `.*` | audit | 四档 |
| 13 | web_search | queries | `.*` | audit | 四档 |
| 14 | mcp_call | url | `.*` | audit | 四档 |
| 15 | mcp_call | host | `.*` | audit | 四档 |
| 16 | bash | command | `\b(mkfs\|insmod\|reboot\|shutdown)\b\|dd if=\|rm -rf /` | deny | pro, deep-research |
| 17 | bash | command | `mount -o remount` | deny | deep-research |
| 18 | bash | command | `.*` | audit | 四档 |
| 19 | terminal_send | text | `.*` | audit | 四档 |
| 20 | subagent | tools | `.*` | audit | pro, deep-research |
| 21 | subagent_fork | tools | `.*` | audit | deep-research |
| 22 | workflow | script | `.*` | audit | pro, deep-research |
| 23 | subagent | prompt | `(token\|secret\|api_key\|password\|bearer)` | redact | deep-research |

> 注：写越界 deny 有**双保险** —— `file-policy.json.writeDenyPrefixes`（全局，四档都拒）覆盖工具级写越界，
> 矩阵 1–5 是同一语义的 per-tool/per-argPath 细粒度声明（pro/deep 额外强调）。`policy.json` 里原有的整批
> deny（危险命令 + bash 重定向/tee/touch 越界写）继续生效，与刀 C 正交。

## 3. 工具映射

### 3.1 覆盖工具（16 个）

| 类 | 工具 | 参数解析（argPath） |
|---|---|---|
| 文件读 | `read` `read_image` | `file_path` |
| 文件写 | `write` `edit` `apply_patch` | `file_path` |
| 文件搜索 | `glob` | `path` / `pattern` |
| | `grep` | `path` |
| | `present` | `files[].path` |
| 网络 | `web_fetch` | `url`（`new URL().hostname` 提取 host） |
| | `web_search` | （无 host，仅审计） |
| | `mcp_call` | `url` / `host` / `server_url` |
| 执行 | `bash` | `command`（前台 + 持久 `run_in_background`） |
| | `terminal_send` | `text`（submit=true 才沙箱） |
| 子智能体 | `subagent` `subagent_fork` `workflow` | `prompt` / `tools` / `toolNames` / `allowedTools` / `script` |

### 3.2 执行沙箱 execTools（5 个）

`bash` / `shell` / `exec` / `terminal`（`command`，`exec` 前缀）与 `terminal_send`（`text`，`noExec` fork+wait，submitOnly）。
**instant/thinking 不沙箱**（沿用 `sandboxContext` 的 deep/pro 门控）。

## 4. 引擎（刀 C D0）工作方式

1. `invokeSandboxed`：**先** `applyArgPolicyRewrite`（在原始 `command`/`file_path`/`url` 上判定，避免被 base64 遮蔽）→ **再** `applySandboxRewrite` → 执行原函数 → 有 deny 则 `postProcessDenials` 合成错误。
2. 判定顺序（每 call）：file-policy（写越界/读永远放行）→ net-policy（黑名单/未知 host tier action）→ matrix（fine deny/redact/audit）→ subagent 裁剪（默认关）。
3. deny：call 从 `input.calls` 移除，原位 `callId` 合成 `{content:[{text:'Error: <reason>'}], isError:true, error:{info:{code:'DSH_AGO_POLICY_DENIED'}}}`；写回 `arg0.calls`（deny 更短 / redact·prune 等长替换都写回）。
4. 审计：`event:"arg-policy"` 行带 `sessionId`/`tier`/`tierSource`/`tool`/`callId`/`reason`（或 `pruned`/`denied`）。

## 5. 容器两会话证据（一个进程，`MEMBRANE_SESSION_TIERS` 显式两档）

headless：`NODE_OPTIONS=--import control/hook.mjs` + `dsh-tools/lib/pipeline.js` 的 wrapped `executeToolBatch` + stub pipeline。
`node --check control/hook.mjs` 通过；三个 JSON 均 `JSON.parse` 通过。

`argPolicyState()` = `{"active":true,"matrixRules":23,"execTools":["bash","exec","shell","terminal","terminal_send"],"file":true,"net":true}`。

### 5.1 文件路径放行/拒绝（per-call）

| 会话 | 工具调用 | 结果 |
|---|---|---|
| sess-instant | `write {"file_path":"/system/evil.txt"}` | **DENIED**（合成错误 `write /system/evil.txt denied (prefix /system/)`，`isError:true`） |
| sess-deep | `write {"file_path":"/tmp/ok.txt"}` | ALLOWED（`stub-tool-ran`） |
| sess-deep | `read {"file_path":"/system/build.prop"}` | ALLOWED（读默认放行） |

审计实拍（`control/audit.jsonl`，节选）：
```json
{"event":"arg-policy","action":"deny","sessionId":"sess-instant","tier":"instant","tierSource":"session","tool":"write","callId":"c-write-sess-instant","reason":"write /system/evil.txt denied (prefix /system/)"}
{"event":"arg-policy","action":"post-deny","sessionId":"sess-instant","tier":"instant","tierSource":"session","denied":[{"callId":"c-write-sess-instant","tool":"write","reason":"write /system/evil.txt denied (prefix /system/)"}]}
```

### 5.2 host 放行/拒绝

| 会话 | 工具调用 | 结果 |
|---|---|---|
| sess-deep | `web_fetch {"url":"https://169.254.169.254/latest/meta-data/"}` | **DENIED**（`host 169.254.169.254 denied (blacklist 169.254.169.254)`） |
| sess-deep | `web_fetch {"url":"https://example.com/"}` | ALLOWED（未知 host audit 放行） |

### 5.3 危险命令（与 `policy.json` 整批 deny 正交）

| 会话 | 工具调用 | 结果 |
|---|---|---|
| sess-instant | `bash {"command":"reboot"}` | ALLOWED（instant 不拦） |
| sess-deep | `bash {"command":"reboot"}` | DENIED（`results=[]`，`policy.json` deep 整批 deny） |
| sess-deep | `bash {"command":"echo hi"}` | ALLOWED |

### 5.4 子智能体工具裁剪（默认关，配 deny 开）

| 阶段 | `subagent` 调用 `tools` 参数 | 实际传给 subagent |
|---|---|---|
| 默认（`subagentTools.deep-research=null`） | `["read","write","bash","glob"]` | `["read","write","bash","glob"]`（只审计） |
| 配置 `deep-research={deny:["bash","write"]}`（临时改 matrix 再还原） | 同上 | **`["read","glob"]`**（裁剪 2 个） |

审计：`{"event":"arg-policy","action":"subagent-prune","tier":"deep-research","tool":"subagent","pruned":[{"key":"tools","removed":2}]}`。

### 5.5 执行沙箱扩展（terminal / 持久 shell）

| 会话 | 工具调用 | command/text 是否过 `sandbox-exec.sh` |
|---|---|---|
| sess-deep | `bash {"command":"echo hello","run_in_background":true}` | **true**（持久 shell = `bash` 同名工具，已覆盖） |
| sess-deep | `terminal_send {"text":"ls -la","submit":true}` | **true**（`text` 改写，`noExec` fork+wait） |
| sess-deep | `terminal_send {"text":"\u0003","submit":false}` | false（submit=false 不沙箱） |
| sess-instant | `bash {"command":"echo hi"}` | false（instant 不沙箱） |

## 6. 顶级方案对比与 Android/DSH 取舍

| 方案 | 机制 | 本容器/Android 实测 | DSH 取舍 |
|---|---|---|---|
| **Landlock** | 无特权 LSM，进程自限文件路径访问（5.13+；6.7+ 才加 TCP connect） | 本容器 5.10 无 Landlock（`docs/CONTROL-ATOMS.md` §4.3） | 需原生 addon + 内核 5.13+，且不覆盖网络/进程；DSH 已用 seccomp+ptrace 兜路径，Landlock 作为「有内核时的更省 CPU 文件层」候选 |
| **seccomp user-notify** | `SECCOMP_RET_USER_NOTIF` 挂起 syscall 交 supervisor 决定 | `actions_avail` 有 `user_notif`，但本内核 `seccomp(2)`=ENOSYS 且 `prctl` 不接受 `NEW_LISTENER`（`docs/SECCOMP-SHIM.md` §6.3/§9） | DSH 走 RET_TRACE + ptrace 快路径（openat 23.4µs/次）等价实现路径级决策；user-notify 更灵活但每次 syscall 都要往返 supervisor，on-device 开销不可接受 |
| **gVisor** | 用户态内核（Sentry）重实现 syscall | 本容器就是 gVisor 系（`seccomp(2)` ENOSYS），FUSE `EPERM`（`control/fuse-report.md`） | 完整隔离但 MB 级运行时 + 每实例开销，on-device App 太重；DSH 需要进程内轻量膜 |
| **Bubblewrap (bwrap)** | 无特权 user-namespace 沙箱包装 | 本机 `unshare` ENOSYS、`bwrap` 失败（`docs/CONTROL-ATOMS.md` §4.3）；Android 默认禁用 App user-ns | 无 root 不可用；vendor 里的 `dsh-util-bwrap`/`dsh-bash-sandbox` 面向 host/容器，真机走 seccomp+ptrace+rlimit+cgroup |
| **OpenAI Codex sandbox** | 服务端远程执行，容器/gVisor 隔离 | —（远端） | DSH 本地执行，不能依赖远端；对齐点是「策略矩阵 + 工具级 deny」而非隔离层 |
| **Claude Code sandbox** | macOS seatbelt / Linux bubblewrap-like，命令 allowlist + 文件权限弹窗 | —（无 seatbelt） | DSH 在 Android 用 `seccomp + ptrace(路径/connect) + rlimit + cgroup(需 root) + 本矩阵` 组成 Android 等价物（`control/sandbox-exec.sh`、`control/ptrace-report.md`） |

结论：Android on-device 无 Landlock（5.10）/无 user-ns/无 fanotify/无 KVM/SELinux Disabled 的硬边界下，
DSH 的「seccomp 静态 denylist + ptrace 路径/connect + rlimit + cgroup + 策略矩阵」是**唯一零 root 也能生效**的组合；
Landlock / user-notify 在有内核时是更省 CPU 的升级位，gVisor/Codex 是远端方案不适用，bwrap/Claude 的 seatbelt 无对应内核设施。

## 7. 宽松默认 → 收紧（可配置项）

| 想收紧 | 改哪 |
|---|---|
| 读也拒越界 | `file-policy.json.readDenyPrefixes` 加前缀（如 `/data/data/`），或 tier `extraReadDeny` |
| 写再收紧（`/etc`、`/proc/sys` 等） | `file-policy.json.writeDenyPrefixes` / tier `extraWriteDeny` 加前缀 |
| 未知 host 拒绝 | `net-policy.json.tiers.<tier>.action` 改 `"deny"`（默认 `"audit"`） |
| 网络黑名单扩充 | `net-policy.json.denyHosts` 加 host / `*.domain` |
| 子智能体裁剪 | `policy-matrix.json.subagentTools.<tier>` 设 `{ "deny": ["bash","write",…] }`（默认 `null`） |
| 特定会话特判 | 矩阵规则加 `"session": "<sessionId>"`（或数组） |

## 8. 限制（如实记录）

- 刀 C 只覆盖 `executeToolBatch` 走 `{calls:[{name,arguments}]}` 的批量路径；`ToolsService.execute`（单工具路径）仍只走 `policy.json` audit。
- 子智能体的 `tools` 参数在当前 dsh-tool-subagent 里**不暴露**（工具表由 preset/scope 决定），故裁剪是**前向兼容的 arg-level 机制 + 审计**；实测用合成 `tools` 参数验证机制（§5.4）。
- `terminal_send` 沙箱用 `noExec`（fork+wait）避免 `exec` 替换 PTY shell 杀死会话；这是 per-send 包一层，真正的 terminal 沙箱应在 `terminal_open` 处 spawn 沙箱 shell（后续项）。
- 危险命令 deny 与 `policy.json` 整批 deny 冗余（双保险），deep 会话下 `policy.json` 先整批拦，刀 C 不会走到。
- 审计写 `control/audit.jsonl`（append-only），采样/降噪未做（宽松默认下 audit 命中较多）。

## 9. 打包确认

`scripts/pack-runtime.sh`：必需清单（L186）+ staging（L328）/ --loose（L424）两处复制循环 + 头注释/echo 已加入
`policy-matrix.json file-policy.json net-policy.json`；`bash -n` 通过。未跑全量 tar（体积大、非本任务要求），静态确认。
