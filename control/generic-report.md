# 刀 B 报告 — 通用 D0 包装（`control/atoms.json` 驱动）

对象：`control/hook.mjs`（改）／本报告（新）。日期：2026-12-10。Node：`/opt/node26/bin/node` v26.14.0。
运行环境：本机 `vendor-current → vendor-0.2.3-alpha.4`（同一份代码），HEAD `6491469`。

## 1. 结论摘要

| 验收项 | 结果 | 证据 |
| --- | --- | --- |
| 通用包装覆盖 | 560 个 `wrappable` 原子 → 524 绑定（class 133 / function 383 / var-let 8）+ 562 类方法 = **1086 个原子 ID** 全部真包装 | 108/108 入口模块导入探针，`wrap-error 0` |
| 未被包装 | 2 个（TS enum 命名空间对象，本身不可函数化） | `d0.export.cordis-plugin-loader.ModuleLoader`、`d0.export.dsh-session-telemetry-otel.SessionTelemetryMode` |
| 3081 boot | **303 → HTTP 200**，48163 字节，含 `__DSH_BOOT__`，插件启动失败 0 | 独立 `DSH_HOME=/tmp/dsh-membrane-3081`，当前仍在运行 |
| 包装开销（1e4 次调用） | 基线 30.2 / 38.0 ns·call → 通用包装 **+22.8…+51.9 ns·call（+75%…+137%）** | 3 轮 × 9 组微基准取中位 |
| 采样审计摊销 | 默认 `MEMBRANE_SAMPLE=50` → **+333…+380 ns·call（≈ +1000%+）**，单条审计 ≈ 15–19 µs | 同上 + boot 计时 |
| 行为等价 | 26 例（25 返回值 + 1 同型异常）**逐字节一致** | generic 关 vs 开（`MEMBRANE_SAMPLE=1`，每次调用都审计） |
| 审计行数 | 3081 启动+1 次页面请求追加 **26 789** 行（纯 boot 为 21 412 行）；分析时 `control/audit.jsonl` 76 127 行 = generic 76 090 + 非 generic 37（该文件是共享 append-only sink，此后仍被并行实例追加）| 见 §5.3 |
| 既有固定包装兼容 | 35 个可检查的固定目标全部保持固定包装 + `fixed:` 标记，**0 二次包装**；`skippedAlreadyWrapped=29` | 见 §6.1 |

一句话：通用包装本身很便宜（几十 ns），代价全在**审计采样**；默认 1/50 在 boot 量级会把启动从 ~3.0 s 拉到 ~9.7 s，并把 2 万个采样行写进 `control/audit.jsonl`。

## 2. 开关与环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `MEMBRANE_GENERIC` | 关闭 | `=1` 开启通用 D0 包装；未设置时该段代码零行为变化 |
| `MEMBRANE_SAMPLE` | `50` | 每个原子第 N 次调用写 1 条审计；`<1`／非法值回退 50（实测 `MEMBRANE_SAMPLE=0 → sample=1/50`） |
| `MEMBRANE_ATOMS` | `control/atoms.json` | 原子登记表路径；缺失或损坏 → 打印诊断并**禁用通用包装**，进程照常启动 |
| `MEMBRANE_GENERIC_STATS` | 未设置 | 写 JSON 快照：每 4096 次调用 + `exit`/`SIGTERM`/`SIGINT` |
| `MEMBRANE_LOG` | `control/audit.jsonl` | 既有审计输出变量（通用采样行写这里） |

`MEMBRANE_GENERIC` 未设置：不建索引、不改模块、不装信号处理器（§5.1 B 行与 A 行开销在噪声内一致）。

## 3. 包装口径

- 只包 `status === "wrappable"` 且 `kind ∈ {function, class, var-let}`；`const`／`const-object`／`forwarded`／needs-source-rewrite 一律不包。
- 原子 ID 与登记表一致：`d0.export.<pkg>.<export>[.<method>]`；类方法记录 `member: "prototype"|"static"`。
- **函数绑定**：`mirrorFunction` 复制自身属性（插件 `inject`/`apply` 元数据）并链接 `prototype`，`instanceof` 与原型改动不受影响。
- **构造性保持**：`prototype === undefined` 或 generator/async-generator 的函数用对象方法简写生成包装，避免 cordis 把 async 插件函数当构造器 `new`（否则启动报 `is not a constructor`）。
- **类包装**：只包自有原型方法与自有静态方法，跳过 `constructor`、accessor、symbol、非 `writable`、非 function。
- **函数值字段过滤**（`looksLikeClassMethod`）：DSH 类把配置 schema 声明成可调用静态字段（`static Config = z.object(...)`），其源码形如字段而非方法简写 → 跳过。否则 `runtime.Config["~standard"]` 变 undefined，插件启动报 `Cannot read properties of undefined (reading 'validate')`。
- **去重**：`export { Local as Exported }` 与 `export default class Name` 解析到同一本地绑定 → 只包一次（优先具名 atom id）。已在固定 `WRAP_TABLE`／运行时 `Symbol.for('dsh.membrane.wrapped')` 打标的绑定一律让路（`skippedFixedBinding` / `skippedAlreadyWrapped`）。
- 登记表 `definition_module` 与 `module` 不同的行额外注册一份（28 条，dsh-tools 21 / dsh-sandbox-windows-acl 7，都是 rollup chunk 重导出），因此也能包到。
- 未包的可疑项不静默：`unresolvedAtoms()` 在 stats 里列出（本次 2 条）。

## 4. 实现要点（`control/hook.mjs`）

| 位置 | 内容 |
| --- | --- |
| `control/hook.mjs:115-123` | `GENERIC_ENABLED` / `GENERIC_SAMPLE` / `ATOMS_PATH` / `GENERIC_STATS_PATH` |
| `control/hook.mjs:125-131` | `FIXED_KEYS`：固定表占用的绑定/方法 |
| `control/hook.mjs:196` | `loadGenericIndex()`：读 `atoms.json`，按 `${pkg}\0${module}` 建索引 |
| `control/hook.mjs:262` | `localBindings()`：解析 `export { A as B }` / `export default class` |
| `control/hook.mjs:284` | `genericEntriesFor()`：按本地绑定去重、跳过固定绑定、产出待包清单 |
| `control/hook.mjs:196` + `843` | `aiPackageOf(url)`：从路径取 `@deepseek-ai/<pkg>` 与相对 `module`（pnpm 布局可用） |
| `control/hook.mjs:521-560` | `call()` 采样分支：无 policy 规则时按 `hits % sample` 写审计；有规则走原 deny/redact 路径 |
| `control/hook.mjs:599-617` | `isConstructorLike` / `looksLikeClassMethod` 两个安全启发式 |
| `control/hook.mjs:642-665` | `wrapNamed()`（函数绑定） |
| `control/hook.mjs:671-729` | `wrapClass()`（原型 + 静态方法） |
| `control/hook.mjs:162` | `writeGenericStats()`（JSON 快照） |
| `control/hook.mjs:731` | `flushModule()`：每模块一行诊断（boot 日志 91 行） |

热路径优化：spec 在构造时预计算 `key`（`module\0export`），避免每次调用做字符串拼接；仅此一项把包装开销从 ~+160 ns·call 降到 ~+23…+52 ns·call。

信号处理修正：早期版本对 `SIGTERM/SIGINT` 装了裸 handler，会**吞掉信号**（实测 `kill -TERM` 后进程仍在）。现改为「写快照 → `removeAllListeners(sig)` → `process.kill(pid, sig)`」，实测默认终止语义保留且统计已落盘。

## 5. 实测数据

### 5.1 微基准（1e4 次调用/组，3 轮 × 9 组取中位；ns/call）

| 模式 | `cordis.isObject` | `dsh-session-format.isSessionFormatJsonObject` |
| --- | --- | --- |
| A 无 hook | 31.0（基线 30.2） | 36.4（基线 38.0） |
| B 有 hook、通用关 | 27.8 | 38.0 |
| C 通用开、`SAMPLE=1e6`（纯包装） | 53.0（**+22.8，+75%**） | 89.9（**+51.9，+137%**） |
| D 通用开、`SAMPLE=50`（含采样审计） | 363.6（+333.4，+1104%） | 417.7（+379.7，+999%） |

- 模块导入/求值：9.3 ms（无 hook）→ 11.4 ms（hook）→ 28.4 ms（通用开，2 个模块集合）。
- 由 D−C 反推单条审计 ≈ **15.5 µs**（`(363.6−53.0)×50`），与 boot 实测 ~14 µs 一致。

### 5.2 boot（每行均为全新独立 `DSH_HOME`，hook + policy 生效，final revision）

| 配置 | boot→首次 HTTP | 首次 200 | 审计行数 | 被包装模块 | boot 统计 |
| --- | --- | --- | --- | --- | --- |
| generic 关（3084） | 3 712 ms | 303→200 | 1（policy-reload） | 0 | — |
| 开，`SAMPLE=1e6`（3086） | 2 969 ms | 303→200 | 1 | 91 | — |
| 开，`SAMPLE=1000`（3087） | 3 182 ms | 303→200 | 367 | 91 | — |
| 开，`SAMPLE=50`（3088） | 9 778 ms | 303→200 | 21 202 | 91 | — |
| 开，`SAMPLE=50`+stats（3089） | 9 729 ms | 303→200 | 21 412 | 91 | bindings 490 / methods 559 / wrappedAtoms 1049 / resolvedAtoms 524 / unresolved 2 / skippedAlreadyWrapped 29 / skippedField 18 / calls 1 073 136 / samples 21 412 |

- 纯包装对 boot **无可测开销**（2 969 ms 甚至略低于关闭态的 3 712 ms，属机器噪声，波动 ~±1 s）。
- 采样审计按 ~14 µs/条计：21 k 条 ≈ +6.0…6.6 s，正是 3.0 s → 9.7 s 的来源。
- 全部配置 0 插件启动失败、`__DSH_BOOT__` 就绪。

### 5.3 审计（3081，final revision，写 `control/audit.jsonl`）

- 该次 3081 启动（含 1 次页面 HTTP 请求）追加 26 789 行；纯 boot（3089，无页面请求）为 21 412 行。文件累计 **76 127 行**（79.8 MB，18:25 快照）= generic 76 090 + 非 generic 37（固定规则 audit 28 + policy-reload 9）；该文件是共享 append-only sink，其他并行实例也会追加，行数会继续变化。
- 57 个不同 generic 原子被采样，头部 3 个：`cordis.getPropertyDescriptor` 31 148、`cordis.isObject` 20 837、`cordis.getTraceable` 20 472（三者占 82%）。
- 模块分布：`@deepseek-ai/cordis` 74 921（98.5%）、`cordis-plugin-loader` 949、`dsh-tools` 210、`dsh-agent` 10。
- `sample` 全为 50；`sampleIndex` 首个为 50（`hits % 50 === 0`），样例：
  `{"event":"audit","generic":true,"atom":"d0.export.cordis.isObject","sample":50,"sampleIndex":50,…}`
- 固定规则行同时存在且未被通用污染：`Session.append` 17、`SessionStore.get` 9、`SessionStore.prepare` 1、`ReactLoopAgent.step` 1（全部 `action:"audit"`、`generic:false`）。

### 5.4 行为等价（26 例，覆盖 8 个包）

25 例比较返回值（JSON 归一化描述），1 例两模式同型抛错（`cordis.createCallable(fn)()` 缺 prototype 参数 → 同一条 `TypeError: Object prototype may only be an Object or null: undefined`）。覆盖：`isObject`/`isConstructor`（含 class、async、generator）/`joinPrototype`/`createCallable`/`DisposableList` 原型方法、`isSessionFormatJsonObject`、`isTokenDelta`/`isVisibleChunk`/`isHarnessError`、`parsePatch`、`canonicalHeader`/`headerEquals`、`encodeSessionReferenceUri`/`formatSessionReferenceMention`/`parseSessionReferenceText`、`isCompactCheckpointSource`、`parseInstallSpec`、`isJsExpr`。
开启态用 `MEMBRANE_SAMPLE=1`（每次调用都走审计、`summarize` 全跑），输出仍与关闭态逐字节一致。

## 6. 兼容性

### 6.1 既有固定包装

- 全表 40 个固定目标：35 个可从命名空间检查，**全部**仍为固定包装（函数源码含 `__m.call`）+ `fixed:<module>:<target>` 标记；对应原子 ID 无一出现在通用包装清单（`fixedAtomIdsWrappedGenerically: []`）→ 0 二次包装。
- 其余 5 个：`RegistryService.intercept` 在该版本原型链上不存在，固定包装按 `typeof === "function"` 静默跳过（无 `wrap-error`）；`ReactLoopAgent.{turn,step,prepareRequest,buildRequest}` 是模块内局部绑定（不在命名空间导出），其固定包装由日志 `wrapping @deepseek-ai/dsh-agent-loop: ReactLoopAgent.turn, …` 与 boot 审计 `ReactLoopAgent.step` 行佐证。
- 让路计数：`skippedAlreadyWrapped=29`、`skippedFixedBinding=1`。

### 6.2 关闭态与既有用法

- 3084（`MEMBRANE_GENERIC` 未设置、hook + policy 照旧）303→200，插件失败 0。
- 通用关的模块导入/求值与无 hook 在噪声内一致（§5.1 A/B）。

## 7. 复现命令

```bash
# 0) 环境
cd /home/sfghhb/work/dsh-ago            # 报告与探针均假设此 cwd
NODE=/opt/node26/bin/node
HOOK=/home/sfghhb/work/dsh-ago/control/hook.mjs

# 1) 包装数量 / 未包项（108 个入口模块导入探针，脚本见 §9）
cd vendor-current && NODE_OPTIONS="--import $HOOK" MEMBRANE_GENERIC=1 \
  MEMBRANE_LOG=/tmp/gen-final-audit.jsonl MEMBRANE_GENERIC_STATS=/tmp/gen-final-stats.json \
  $NODE /tmp/generic-install-probe.mjs       # → MODULES 108 imported 108 failed 0；STATS 见 §1

# 2) 微基准（A/B/C/D 四态 × 3 轮；脚本 §9）
bash /tmp/gen-bench-all.sh > /tmp/gen-bench-raw-final.jsonl

# 3) boot 计时 + 200 校验 + SIGTERM 语义（端口自选，勿用 3080/8080）
MEMBRANE_SAMPLE=50 bash /tmp/gen-boot-final.sh 3089 1 stats

# 4) 3081（当前实例，独立 DSH_HOME；SIGTERM 可正常终止）
DSH_HOME=/tmp/dsh-membrane-3081 DSH_UPDATE_CHECK=off MEMBRANE_GENERIC=1 \
  MEMBRANE_GENERIC_STATS=/tmp/dsh-membrane-3081-stats.json \
  NODE_OPTIONS="--import $HOOK" $NODE \
  vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js web --port 3081 --host 127.0.0.1 --no-open

# 5) 行为等价（关 vs 开，diff 必须为空）
NODE_OPTIONS="--import $HOOK" MEMBRANE_LOG=/tmp/eq-off.jsonl $NODE /tmp/gen-equiv.mjs > /tmp/eq-off.txt
NODE_OPTIONS="--import $HOOK" MEMBRANE_GENERIC=1 MEMBRANE_SAMPLE=1 \
  MEMBRANE_LOG=/tmp/eq-on.jsonl $NODE /tmp/gen-equiv.mjs > /tmp/eq-on.txt
diff <(tail -n +2 /tmp/eq-off.txt) <(tail -n +2 /tmp/eq-on.txt)

# 6) 固定包装兼容
NODE_OPTIONS="--import $HOOK" MEMBRANE_GENERIC=1 MEMBRANE_GENERIC_STATS=/tmp/fa-stats.json \
  $NODE /tmp/gen-fixed-all.mjs             # → COMPAT_OK
```

HTTP 验证用 node（本机 `curl -o/-c/-D <file>` 一律 exit 23）：`$NODE /tmp/gen-boot-check.mjs http://127.0.0.1:3081/ <token>`。

## 8. 已知不完美与建议

1. **2 个原子不可包**：`cordis-plugin-loader.ModuleLoader`、`dsh-session-telemetry-otel.SessionTelemetryMode` 是 TS enum 的 IIFE 命名空间对象，不是函数/类 → 登记表口径与实现一致，保留为 unresolved 并列出。
2. **18 个函数值字段被跳过**：全部是 `static Config = z.object(…)` 一类 schema 字段（`skippedField=18`）。这是**必要**的：第一版没有该过滤时有 9 个插件启动报 `Cannot read properties of undefined (reading 'validate')`，另有 6 个 async 插件函数报 `is not a constructor`（已分别用 `looksLikeClassMethod` 与构造性保持修掉）。启发式只看函数源码形状，理论上会漏包「源码形状像字段的合法方法」，目前 1086 个原子无一误伤。
3. **`default` 与具名同绑定合并**：只在 `export default class Foo` / `export { Foo as default }` 这类同绑定场景生效，包一次、atom id 用具名。
4. **审计是调用计数采样，不是全量**：默认 1/50 时 boot 级负载 +6 s、+21 k 行；且 82% 采样行来自 3 个纯函数（`getPropertyDescriptor`/`isObject`/`getTraceable`），信噪比低。
   - 建议：生产运行提高 `MEMBRANE_SAMPLE`（1000 时 boot 只多 367 行，实测 3.18 s vs 2.97 s，差值落在 ±1 s 抖动内）或把 `MEMBRANE_LOG` 指到 tmpfs；若要 D0 视图而非流量视图，宜按 `effect_class`（如只看 `pure` 之外的原子）过滤。
   - `control/audit.jsonl` 现为 76 127 行 / 79.8 MB：审计是 append-only 设计，测试产生的采样行未做清理（清理会破坏审计链）。
5. **未做**：`llm`/`network` 等 effect 类原子的 semantic 包装（本刀只做 D0 通用包装）；`MEMBRANE_SAMPLE=1` 全量模式性能未评估（微基准显示单条 ~15 µs，全量不可用于生产）。
6. **未提交**：按任务约束不改 `vendor/`、`docs/`、`atoms.json`、`policy.json`，不 commit。

## 9. 附录：测试脚本（均在 `/tmp`，非仓库文件）

| 脚本 | 用途 |
| --- | --- |
| `/tmp/generic-install-probe.mjs` | 导入 108 个入口模块，输出 `MODULES/STATS`（包装数量、unresolved、skipped*） |
| `/tmp/gen-bench.mjs`、`/tmp/gen-bench-all.sh` | 四态微基准（无 hook / hook 通用关 / 通用开不审计 / 通用开 1/50），每态 3 轮 × 9 组 × 1e4 次 |
| `/tmp/gen-boot-final.sh` | boot 计时 + 303→200 校验 + 审计行数 + stats + SIGTERM 语义；参数 `PORT GEN stats|nostats` |
| `/tmp/gen-boot-check.mjs` | node HTTP 验证（取 set-cookie 再请求，输出 step1/step2/bytes/hasBoot） |
| `/tmp/gen-equiv.mjs` | 26 例行为等价（关 vs 开逐字节 diff） |
| `/tmp/gen-fixed-all.mjs` | 全固定表兼容检查（`COMPAT_OK` / 二次包装清单） |
| `/tmp/gen-final-stats.json`、`/tmp/gen-final-summary.json` | 本次探针的机器可读汇总（§5 数字来源） |

> 说明：`/tmp/gen-bench.mjs` 通过 `/tmp/node_modules/@deepseek-ai → vendor-current/node_modules/@deepseek-ai` 软链解析裸导入。
</content>
