# App 控制膜接入（tier → App 启动链）实测报告

产物：`server/start.js`、`control/hook.mjs`、`control/policy.json`、`control/pm-shim.mjs`（新）、
`scripts/pack-runtime.sh`、`scripts/release-runtime.sh`、本文件。
日期：2026-12-10。HEAD 基线 `f844afc`（未 commit）。运行环境：Android aarch64 容器内本机实例，
proxy **3084** → upstream **7084**（未碰 3080 / 8080），未上真机、未改 vendor / app 源码。

一句话结论：**四档（instant / thinking / pro / deep-research）都能在 3084 起成 HTTP 200（上游 401 = 需要会话）**，
档位从 `control/profile.json` 决定，子进程 `NODE_OPTIONS` 只带控制膜与 PM flags，PM / cgroup / preload 三档分级收紧；
代价是通用采样档启动只比基线多 **+1.4–1.9 s（3.0 s → 4.4–4.9 s）**（产品默认采样 1/200，见 §4）。
深控（cgroup / ptrace / FUSE）在没有 root 时**安静降级**：不调 `deep-cgroup.sh`、不触发 su、不向用户弹任何权限请求（见 §6.1）。

---

## 1. 接入链路（一次启动发生了什么）

| 步骤 | 代码位置 | 行为 |
| --- | --- | --- |
| 读档位 | `server/start.js` `modeProfileFile()` / `readModeProfile()` | `DSHAGO_PROFILE_FILE` 优先；否则 `<DSH_ROOT>/control/profile.json`。文件缺失 / 坏 JSON / 档位非法 → **默认 thinking**（页首首次打开也能拿到可用档位） |
| 档位 → 计划 | `TIER_PLANS` | 四档决定 `profile` 名、`generic` 采样、`sample`、`pm`、`cgroup`、`preload` |
| 找膜文件 | `resolveControlDir()` | `DSHAGO_CONTROL_DIR` → `<DSH_ROOT>/control` → 仓库 `control/` |
| 找 runtime 根 | `resolveRuntimeRoot()` | 同时支持「仓库内 runtime」与「App 部署 runtime」两种布局 |
| 装子进程环境 | `buildDshEnv(plan)` | `NODE_OPTIONS=--import <control>/hook.mjs`（PM 档再加 `--import <control>/pm-shim.mjs`）；`MEMBRANE_PROFILE` / `MEMBRANE_TIER`；generic 档加 `MEMBRANE_GENERIC=1`、`MEMBRANE_SAMPLE`、`MEMBRANE_ATOMS`；instant 档显式删除这三项，避免从父进程继承 |
| PM flags | `buildPmAllowlist()` | pro / deep 追加 `--permission --allow-fs-read … --allow-fs-write … --allow-child-process --allow-worker --allow-addons --allow-net`（读 33 条 / 写 9 条） |
| cgroup | `attachDeepCgroup(pid)` | deep 档在 spawn 后 **create → limits → attach PID --tree**（见 §6）；**仅 `DSHAGO_ROOT_STATE=GRANTED` 时才调用**，否则安静降级（见 §6.1） |
| preload | `resolvePreloadSo()` | deep 档 `<runtime>/native/preload/*.so`（或 `DSHAGO_PRELOAD_SO`），前置写进 `LD_PRELOAD` |
| 启动日志 | `[start] 控制膜：…` / `[start] 膜文件：…` | 每次启动一行，含 tier / profile / generic / pm / cgroup / preload 与审计路径 |

**生效时机**：`POST /mode` 只写 `profile.json`，**进程级收紧（PM / cgroup / preload / generic 开关）下次启动生效**
（子进程环境在 spawn 时固定）。规则集本身是热的：`hook.mjs` 用 `fs.watch(HOOK_DIR)` 监听
`policy.json` 与 `profile.json`，改动后 60 ms 内重载并写一条 `event:"policy-reload"`，无需重启。

### 1.1 档位表

| 档位 | profile | 规则数 | 通用采样 | PM | cgroup | LD_PRELOAD |
| --- | --- | --- | --- | --- | --- | --- |
| instant | instant | 5（审计） | off | off | off | off |
| thinking | thinking | 9（1 deny + 1 redact + 7 审计） | 1/200 | off | off | off |
| pro | pro | 13 | 1/200 | **on** | off | off |
| deep-research | deep-research | 18 | 1/200 | **on** | **on** | **条件**（有产物才注入） |

规则集内容见 `control/policy.json`（`profiles` 段；顶层 `rules` 仍等于 thinking 集，保留作旧格式 / 兜底语义）。

---

## 2. 四档实测（每档 3 次，proxy 每轮都等到终态）

| 档 | boot 中位 ms（min–max） | 相对基线 | 规则数 | 审计行数/次 | PM | cgroup 命中 | preload | proxy / upstream |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 基线（改动前 `start.js`，无膜） | **3014**（2863–3095） | — | — | 0 | — | — | — | 200 / 401 |
| instant | **3125**（3111–3167） | +111 ms（+3.7%） | 5 | **1**（仅 policy-reload） | off | 0 | off | 200 / 401 |
| thinking | **4401**（4363–4603） | +1387 ms（+46%） | 9 | 2251–2258 | off | 0 | off | 200 / 401 |
| pro | **4633**（4586–4727） | +1619 ms（+54%） | 13 | 2346–2348 | **on** | 0 | off | 200 / 401 |
| deep-research | **4994**（4944–5180） | +1980 ms（+66%） | 18 | 4502–4502 | **on** | **3/3 控制器**（仅 root 授予时） | 条件跳过 | 200 / 401 |

- 行数差异是**结构性**的：instant 不含采样（每次启动 1 行）；thinking / pro 的 ~2.25k–2.35k 行基本就是 1/200 的通用采样行；
  deep 的 4502 行里除了 ~2.9k 采样行还有 ~1.6k **规则审计**——deep 档那几条热规则（`Fiber._execute`、compaction、subagent、
  `SessionStore.flush`）是**按调用审计、不采样**，所以降低采样密度不会让 deep 的行数等比下降（200 下 deep 仍是 thinking 的 ~2 倍）。
- 行类型按字段直接可辨（最终快照实测）：`"atom":"d0.export.…"` = 通用采样行（带 `sample` / `sampleIndex`）；
  `"action"` = 规则命中行（`audit` / `deny` / `redact`）；每份审计首行固定是 `event:"policy-reload"`
  （含 `profile` / `requestedProfile` / `source` / `generic` / `rules`），可据此确认生效档位。
  thinking 2918 行 = 2917 采样 + 1 reload；deep 5201 行 = 2953 采样 + 2247 规则 + 1 reload。
- 上表行数是「boot 到第一个 200 为止」的计数；页面首次请求还会继续追加（thinking 2254 → 2918 行就是这一次请求的增量）。
- deep 行的 cgroup 一栏取决于 root：**默认（`DSHAGO_ROOT_STATE` 未授予）安静降级、不 attach**，实测 4944/5180/4994 ms；
  只有显式 `DSHAGO_ROOT_STATE=GRANTED` 才 attach（3 个控制器命中，单轮 5220 ms，即 attach 本身约 +0.2 s，见 §6.1）。
- 所有轮次都用**全新临时 DSH_HOME**（不继承上一次的 profile / 会话），避免"上次已经预热"导致数字失真。

### 2.1 审计 sink 规则

| 档 | `MEMBRANE_LOG` 未设置时的默认 sink | 理由 |
| --- | --- | --- |
| instant | `<runtime>/control/audit.jsonl`（刀 A 默认，1 行/次） | 不采样，1 行不构成写放大；保持刀 A 口径 |
| thinking / pro / deep | `<DSH_HOME>/membrane-audit.jsonl` | 通用采样每次启动 ~2.3k–4.5k 行，**绝不允许落进 runtime 根**（打包后可能只读）；PM 档本来也在此 |

`MEMBRANE_LOG` 始终可覆盖。实测：thinking 档不设 `MEMBRANE_LOG` 启动 → 子进程
`MEMBRANE_SAMPLE=200`、`MEMBRANE_LOG=/tmp/app-membrane/home-thinkaudit200/membrane-audit.jsonl`（2242 行），
`control/audit.jsonl` 行数 25923 → 25923（**零增长**）；pro 档同样落在 `<DSH_HOME>/membrane-audit.jsonl`。

---

## 3. 规则生效证据（模块级探针）

探针 `/tmp/app-membrane/synth`：造两个合成包（`@deepseek-ai/dsh-tools` 的 `executeToolBatch`、
`@deepseek-ai/dsh-session-store` 的 `Session.append`），同一份 `hook.mjs` 按档位加载规则后调用。

| 用例 | instant（5 规则） | thinking / pro / deep |
| --- | --- | --- |
| 载入规则数 | 5 | 9 / 13 / 18 |
| `executeToolBatch(["read","/etc/passwd"])` | 原样透传 | **deny**（返回 `{"results":[],"…"}`，原实现未被调用） |
| `Session.append(["turn/end", {secret:"<REDACTED>"}])`（示例密钥已脱敏） | 原值透传 | **redact**（结果里密钥被替换为 `[REDACTED]`，写盘/落审计前后都脱敏） |

规则顺序注意：同一 module+export 上**第一条命中的规则生效**，因此 `policy.json` 里 deny/redact 都排在同类审计兜底规则之前。

---

## 4. 采样密度：产品默认 **1/200**（50 vs 200 对比，为什么不用 50）

通用包装本身很便宜（刀 B 已测 +22.8…+51.9 ns/call），代价全在**采样审计**：每条采样行要 `summarize` 参数/返回值。
实测两点定线性度：行数 25.2k → 2.25k（Δ22.9k）对应启动 +9.49 s → +1.39 s（Δ8.1 s）⇒ **约 0.35 ms/采样行**。

| `MEMBRANE_SAMPLE` | thinking boot 中位 | 相对基线 | boot 审计行数 | 结论 |
| --- | --- | --- | --- | --- |
| 50 | 12.41 s | +9.49 s | ~25.2k | 可用但**不可接受**：把"打开 App 就能用"变成 3 倍等待 |
| 25 / 10（曾按档试设） | >114 s 仍 502（未起成） | — | 96 万 / 129 万 | 直接否掉，已回退 |
| **200（产品默认）** | **4.40 s** | **+1.39 s** | **~2.25k** | 达标（目标 ≤ +2.5–3 s），四档仍全部 200 |

**为什么不用 50**：50 的 +9.5 s 落在用户可感知的启动等待上；而 200 下每次启动仍有 2.2k–4.5k 条审计，
且**策略命中行与 `policy-reload` 行完全不采样、逐条照记**（deny / redact 一条都不会漏），取证强度够用。
需要短时更密取证时用 `MEMBRANE_SAMPLE=<n>` 覆盖即可（只影响采样行数，不影响策略命中），不必改档位或改默认值。

**deep 档例外**：它的额外规则（`Fiber._execute`、compaction、subagent、`SessionStore.flush`）不采样，
所以 200 下 deep 的审计行数（4502）仍是 thinking（2254）的 2 倍、启动再多 ~0.3 s；若日后要压，
应把这些热规则也改成采样或收窄 pattern，而不是继续降采样密度。
代码里保留了这条结论的注释（`server/start.js` 的 `TIER_PLANS` 与 `control/hook.mjs` 的 `GENERIC_SAMPLE` 默认值均为 200）。

---

## 5. PM（pro / deep）证据

PM 需要垫片，本档把垫片从 `scripts/deep-node-pm.sh` 的 heredoc 提出来固化为 `control/pm-shim.mjs`（86 行，逐字提取）：

| 项 | 实测 |
| --- | --- |
| 子进程 `NODE_OPTIONS`（pro） | `--import <control>/hook.mjs --import <control>/pm-shim.mjs --permission --allow-fs-read …（33 条读）--allow-fs-write …（9 条写）--allow-child-process --allow-worker --allow-addons --allow-net` |
| 垫片启动日志 | `[pm-shim] FileHandle.prototype 已降级（open() 实例原型）` / `探测降级垫片已装（@deepseek-ai/* 的 existsSync 越界 = 不存在）` |
| 越界探测不再致命 | `[pm-shim] existsSync 越界 -> 视为不存在: /package.json (ERR_ACCESS_DENIED)`（每次启动 1 行，**不阻塞**；否则 dsh 启动直接挂） |
| 子进程内 PM 是否真的生效 | `process.permission=active`（用子进程原样 `NODE_OPTIONS` 跑探针） |
| 白名单外写 | `write /opt/dshago-pm-probe.txt` → **DENIED `ERR_ACCESS_DENIED`** |
| 白名单内写 | `write <DSH_HOME>/pm-probe-inside.txt` → **ALLOWED** |
| 非 PM 档对照 | instant / thinking 同样探针 → `/opt` 写 **ALLOWED**、`process.permission=absent`（证明"是 PM 档在收紧，不是环境本来如此"） |
| 逃生舱 | `DSHAGO_PM_ALLOW_READ` / `DSHAGO_PM_ALLOW_WRITE`（逗号或冒号分隔）；部署根里的符号链接指向根外时（如 `vendor-current` → 外挂目录）PM 按 **realpath** 判定会拒，此时用它显式放行 |

---

## 6. cgroup（deep-research）证据

> 本节实测都在 `DSHAGO_ROOT_STATE=GRANTED`（root 已授予）下取得；未授予时的安静降级行为与另一组实测见 §6.1。

`scripts/deep-cgroup.sh` 的真实 CLI 是 **`attach PID [--tree]`**（不是 `--attach`）；且 `attach` 只往**已存在**的
`cgroup.procs` 写，组不存在时只报 `No such file or directory`。所以 deep 档按 **create → limits → attach** 顺序跑：

```
[cgroup:create] + /sys/fs/cgroup/pids/dsh-cgroup   (+ memory / cpu,cpuacct)
[cgroup:limits] = pids.max 512 (unchanged)
[cgroup:attach] attach tree: <pid> <后代…>
[cgroup:attach] prlimit applied: --nofile=65536:65536
[start] cgroup：pid=<pid> 已放入 dsh-cgroup（含后代；cgroup 限值 --pids 512；rlimit --nofile 65536）
/proc/<pid>/cgroup: … 9:memory:/dsh-cgroup 7:pids:/dsh-cgroup 4:cpu,cpuacct:/dsh-cgroup …
```

- 3/3 轮次命中 **3 个控制器**；`pids.max=512` 真写入；`--nofile 65536` 经 `prlimit --pid` 打到**子进程树**上。
- 注意坑：`limits` 子命令里的 rlimit 只作用于脚本自己那个 shell，**只有 `attach` 会把 rlimit 打到被 attach 的进程树**；
  因此 `server/start.js` 把 cgroup 限值（`DSHAGO_CGROUP_LIMITS`，默认 `--pids 512`）与 rlimit
  （`DSHAGO_CGROUP_RLIMITS`，默认 `--nofile 65536`）分两步传，否则 nofile 静默失效。
- 默认不给 memory / cpu 硬上限（deep 档也不能把 dsh 自己掐死）；要限就用上面两个环境变量覆盖。

### 6.1 root 未授予时的安静降级（产品要求）

控制点全在 `server/start.js`，且**只有一处**会碰 `scripts/deep-cgroup.sh`：

| 条件（`DSHAGO_ROOT_STATE`，由 root-perm 传进 node env，start.js 只读） | 行为 | 日志 |
| --- | --- | --- |
| `GRANTED` | 正常 create → limits → attach PID --tree | `cgroup=on` + `[cgroup:*]` 各步 + `[start] cgroup：pid=… 已放入 dsh-cgroup…` |
| `UNKNOWN` / `DENIED` / 未设置 | **完全不调用 `deep-cgroup.sh`**（因此不触发 tsu/sudo/su）、不 attach、**不向用户弹任何权限请求**，启动照常 | `cgroup=skip(root 未授予)` + `[deep] cgroup skipped: root not granted (DSHAGO_ROOT_STATE=…)` |

- 另两个深控项同样静默：`LD_PRELOAD` **只有产物存在才注入**（缺产物 → `[deep] preload skipped: artifact missing`）；
  `ptrace` / `FUSE` 尚未集成 → `[deep] ptrace/FUSE skipped: not integrated`（不挂钩、不探测、不提示）。
- 非 deep 档不打印任何 `[deep]` 行（pro / instant 实测 0 行），不受 root 状态影响。
- 实测（各 1 轮，3084，全部 `proxy=200` / `upstream=401`）：

| `DSHAGO_ROOT_STATE` | plan 行 | `[cgroup:` 行数 | `[deep]` 行 | cgroup 成员 | proxy |
| --- | --- | --- | --- | --- | --- |
| 未设置 | `root=未设置 cgroup=skip(root 未授予)` | **0**（脚本未被调用） | cgroup skipped + ptrace/FUSE skipped | 0，且 `deep-cgroup.sh print` 显示「组不存在」 | **200** |
| `DENIED` | `root=DENIED cgroup=skip(root 未授予)` | **0** | 同上（`DSHAGO_ROOT_STATE=DENIED`） | 0 | **200** |
| `GRANTED` | `root=GRANTED cgroup=on` | 8（create / limits / attach 各步） | 仅 ptrace/FUSE skipped | 3 个控制器 `dsh-cgroup` | **200** |

- 降级只意味着「少一层进程级收紧」，**不影响启动成功，也不影响膜 / PM / 审计**；失败路径一律只写日志
  （`console.log` / `console.warn`），`start.js` 全文没有任何交互式提权或弹窗分支。

---

## 7. LD_PRELOAD（deep-research）证据与限制

- **路径发现**：`<runtime>/native/preload/*.so` 取字典序第一个（非递归），或 `DSHAGO_PRELOAD_SO` 显式指定。
- **注入证据**（部署形态实测，`DSH_ROOT=/tmp/app-membrane/deploy`，`native/preload/libdsh-preload-probe.so`）：
  启动日志 `[start] 控制膜：… preload=/tmp/app-membrane/deploy/native/preload/libdsh-preload-probe.so`，
  子进程 `/proc/<pid>/environ` 里 `LD_PRELOAD=<产物>:<原 cortex lib>`（我们的产物在最前，原值保留、不覆盖）。
- **本沙箱的限制（如实记录）**：该子进程的 `ld.so` 拒绝 preload 这个 .so
  （`ERROR: ld.so: object '…' from LD_PRELOAD cannot be preloaded (cannot open shared object file): ignored.`，
  启动仍 200，非致命）。同一文件用 `process.dlopen()` 能正常加载并打出 `[c3-preload] … pid=…`，
  换成 `/bin/true` / 自带 hello 程序同样被拒 → **是环境侧对 exec 期 LD_PRELOAD 的限制，不是产物或接线问题**。
  因此"构造函数是否真的跑起来"要在真机上取证；本报告只对**发现 + 注入 + 非致命**负责。
- **与刀 C3 的接口**：C3 的产物必须落在 `<runtime>/native/preload/*.so`（或由 App 传 `DSHAGO_PRELOAD_SO`）。
  仓库里 `native/preload/` 目前只有源码 / 构建目录，顶层没有 `.so`，所以四档矩阵里 deep 档显示
  `preload=skip(无产物)` 并打印 `[deep] preload skipped: artifact missing`——**只有产物存在才注入**，缺产物安静跳过（不需要 root）。

---

## 8. 必须的附带修复：`settle()` 不再把自定义 thenable 换成真 Promise

**问题（接刀 B 的通用包装）**：`control/hook.mjs` 的 `settle()` 原来对任何"有 `then` 的返回值"都做
`Promise.resolve(result).then(...)` 并把结果换成一个**真 Promise**。cordis 的 effect 协议认「thenable + 额外属性」
——`@deepseek-ai/dsh-session-projection` 会 `Object.assign(dispose, { then, catch, finally, [Symbol.toStringTag]: 'Promise' })`
造一个自定义 thenable 当 effect 用。换成真 Promise 之后：① 自定义 `then` 的身份/语义变了，cordis
`safeCollect` 抛 `TypeError: Invalid effect`；② 后续往真 Promise 写只读 `Symbol.toStringTag` 抛 TypeError。
后果是 required 插件激活失败、**启动 fatal**：

```
dsh: startup failed: 1 required plugin did not activate
Failed plugins (5): … TypeError: Invalid effect (at safeCollect ← call ← buildOuterStack)
                  … TypeError: Cannot assign to read only property 'Symbol(Symbol.toStringTag)' of object '#<Promise>'
```

**这是既有缺陷，不是本刀引入**：用 `git show HEAD:control/hook.mjs` + `HEAD` 版 `policy.json`（仅通用采样）
复跑同样失败；改动前 thinking 档两次都是 `proxy=DEAD`。

**修复**：`settle()` 对 thenable 改为**只挂观察者、原样返回 result**（不改返回值、不改身份），
审计语义不变（成功/失败都照写）。修复后同一策略（仅审计规则 + generic 采样）3084 立刻 200（该轮 25176 行审计）。

---

## 9. 打包验证（两条打包路径都在包内，且都没改仓库状态）

| 路径 | 命令 | 结果 |
| --- | --- | --- |
| APK 内置 runtime | `scripts/pack-runtime.sh --zstd --zstd-level 1 --out /tmp/app-membrane/runtime-pack.tar.zst` | 331.22 MB（原始 1.01 GB，71474 条目）；`tar -tf` 里 **`control/{hook.mjs,policy.json,atoms.json,pm-shim.mjs}` ×4**、`scripts/deep-cgroup.sh`、`server/start.js` 齐全；**`control/profile.json` 按设计不入包** |
| 应用内更新通道 | `GZIP_LEVEL=1 scripts/release-runtime.sh --no-node --no-manifest --out /tmp/app-membrane/release-test.tar.gz` | `[--no-manifest] 跳过清单写入`；`tar -tzf` 里同样有 `control/` 与 `scripts/deep-cgroup.sh`；**`git status runtime/` 为空 → `runtime/manifest.json` 零改动** |

两个脚本都检查 `control/{hook.mjs,policy.json,atoms.json,pm-shim.mjs}` 与 `scripts/deep-cgroup.sh` 存在（缺了就报错退出），
`profile.json` **故意不打进包**：它是运行时可写状态，缺失即默认 thinking，首次写档位时由 App 创建。
（大产物已删除，清单留档 `/tmp/app-membrane/out/pack-listing.txt`、`release-listing.txt` 与两份打包日志。）

## 10. 部署形态验证（模拟 App runtime 根，一次启动验四件事）

`DSH_ROOT=/tmp/app-membrane/deploy`（含 `control/`、`native/preload/libdsh-preload-probe.so`、`server/`、`vendor-current`），
**不设** `DSHAGO_CONTROL_DIR` / `DSHAGO_PROFILE_FILE` / `DSHAGO_PRELOAD_SO`：

| 验收点 | 结果 |
| --- | --- |
| 档位来自 `<runtime>/control/profile.json` | `[start] 控制膜：tier=deep-research profile=deep-research …` ✔ |
| 膜文件来自 `<runtime>/control/` | `hook=/tmp/app-membrane/deploy/control/hook.mjs`；`NODE_OPTIONS=--import <deploy>/control/hook.mjs --import <deploy>/control/pm-shim.mjs` ✔ |
| preload 自动发现 | `preload=<deploy>/native/preload/libdsh-preload-probe.so`，且进了子进程 `LD_PRELOAD` ✔ |
| cgroup | 3 个控制器命中 `dsh-cgroup` ✔ |
| PM | 越界写 DENIED `ERR_ACCESS_DENIED`、`<DSH_HOME>` 可写、`process.permission=active` ✔ |
| 整体 | `proxy=200`，审计 4501 行（1/200）✔ |

同一形态下首次用**逃逸符号链接**（`vendor-current` → 仓库外）复跑时子进程被 PM 判 `ERR_ACCESS_DENIED`（`vendor-current`），
这不是缺陷而是 PM 按 realpath 收紧的**正确行为**，由此加了 §5 的 `DSHAGO_PM_ALLOW_READ` 逃生舱后通过。

---

## 11. 已知限制 / 待办

1. 采样默认已由 lead 定为 **1/200**（thinking/pro/deep；instant 不采样），启动代价 +1.4–1.9 s。
   要更快或更密都走 `MEMBRANE_SAMPLE` 覆盖；50 / 25 / 10 的对比见 §4，deep 档的热规则不采样见同节。
2. **LD_PRELOAD 只在真机可验**构造函数（本沙箱 exec 期被拒，见 §7）；接线与注入已验。
3. `profile.json` 不入包 ⇒ 装好后首次启动是 **thinking**；App 写档位后才切换（进程级收紧下次启动生效）。
4. 审计 sink：instant 仍写 `<runtime>/control/audit.jsonl`；若 runtime 只读，App 应显式传 `MEMBRANE_LOG`
   （或把 instant 也挪到 `<DSH_HOME>`，一行代码，等 lead 口径）。
5. `control/audit.jsonl` 是**并发实例共享的 append-only sink**（其他成员的实例仍在往里写，本次观察 25915 行）；
   我的 PM 探针有一次未设 `MEMBRANE_LOG`，往该文件追加了 8 行 policy-reload，**未回滚**（回滚会覆盖并行实例的写入）。
6. `POST /mode` 只写文件、不动已跑的子进程；页面改档后要提示"重启 App 生效"。
7. `DSHAGO_ROOT_STATE` 由 **root-perm** 负责注入 node env（本刀只读它）：`GRANTED` 才做深控，
   `UNKNOWN` / `DENIED` / 缺失一律安静降级（不调 `deep-cgroup.sh`、不触发 su、不弹权限请求）。
   需要 root 的 `ptrace`/FUSE 未集成 → `[deep] ptrace/FUSE skipped: not integrated`；`LD_PRELOAD` 不依赖 root，仅看产物是否存在。
   真机上若 root-perm 还没接好，deep 档的表现就是"没有 cgroup 层，其它照旧"，不会拖慢也不会报错。

## 12. 复跑命令

```bash
# 四档（每档 N 次）：写 summary.txt + 每轮日志/审计（产品默认采样 1/200，可用 MEMBRANE_SAMPLE 覆盖）
for t in instant thinking pro deep-research; do
  bash /tmp/app-membrane/tier-boot.sh "$t" "$t" server/start.js 1
done
# 部署形态（runtime 根 + profile.json + preload + cgroup + PM 一次验完）
DSHAGO_ROOT_STATE=GRANTED bash /tmp/app-membrane/deploy-boot.sh /tmp/app-membrane/deploy deploy-deep
# 深控安静降级（三种 root 状态，看 plan 行的 root=/cgroup= 与 [deep] 行）
bash /tmp/app-membrane/tier-boot.sh deep-noroot deep-research server/start.js 1            # 未设置 → skip
DSHAGO_ROOT_STATE=DENIED    bash /tmp/app-membrane/tier-boot.sh deep-denied deep-research server/start.js 1
DSHAGO_ROOT_STATE=GRANTED   bash /tmp/app-membrane/tier-boot.sh deep-granted deep-research server/start.js 1
# 打包（不写 assets / 不改清单）
bash scripts/pack-runtime.sh --zstd --zstd-level 1 --out /tmp/pack.tar.zst
GZIP_LEVEL=1 bash scripts/release-runtime.sh --no-node --no-manifest --out /tmp/rel.tar.gz
```

证据留档：`/tmp/app-membrane/out/`（`summary.txt`、`boot-*.log`、`audit-*.jsonl`、
`pack.log`/`pack-listing.txt`、`release.log`/`release-listing.txt`）、`/tmp/app-membrane/synth/`（规则探针）、
`/tmp/app-membrane/pm-probe.mjs`（PM 越界写探针）。
