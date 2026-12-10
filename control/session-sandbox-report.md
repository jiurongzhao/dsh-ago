# session-sandbox — per-session bash 沙箱执行器落地报告（task-34/35）

> 目标：同一进程里，**deep-research / pro** 会话的 bash/exec 工具命令在真正执行前被改写为
> 「先过 `control/sandbox-exec.sh`」，从而在**子进程级**套上 rlimit（nofile 8192 / nproc 4096）、
> 尝试 cgroup（dsh-<session>，pids 512 / mem 1G / cpu 50%）并落审计；**instant / thinking** 会话完全
> 不改写。零修改 vendor/app，不 commit，未碰 3080/8080。

## 1. 接线点（hook 点）

`control/hook.mjs`（唯一代码，L2 ESM 膜，`NODE_OPTIONS=--import` 加载）。

- 改写函数（上一轮已落盘，本轮未动逻辑）：
  - `rewriteCallsForSandbox(input, tier, sessionId)` — L939：把 `input.calls` 里
    `name ∈ {bash,shell,terminal,exec}` 且 `arguments.command` 存在的 call，改写 command 为
    `exec <sh> <sandbox-exec.sh> --tier <t> --session <sid> --fallback-raw '<原命令>' <base64>`；
    不原地改 call 对象（只替换 `input.calls` 数组元素），JSON.parse 失败/空命令/已改写都跳过。
  - `sandboxContext()` — L982：只有 `spec.export==='executeToolBatch'` 且 tier ∈ {deep-research,pro}
    才返回上下文；instant/thinking 直接 null。
  - `applySandboxRewrite()` — L995：执行改写并写 `event:"sandbox", action:"rewrite"` 审计行。
  - `invokeSandboxed()` — L1012：`applySandboxRewrite` 后 `invokeWith`（失败无损回退）。
- **本轮接线**：`call()` 内新增统一分派闭包 `dispatch`（L1037）——
  `dispatch = (callArgs) => invokeSandboxed(spec, orig, thisArg, callArgs, newTarget, sessionId, plan)`，
  并把 `executeToolBatch` 路径上**所有 8 处**「真正执行原函数」的 `invokeWith(...)` 全部换成 `dispatch(...)`：
  无规则 fast-path（L1039）、generic 采样跳过（L1044）与 generic settle（L1056）、无命中规则（L1071）、
  deny-unsupported（L1084）、redact（L1090）、redact-unsupported（L1092）、audit（L1095）。
  `invokeSandboxed` 内部的 `invokeWith`（L1013）保持原样，避免自递归。
- 语义：`dispatch` 对非 executeToolBatch 的 export 走 `sandboxContext→null` 的零逻辑开销分支（原样 `invokeWith`）；
  deny 规则（危险路径）在 `dispatch` **之前**命中即 `denyReturn`，改写不会发生，与既有策略层完全兼容。

## 2. 改写示例（真实产物）

deep-research 会话里，`executeToolBatch` 收到 bash call
`{"command":"echo WIRE_TEST; ulimit -n"}` 后，`input.calls[0].arguments` 被改写成：

```
exec '/bin/sh' '/home/sfghhb/work/dsh-ago/control/sandbox-exec.sh' \
  --tier 'deep-research' --session 'wire-sess-1' \
  --fallback-raw 'echo WIRE_TEST; ulimit -n' ZWNobyBXSVJFX1RFU1Q7IHVsaW1pdCAtbg==
```

（`MEMBRANE_SANDBOX_SH=/bin/sh` 在 linux 容器；真机 bionic 用 `/system/bin/sh`。）同一 input 里的
`read` 工具 call **未改写**；instant 会话同一 bash call **原样**（无 `sandbox-exec.sh`、无 sandbox 审计行）。

## 3. 证据

### 3.1 接线（headless，hook 加载 + 直调 wrapped `executeToolBatch`）

| 项 | deep-research | instant |
| --- | --- | --- |
| `c1` bash command | **改写**（含 `sandbox-exec.sh --tier deep-research --session wire-sess-1`） | 原样 `echo WIRE_TEST; ulimit -n` |
| `c2` read call | 不变 | 不变 |
| 审计 | `{"event":"sandbox","action":"rewrite","sessionId":"wire-sess-1","tier":"deep-research","tierSource":"global","tools":1,...}` | 无 sandbox 行 |

`node --check control/hook.mjs` → 通过。

### 3.2 沙箱执行器（`sandbox-exec.sh`，`sh -n` 通过）

同一 probe 命令 `echo "nofile=$(ulimit -n) nproc=$(ulimit -p)"; grep -E 'pids|memory|cpu' /proc/self/cgroup`：

| 路径 | nofile | nproc | 审计 |
| --- | --- | --- | --- |
| deep（过 sandbox-exec.sh） | **8192** | **4096** | `{"session":"dsh-deep-sess","tier":"deep-research","mode":"sandbox-rlimit","cgroup":"dsh-dsh-deep-sess","exit":0,...}` |
| instant（plain `/bin/sh -c`，不经过脚本） | 32768 | unlimited | 无（instant 从不被改写） |

审计落盘默认改到 runtime 根 `.dsh/`（`$RUNTIME_ROOT/.dsh/session-sandbox-audit.jsonl`），
写失败只 `[session-sandbox] 审计写入失败…` 到 stderr，**不阻塞命令**；`DSHAGO_SANDBOX_AUDIT` 显式覆盖。
（上表 `cgroup:dsh-dsh-deep-sess` 的双前缀是我测试传的 sessionId 自带 `dsh-` 前缀；真实 hook 传的是会话 id，
脚本拼 `dsh-<session>`。）

### 3.3 容器双实例 boot（3081 instant / 3084 deep）

`dsh lib/bin.js web` 直起（`NODE_OPTIONS=--import control/hook.mjs`，独立 `DSH_HOME`），
token→cookie 握手后 root 均 **HTTP 200**、48163 字节、含 `__DSH_BOOT__`：

| 端口 | profile | rules | boot |
| --- | --- | --- | --- |
| 3081 | `profile=instant rules=5` | 5 | **200 / hasBoot=true** |
| 3084 | `profile=deep-research rules=18` | 18 | **200 / hasBoot=true** |

两实例日志均见 `wrapping @deepseek-ai/dsh-tools: executeToolBatch`（hook 生效）。验证后已 `kill`（未碰 3080/8080）。

### 3.4 打包

`scripts/pack-runtime.sh`：`control/` 必需清单与三处复制循环（staging / --loose）已加入
`sandbox-exec.sh`；`bash -n` 通过。改动未跑全量打 tar（体积大、非本任务要求），仅静态确认。

## 4. 限制（如实记录）

- **仅 bash/exec 类工具**（`bash|shell|terminal|exec`）经子进程沙箱；其它工具（read/write/…）
  仍在 dsh 进程内执行，不受本层约束（deny/redact 策略层照旧兜底）。
- **cgroup 需 root 且需 cgroupfs 可写**：本容器 `/sys/fs/cgroup/{pids,memory,cpu}` 即使 `su -c`（root）
  也 `mkdir: Permission denied`，故 deep 实测 mode=`sandbox-rlimit`（rlimit 生效、cgroup 落空、fail-open）。
  真机 Magisk 授权且 cgroup v1 挂载可写时才会得到 `mode=sandbox` + `/proc/<pid>/cgroup` 在 `dsh-<session>`。
- **rlimit 只降不升**：8192/4096 低于默认硬限（32768），可设；更高会被内核拒绝（脚本里 `|| log` 不阻塞）。
- **审计路径**：默认 runtime 根 `.dsh/`，回退 `$HOME/.dsh`、`/tmp`；写失败仅 stderr。
- **改写只影响交给 executeToolBatch 的 input**：模型可见的 tool/call 事件 arguments 不变；异常一律回退原命令。
- 开关：`MEMBRANE_SANDBOX=0` 全关；`MEMBRANE_SANDBOX_EXEC` 覆盖脚本路径；`MEMBRANE_SANDBOX_SH` 覆盖解释器。

## 5. task-38 单命令开销优化（改后实测）

真机基线（上一轮）：plain `sh -c true`×20=76ms；sandbox 无 cgroup=2271ms(~114ms/次)；
sandbox+su cgroup=6246ms(~312ms/次)。瓶颈是**每次命令都 `su -c` 建组 + 多个 `$(…)` 子 shell**
（`cd|pwd`×2、`dirname`×2、审计 `tr|cut|tr|sed|dirname|mkdir|date` 串、cleanup 再 `su -c`）。

### 5.1 改动（`control/sandbox-exec.sh`）

1. **cgroup 缓存（首次 su，后续免 su）**：首次 deep 命令用 `su -c` 建
   `/sys/fs/cgroup/{pids,memory,cpu,cpuacct}/dsh-<session>`、设限（pids 512 / mem 1G / cpu 50%）、
   把本脚本 `$$` 写入各 `cgroup.procs` 后 `chmod 666`（= 缓存标记）。后续命令走快速路径：
   `[ -w …/cgroup.procs ]` 命中即直接 `printf '%s' $$ > cgroup.procs`（免 su）；直写失败自愈回落 su。
   **cgroup 目录不再 rmdir**（保留作缓存），故 cleanup 整个删掉（少一次 su）。
2. **少子 shell**：`SELF_DIR/RUNTIME_ROOT` 改用 `${0%/*}` / `${SELF_DIR%/*}` 参数展开
   （去掉 `cd|pwd|dirname` 各 2 次 fork）；审计目录解析 `${_cand%/*}` 去掉 `dirname` fork；
   `safe_name` 由 `tr|cut` 缩为单 `tr`。
3. **base64 单次解码**：保持 `printf|base64 -d` 单层（hook 只编码一次，无重复解码）。
4. **审计单次 `>>`**：目录只在 `resolve_audit_file` mkdir 一次，`audit_append` 不再每次
   `mkdir -p $(dirname)`；CMD 转义由「tr|cut + tr|sed」四进程缩为「单 `cut` + 单 `sed`」。
5. **ulimit 按需**：`ulimit -n/-p` 只对 `deep-research|pro` 档执行（其它档 0 开销）。

### 5.2 容器实测（20×true，`sh -n`/`bash -n` 通过）

| 路径 | 改前 | 改后 | 目标 |
| --- | --- | --- | --- |
| plain `sh -c true`×20 | 22ms (~1ms/次) | 22ms (~1ms/次) | — |
| 无 cgroup（CG_ROOT 缺失，跳过 su） | 889ms (~44ms/次) | **370ms (~18ms/次)** | ≤30ms/次 ✅ |
| cgroup 可用：**首次**（su 建组+chmod 666） | 每次 su ~76ms/次 | **42ms（仅一次）** | — |
| cgroup 可用：**首次后**（直写 cgroup.procs） | 每次 su ~76ms/次 | **379ms/20 (~18ms/次)** | ≤60ms/次 ✅ |

（容器 fork 开销低于真机，绝对数偏小；相对优化=固定 fork 数从 ~21 降到 ~6。）

证据：
- **免 su 实证**：把 PATH 里的 `su` 换成记账 stub，20 次 warm 命令 `su` 被调用 **0 次**，
  且审计 `mode=sandbox`（说明直写 cgroup.procs 成功、未回退）。
- **chmod 666 实证**：首次后 `ls -l` 三个 `cgroup.procs` 均 `-rw-rw-rw-`（缓存标记生效）。
- **fail-open 实证**：真容器 `/sys/fs/cgroup` 只读（su 在、mkdir 拒）→ `mode=sandbox-rlimit`、rc=0；
  CG_ROOT 缺失 → 跳过 su；base64 空+有 fallback → 原命令执行；空+无 fallback → exit 127 且审计落盘。
- **JSON 转义实证**：含 `"`、`\`、`\n` 的命令审计行 `python3 json.loads` 校验通过。

### 5.3 打包确认

`scripts/pack-runtime.sh` 已在必需清单（L178）与 staging（L309）/ --loose（L401）两处复制循环包含
`sandbox-exec.sh`，本次脚本改动无需改 pack（文件名不变）；`sh -n` 通过。未跑全量 tar（体积大、非本任务要求）。
