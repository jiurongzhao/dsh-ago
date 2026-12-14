# per-session 档位：策略层按会话生效（task-30）

日期：2026-12-10 · 环境：Android 容器内 dsh 0.2.3-alpha.4（`vendor-current`）· Node `/opt/node26/bin/node`（v26.14.0）
范围：`control/hook.mjs` + 新增 `control/session-tiers.json` + 本报告；后续按 lead 要求补上 `server/start.js` 的 `/__dshago/tier` 路由（§6，原计划留给并行任务，并行任务完成后接线）。未改 `vendor/`、`app/`、`scripts/pack-*`；未 commit；未装真机。

## 0. TL;DR

- 新增可选配置 `control/session-tiers.json`：`{ "schema":1, "sessions": { "<sessionId>": "<tier>" }, "default": "<tier>|null" }`，`fs.watch` 热更新（~60ms）。
- `hook.mjs` 在**能拿到 sessionId 的会话边界**上解析会话身份，按该会话的 tier 选规则集（audit/deny/redact），审计行新增 `sessionId` / `tier` / `tierSource`。
- 实证：**同一进程**两个会话对**同一个 `executeToolBatch` 调用**决策不同 —— `instant` 会话只审计并真正执行（工具返回 `stub-tool-ran`），`deep-research` 会话直接 deny（原函数未执行，返回合成 `{results:[],…}`）；**同一真实会话** `session-3bd10ef6-…` 在 `instant` 档位把 `token=…` 原样落盘，在 `deep-research` 档位落盘为 `[REDACTED]`。
- 边界：per-session **只覆盖策略层**。进程级收紧（PM allowlist / cgroup / rlimit / seccomp / LD_PRELOAD / `MEMBRANE_GENERIC` 采样开关）在 dsh 子进程 spawn 时按进程档位一次性决定，仍是**全局**的（见 §7）。
- `GET/POST/DELETE /__dshago/tier` 已在 `server/start.js` **接线**：校验 sessionId/tier、原子写 `session-tiers.json`、`tier=null`/`DELETE` 移除覆盖（§6）；实测 curl 全路径 + 子进程 hook 热加载（§5.7）。

## 1. 配置格式（`control/session-tiers.json`）

```json
{
  "schema": 1,
  "default": null,
  "sessions": {
    "session-3bd10ef6-cc08-4ef3-867c-1759e77abf15": "deep-research",
    "session-0a1b2c3d-…": "instant"
  }
}
```

| 字段 | 类型 | 语义 |
|---|---|---|
| `sessions` | `{ [sessionId]: tier }` | 会话显式档位，最高优先级。非法值（非字符串/空串）逐条忽略并 `diag`，不影响其它条目。 |
| `default` | `tier` 或 `null` | 未列出会话的档位。`null`/缺省 = **回退全局档位**（保持既有行为不变）。 |
| `schema` | number | 目前只写 1，读取时忽略。 |

开关语义（**为什么默认发空表**）：

- 文件缺失 → 特性关闭，热路径零额外开销；
- `sessions` 为空且 `default` 为 `null` → 同样关闭（仓库里发出去的默认内容就是这份）；
- 仓库默认**不把 `default` 写成 `"thinking"`**：否则任何加载 hook 的进程里，未列出会话都会被强制 thinking，覆盖用户在 `profile.json`/`MEMBRANE_PROFILE` 选的 deep-research/pro，影响既有档位行为（也会和并行任务的档位验证打架）。想「未列出会话统一走 thinking」时把 `default` 显式写成 `"thinking"` 即可。

路径覆盖：`MEMBRANE_SESSION_TIERS=<path>`（测试/多实例用；测试里用 `/tmp/…` 避免污染仓库配置）。
tier 名不写死：只要 `policy.json` 的 `profiles` 里存在该名字就可用（当前 `instant` / `thinking` / `pro` / `deep-research`）。

## 2. 优先级（从高到低）

| # | 来源 | 说明 |
|---|---|---|
| 1 | `session-tiers.json` 的 `sessions[sessionId]` | per-session 显式档位；**覆盖**进程级档位 |
| 2 | `session-tiers.json` 的 `default` | 非 null 时对未列出会话生效 |
| 3 | `MEMBRANE_PROFILE` 环境变量 | `server/start.js` 按进程档位注入（全局） |
| 4 | `control/profile.json` 的 `tier` | 「推理模型」选择器落盘（全局） |
| 5 | `policy.json` 的 `defaultProfile` | 全局兜底 |
| 6 | `policy.json` 顶层 `rules` | 旧格式 / 未知档位兜底（kill-switch 语义不变） |

- 会话 tier 名字在 `profiles` 里不存在 → 回退全局档位，审计记 `tierSource:"fallback-unknown"` + `tierRequested`（实测 `"ultra"` → 回退 thinking，见 §5.4）。
- 拿不到 sessionId → 回退全局档位（`tierSource:"global"`），**绝不猜**成别的会话。
- `policy.json` 整个文件不存在时仍是 all-allow（kill switch 不变）；此时 `profileIndexes` 清空，会话 tier 无规则可用，同样是 all-allow。

## 3. sessionId 获取路径（已实测）

`resolveSessionId()`（`control/hook.mjs` §per-session 档位）按 export 显式取，全部防御式读取（getter 抛异常/字段缺失一律 `null`）：

| 包装点（module / export） | 取法 | 实测出处 |
|---|---|---|
| `@deepseek-ai/dsh-session-store` / `Session.append` | `this.id`（Session 的 `header.id` getter） | 真实会话 28 条审计全部带 `sessionId: session-3bd10ef6-…`（§5.2） |
| 同上 / `SessionStore.prepare` | `args[0].header.id`（`data.header.id`） | 真实会话启动/恢复各 1 条 |
| 同上 / `SessionStore.get` | `args[0]`（字符串 id） | 真实会话 8–9 条 |
| 同上 / `SessionStore.flush` | `args[0].id`（session 参数） | deep-research 轮 5 条 |
| `@deepseek-ai/dsh-tools` / `executeToolBatch`、`ToolsService.execute` | `args[0].agent.session.id`（`ReactLoopAgent.session`） | §5.1 两会话差异证据 |
| `@deepseek-ai/dsh-agent-loop` / `ReactLoopAgent.*` | `this.session.id` | 真实会话 `step` / `prepareRequest` |
| 其它 export | `this.session.id` → `this.id` → `args[0].agent.session.id` → `args[0].session.id` → `args[0].header.id` | 兜底 |

**刻意不读 `args[0].id`**：工具调用块的 `callId`、agent id 都不是 sessionId，误读会把审计算到别的会话头上。`ReactLoopAgent.id` 是 **agent id**，所以 `.session` 必须优先于 `.id`（代码里有注释）。

## 4. 生效机制（代码位置，`control/hook.mjs`）

1. **规则集按档位预索引**：`readPolicyFile()` 为 `profiles` 里每份规则建 `profileIndexes: Map<tier, Map<key, rules[]>>`，并汇总 `profiledKeys`（出现在任意 profile 里的 `module\0export`）。
2. **热路径选索引**：
   ```js
   const sessionAware = sessionTiers.active && profiledKeys.has(key)
   if (sessionAware) { sessionId = resolveSessionId(...); plan = tierPlan(sessionId); index = plan.index }
   const candidates = index.get(key)
   ```
   - 特性关闭（默认）→ `index === ruleIndex`，与改动前逐字节等价，**零额外开销**；
   - 特性开启 → 只有「某份 profile 真有规则」的 export 才解析 sessionId（换档位对没规则的 export 不可能有差异），`Session.append` 这类高频边界每次只多几次属性读取。
3. **审计行**：rule 命中（audit/deny/redact/unsupported）与 generic 采样记录都带
   `sessionId`（取不到为 `null`）、`tier`（最终生效档位，`null`=顶层 rules）、`tierSource`（`session` / `session-default` / `global` / `fallback-unknown`，兜底时再加 `tierRequested`）。
   另外新增 `event:"session-tiers"` 元事件（startup/changed/invalid/missing 各一条），`policy-reload` 记录里也带 `sessionTiers` 摘要。
4. **热更新**：与 `policy.json`/`profile.json` 共用一个 60ms 去抖 `fs.watch`（`filename === 'session-tiers.json'`）；当 `MEMBRANE_SESSION_TIERS` 指到别的目录时，额外对那个目录挂一个 watcher。坏 JSON 保留上一份（与 policy 同语义，绝不悄悄放大权限）。
5. **调试 API**（`globalThis.__dshMembrane`，测试/CLI 取证用）：
   `sessionTiers()` 现状快照、`tierFor(sessionId)` 查某会话生效档位/规则数、`reloadSessionTiers()` 手动重读。

## 5. 验收证据

### 5.1 单进程两会话：同一个工具调用，策略不同（构造调用 + 真实被包装类）

> 场景：`MEMBRANE_PROFILE=thinking`（进程级全局 = thinking），`control/session-tiers.json` 指向：
> `{ "sessions": { "sess-instant": "instant", "sess-deep": "deep-research" }, "default": null }`。
> 同一个 `executeToolBatch({ calls:[bash 读 /etc/passwd], agent:{session:{id:SID}} })`，配 stub pipeline（让 allow 路径真的跑通）；同一条 `Session.append("tool/call", {arguments:'{"token":"<REDACTED>"}'})` 走真实 `Session` 类 + fake data。
> （本节测试样例密钥已脱敏，原值以 `<REDACTED>` 代替。）
> harness 在 `/tmp/dsh-tier-accept.mjs`（一次性脚本，未入库）。

```
-- phase1 explicit sessions: session=sess-instant tier=instant source=session rules=5
   tool/executeToolBatch  → RAN (audit only, not blocked) result="stub-tool-ran"
   session/tool-call     → arg NOT redacted (stored verbatim) "{\"token\":\"<REDACTED>\"}"

-- phase1 explicit sessions: session=sess-deep tier=deep-research source=session rules=18
   tool/executeToolBatch  → DENIED (policy blocked, original never ran) result=null
   session/tool-call     → arg REDACTED (token key scrubbed before store) "{\"[REDACTED]\":\"<REDACTED>\"}"

-- phase1 explicit sessions: session=sess-unknown tier=thinking source=global rules=9
   tool/executeToolBatch  → DENIED (policy blocked, original never ran) result=null
   session/tool-call     → arg REDACTED (token key scrubbed before store) "{\"[REDACTED]\":\"<REDACTED>\"}"
```

同一进程、同一份 `executeToolBatch` 包装、同一参数：`sess-instant` 命中 `audit` 且**真正执行**（返回值 `stub-tool-ran`），`sess-deep` 命中 `deny` 且**原函数从未执行**（`denyReturn` 合成返回）。`sess-unknown` 未列出 → 回退全局 thinking（也 deny `/etc/`，与旧行为一致）。

对应审计（`/tmp/tier-accept-audit.jsonl`，按 `sessionId|tier|tierSource|export|action` 聚合）：

```
sess-instant  | instant       | session | executeToolBatch | audit   ×1
sess-instant  | instant       | session | Session.append   | audit   ×1
sess-instant  | instant       | session | SessionStore.get | audit   ×1
sess-deep     | deep-research | session | executeToolBatch | deny    ×1
sess-deep     | deep-research | session | Session.append   | redact  ×1
sess-unknown  | thinking      | global  | executeToolBatch | deny    ×1
sess-unknown  | thinking      | global  | Session.append   | redact  ×1
```

deny 行原文（节选）：
```json
{"sessionId":"sess-deep","tier":"deep-research","tierSource":"session",
 "module":"@deepseek-ai/dsh-tools","export":"executeToolBatch","action":"deny",
 "event":"deny","result":"{\"results\":[],\"additionalContexts\":[],\"concluded\":false}"}
```

### 5.2 真实 dsh 会话：同一个 session id，仅改 session-tiers 就换策略

> 真实 `dsh headless` 进程（隔离 `DSH_HOME=/tmp/dsh-tier-home`），hook 用 `NODE_OPTIONS=--import` 加载；
> `MEMBRANE_PROFILE=thinking`（进程级全局固定 thinking），无 API key 所以每轮都会 `MISSING_CREDENTIAL` 退出，但会话创建/追加事件完整。

| 轮次 | `session-tiers.json` | 审计（`Session.append`） | stderr 错误信息 | 落盘会话数据 |
|---|---|---|---|---|
| 1（建会话） | 空表（特性关） | 14 audit + **3 redact**，`tier=thinking/tierSource=global` | `DEEPSEEK_[REDACTED]` | `[REDACTED]` |
| 2（resume） | `{ "<SID>": "instant" }` | 10 audit + **0 redact**，`tier=instant/tierSource=session` | `DEEPSEEK_API_KEY`（**明文**） | `token=…`（**原样**） |
| 3（resume） | `{ "<SID>": "deep-research" }` | 7 audit + **3 redact**，`tier=deep-research/tierSource=session` | `DEEPSEEK_[REDACTED]` | `[REDACTED]` |

`SID = session-3bd10ef6-cc08-4ef3-867c-1759e77abf15`——**同一个真实会话**，同一个进程级档位（thinking），只改 per-session 映射，规则集/审计/落盘内容都变了。

真实会话里解析出的 sessionId 覆盖到 5 个边界：`ReactLoopAgent.step`、`ReactLoopAgent.prepareRequest`、`Session.append`、`SessionStore.prepare/get/flush`。

落盘证据（解压 `session.v4.jsonl.zstd`，`instant` 轮与 `deep-research` 轮写进同一会话）：

```
EVENT user/message  token-verbatim: true   redacted: false   "resume: report token=<REDACTED>"        ← instant 轮
EVENT user/message  token-verbatim: true   redacted: true    "resume: report [REDACTED]=<REDACTED>"    ← deep-research 轮
```

### 5.3 热更新（同进程内立即生效）

```
== phase2 after hot reload: sess-instant → deep-research ==
（把 sessions["sess-instant"] 从 instant 改成 deep-research，不重启进程，等 250ms）
-- phase2 hot-reloaded: session=sess-instant tier=deep-research source=session rules=18
   tool/executeToolBatch  → DENIED (policy blocked, original never ran) result=null   ← phase1 同一会话是 RAN
```

同时审计追加 `event:"session-tiers", reason:"changed"`，`loadedAt` 更新。

### 5.4 边界/回退用例（同进程，逐一改文件）

| 用例 | 结果 |
|---|---|
| `sessions:{"sess-x":"ultra"}`（未知档位） | `tier=thinking, tierSource=fallback-unknown, tierRequested=ultra`，按全局规则 DENIED |
| 调用拿不到 sessionId（无 `agent.session`） | `sessionId=null, tierSource=global`，按全局 thinking DENIED |
| 文件写成坏 JSON | 保留上一份（`sess-x` 仍是 instant → RAN），审计 `event:"session-tiers", reason:"invalid"`，不放大权限 |
| `sessions:{}` + `default:null` | 特性关闭（`active:false`），回退全局（DENIED） |
| 文件删除 | 特性关闭，不报错（`active:false`） |

### 5.5 真实实例启动（3081，无 fatal）

```
DSH_HOME=/tmp/… MEMBRANE_PROFILE=thinking MEMBRANE_GENERIC=1 MEMBRANE_SAMPLE=200 \
MEMBRANE_LOG=/tmp/live-audit.jsonl MEMBRANE_SESSION_TIERS=/tmp/session-tiers-live.json \
NODE_OPTIONS="--import <repo>/control/hook.mjs" \
node …/dsh/lib/bin.js web --port 3081 --host 127.0.0.1 --no-open
```

- `[membrane] session tiers: 2 session(s), default=(global)`、`policy loaded: profile=thinking rules=9 generic=true`、`registerHooks installed`；
- 91 个模块通用包装；启动日志 **0 条** `error/fail/fatal`；约 5s 内监听（`GET /` 返回 401 = 需要 token，属正常）；
- 说明「per-session 开启 + generic 1/200」组合不影响真实进程启动（3081 用完即停，未碰 3080/8080）。

### 5.6 语法与性能

- `node --check control/hook.mjs` → OK；`JSON.parse control/session-tiers.json` → OK。
- 微基准（`SessionStore.get` 5 万次，审计写 `/dev/null`，成本主要在审计行 JSON）：特性关闭 12.42µs/次、开启（命中会话）11.35µs/次、开启（未列出会话回落全局）13.88µs/次 —— 会话解析开销落在测量噪声内（<±2µs/次，且仅对「profile 有规则的 export」生效）。
- `membrane.tierFor()` 100 万次 = 81.5ms（81.5ns/次），可忽略。
- 特性关闭时 `call()` 走的分支与改动前一致（`sessionAware=false` → `index=ruleIndex`），无行为/性能回归。

### 5.7 `/__dshago/tier` 路由实测（真实 `server/start.js` 反代 + 真实 dsh 子进程）

> 隔离环境起真反代：`DSH_ROOT/DSH_HOME/DSH_STATE` 全指 `/tmp/tier-route/*`，
> `DSHAGO_CONTROL_DIR=<repo>/control`，`DSHAGO_SESSION_TIERS_FILE=/tmp/tier-route/tiers.json`，
> `node server/start.js --port 3092 --proxy-port 3091`（不碰 3080/8080；测完即停）。
> 启动日志新增一行：`[start] 会话档位表（per-session 策略层）：/tmp/tier-route/tiers.json（GET/POST/DELETE /__dshago/tier）`。

```
GET    /__dshago/tier                         → 200 {"ok":true,"file":"…/tiers.json","active":false,"default":null,"count":0,"sessions":{}}
POST   {"sessionId":"session-test-1","tier":"instant"}
                                              → 200 {"ok":true,"sessionId":"session-test-1","tier":"instant","removed":false,"count":1,"sessions":{…}}
POST   {"sessionId":"session-test-1","tier":"deep-research"}   → 200（覆盖，count 仍 1）
POST   {"sessionId":"session-test-1","tier":null}              → 200 {"removed":true,"count":0,"sessions":{}}
DELETE ?sessionId=session-a                  → 200 removed（body 形式 DELETE 同效）
POST   {"sessionId":"s1","tier":"ultra"}      → 400 {"ok":false,"error":"tier 必须是 instant / thinking / pro / deep-research 或 null"}
POST   {"sessionId":"","tier":"instant"}      → 400 {"ok":false,"error":"sessionId 必须是非空字符串（≤200 字符、无控制字符）"}
POST   {bad                                  → 400 {"ok":false,"error":"body 必须是 JSON 对象 {sessionId,tier}"}
PUT    /__dshago/tier                        → 405 Allow: GET, HEAD, POST, DELETE
```

- **原子写**：`<file>.tmp-<pid>` + `renameSync`；`default` 原样保留（实测文件 `default:"thinking"` 经 POST 后仍为 `"thinking"`）。
- **缺文件**：GET 返回空表（200）；首次 POST/`tier` 写入时自动递归建目录与文件（实测 `/tmp/tier-route2/nested/new/tiers.json` 从不存在 → 一次 POST 建好）。
- **坏文件不销毁**：`session-tiers.json` 是坏 JSON 时 POST 返回 500 并保持文件原样（不覆盖，避免把用户数据写没）。
- **已有路由不受影响**：同实例 `GET /__dshago/mode` → 200、`GET /__dshago/bridge.json` → 503（无 bridge 文件时行为不变）。
- **路由→hook 端到端**：POST 后，被 `server/start.js` spawn 的 dsh 子进程（hook 已加载）在 stderr 打出
  `[membrane] session tiers: 1 session(s), default=(global) file=/tmp/tier-route/tiers.json`，
  且其审计文件新增
  `{"event":"session-tiers","reason":"changed","file":"…/tiers.json","sessions":{"session-route-e2e":"deep-research"}}`
  —— 证明「HTTP 写文件 → 子进程 fs.watch 热加载」整条链路通，无需重启进程。
- `server/start.js` 还补了两处一致性（不改既有语义）：
  1. spawn 子进程时显式注入 `env.MEMBRANE_SESSION_TIERS = sessionTiersFile()`，保证路由写哪份、hook 就读哪份（含 `DSHAGO_SESSION_TIERS_FILE` 覆盖时）；
  2. pro/deep 的 PM 读白名单加入 `dirname(sessionTiersFile())`，`DSHAGO_SESSION_TIERS_FILE` 指到 control/ 外时 hook 也能读。

## 6. 接口与 CLI

### 6.1 `/__dshago/tier`（已接线，`server/start.js`）

> 实现在 `server/start.js` 的 `serveTier()`（与 `/__dshago/mode`、`/__dshago/bridge.json` 同一层，
> 在等 dsh token 之前返回，不碰 cookie/上游）；写的是 hook 读的同一份
> `<control>/session-tiers.json`（`DSHAGO_SESSION_TIERS_FILE` 可覆盖），**原子写 + ~60ms 热加载**。

```
GET    /__dshago/tier
  200 { "ok": true, "file": "...", "active": true, "default": null, "count": 1,
        "sessions": { "session-…": "instant" } }

POST   /__dshago/tier    body { "sessionId": "<id>", "tier": "instant|thinking|pro|deep-research" }
  200 { "ok": true, "sessionId": "...", "tier": "instant", "removed": false,
        "file": "...", "active": true, "default": null, "count": 1, "sessions": {...} }

POST   /__dshago/tier    body { "sessionId": "<id>", "tier": null }     → 移除该会话覆盖
DELETE /__dshago/tier    body { "sessionId": "<id>" }  或  ?sessionId=<id>  → 移除该会话覆盖
  200 { "ok": true, "sessionId": "...", "tier": null, "removed": true, ... }

错误：400 非 JSON / sessionId 非法 / tier 非法；405 方法不允许（Allow: GET, HEAD, POST, DELETE）；
      500 写失败，或现有 session-tiers.json 是坏 JSON（**不覆盖**，保持原文件）。
tier 取值与「推理模型」档位表一致（MODE_TIERS：instant / thinking / pro / deep-research）。
sessionId 校验：非空字符串、≤200 字符、不含控制字符。
注意：只改**策略层**；PM/cgroup/rlimit/seccomp/preload 等进程级收紧不随之改变（§7）。
```

### 6.2 curl 示例

```bash
PORT=8080   # App 反代端口；容器内测试实例即 --proxy-port

# 查当前表
curl -s http://127.0.0.1:$PORT/__dshago/tier

# 把某会话设成 instant（只审计不拦不改）
curl -s -X POST http://127.0.0.1:$PORT/__dshago/tier \
  -H 'content-type: application/json' \
  -d '{"sessionId":"session-3bd10ef6-cc08-4ef3-867c-1759e77abf15","tier":"instant"}'

# 改成 deep-research（拦敏感路径 + redact 密钥）
curl -s -X POST http://127.0.0.1:$PORT/__dshago/tier \
  -H 'content-type: application/json' \
  -d '{"sessionId":"session-3bd10ef6-cc08-4ef3-867c-1759e77abf15","tier":"deep-research"}'

# 移除覆盖（两种等价写法），回退 default / 全局档位
curl -s -X POST http://127.0.0.1:$PORT/__dshago/tier \
  -H 'content-type: application/json' -d '{"sessionId":"session-…","tier":null}'
curl -s -X DELETE "http://127.0.0.1:$PORT/__dshago/tier?sessionId=session-…"
```

### 6.3 CLI（无 server / 直接改文件时等价可用；仓库内配置默认关闭）

```bash
# 设置/覆盖某会话档位（原子写）
node -e 'const fs=require("fs"),f=process.argv[1],sid=process.argv[2],tier=process.argv[3];
const d=JSON.parse(fs.readFileSync(f,"utf8")); d.sessions??={}; d.sessions[sid]=tier;
fs.writeFileSync(f+".tmp",JSON.stringify(d,null,2)+"\n"); fs.renameSync(f+".tmp",f)' \
  control/session-tiers.json session-3bd10ef6-cc08-4ef3-867c-1759e77abf15 instant

# 删除某会话映射（回退全局）
node -e 'const fs=require("fs"),f=process.argv[1],sid=process.argv[2];
const d=JSON.parse(fs.readFileSync(f,"utf8")); delete d.sessions[sid];
fs.writeFileSync(f+".tmp",JSON.stringify(d,null,2)+"\n"); fs.renameSync(f+".tmp",f)' \
  control/session-tiers.json session-3bd10ef6-cc08-4ef3-867c-1759e77abf15

# 查看现状（运行中进程内真值，含 active/default/生效档位）
node --import ./control/hook.mjs -e 'console.log(JSON.stringify(globalThis.__dshMembrane.sessionTiers(),null,2))'
node --import ./control/hook.mjs -e 'console.log(globalThis.__dshMembrane.tierFor(process.argv[1]))' <sessionId>
```

## 7. 边界与已知限制

1. **策略层 vs 进程级（硬边界）**：per-session 只换规则集（audit/deny/redact）。`server/start.js` 在 spawn dsh 子进程时按**进程档位**决定 PM allowlist（`--experimental-permission`）、`cgroup`/rlimit、`seccomp` denylist、`LD_PRELOAD`、以及 `MEMBRANE_GENERIC` 是否开启/采样密度——这些是**进程级、全局**的，同一进程里所有会话共享，per-session 无法切换。要按会话切换需要「按会话起独立 dsh 子进程」这种重量级方案，不在本任务范围。
2. **per-session 不能覆盖 `MEMBRANE_GENERIC`**：instant 档位「不加载 generic」是 spawn 时决定的；若进程以 thinking 启动（generic 开），某会话设成 instant 只是规则集变 audit，generic 采样包装仍在该进程里生效（采样记录审计里会带 `tier=instant`，但包装本身还在）。这是已知边界，报告显式标注，避免误以为「instant 会话 = 零包装」。
3. **旧格式 `policy.json`**（无 `profiles`，只有顶层 `rules`）：`profileIndexes` 为空，per-session 档位无规则集可切，全部回退顶层 rules（行为不变）。
4. **未列出的会话** 默认回退全局档位；只有显式写 `default` 才会统一。**子会话/子智能体**有自己的 sessionId，不在表里就回退全局（可按需逐条加表）。
5. **sessionId 取不到**（某些未来 export / 非常规调用路径）→ 回退全局，审计 `sessionId:null`；不会误判到别的会话。
6. 审计是 append-only；新增字段（`sessionId/tier/tierSource`）只增不改，老消费者忽略即可。
7. 多进程共享同一份 `session-tiers.json`：改一次所有实例 ~60ms 内各自热加载（实测 3081 实例与 headless 进程都触发过 `session-tiers changed`）。
8. 注意本机 `PATH` 里的 `node` 软链（`/usr/local/bin/node → /opt/node24`）是断的，复现命令一律用 `/opt/node26/bin/node`（或 `/opt/node-current/bin/node`）。

## 8. 复现命令

```bash
cd /home/sfghhb/work/dsh-ago
NODE=/opt/node26/bin/node

# 0) 语法
$NODE --check control/hook.mjs
$NODE -e 'JSON.parse(require("fs").readFileSync("control/session-tiers.json","utf8"));console.log("JSON-OK")'

# 1) 单进程两会话（同一工具调用，instant vs deep-research）
cat > /tmp/session-tiers-test.json <<'EOF'
{"schema":1,"default":null,"sessions":{"sess-instant":"instant","sess-deep":"deep-research"}}
EOF
MEMBRANE_LOG=/tmp/tier-accept-audit.jsonl MEMBRANE_PROFILE=thinking \
MEMBRANE_SESSION_TIERS=/tmp/session-tiers-test.json \
$NODE --import ./control/hook.mjs /tmp/dsh-tier-accept.mjs

# 2) 真实会话（隔离 DSH_HOME；headless 无 key 会 MISSING_CREDENTIAL，但会话事件完整）
DSH_HOME=/tmp/dsh-tier-home DSH_UPDATE_CHECK=off \
NODE_OPTIONS="--import $PWD/control/hook.mjs" MEMBRANE_PROFILE=thinking \
MEMBRANE_LOG=/tmp/live-audit.jsonl MEMBRANE_SESSION_TIERS=/tmp/session-tiers-live.json \
$NODE vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js headless --session-id <SID> "resume: report token=…"

# 3) 真实实例启动（3081；用完 kill）
DSH_HOME=/tmp/dsh-membrane-3081 DSH_UPDATE_CHECK=off \
NODE_OPTIONS="--import $PWD/control/hook.mjs" MEMBRANE_PROFILE=thinking MEMBRANE_GENERIC=1 \
MEMBRANE_LOG=/tmp/live-audit.jsonl MEMBRANE_SESSION_TIERS=/tmp/session-tiers-live.json \
$NODE vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js web --port 3081 --host 127.0.0.1 --no-open

# 4) /__dshago/tier 路由（真实 start.js 反代 + 真实 dsh 子进程；隔离 DSH_ROOT/DSH_HOME/DSH_STATE）
mkdir -p /tmp/tier-route/{root,home,state}
echo '{"schema":1,"default":null,"sessions":{}}' > /tmp/tier-route/tiers.json
DSH_ROOT=/tmp/tier-route/root DSH_HOME=/tmp/tier-route/home DSH_STATE=/tmp/tier-route/state \
DSH_UPDATE_CHECK=off DSHAGO_CONTROL_DIR=$PWD/control \
DSHAGO_SESSION_TIERS_FILE=/tmp/tier-route/tiers.json DSHAGO_PTRACE=off \
$NODE server/start.js --port 3092 --proxy-port 3091 &   # 用 run_in_background 托管
curl -s http://127.0.0.1:3091/__dshago/tier
curl -s -X POST http://127.0.0.1:3091/__dshago/tier -H 'content-type: application/json' \
  -d '{"sessionId":"session-test-1","tier":"instant"}'
curl -s -X DELETE "http://127.0.0.1:3091/__dshago/tier?sessionId=session-test-1"
# 子进程 hook 热加载证据：start.js 日志里的 [membrane] session tiers: N session(s) …
```

测试 harness/日志都在 `/tmp`（`dsh-tier-accept.mjs`、`dsh-tier-edge.mjs`、`dsh-tier-bench.mjs`、`*.jsonl`），未入库。

## 9. 文件清单

| 文件 | 变更 |
|---|---|
| `control/hook.mjs` | 新增 per-session 档位：路径/状态、`readSessionTiersFile`/`applySessionTiers`、`resolveSessionId`、`tierPlan`/`auditStamp`、`call()` 选索引、审计字段、热更新 watcher、`__dshMembrane.sessionTiers()/tierFor()/reloadSessionTiers()`（约 +250 行，旧逻辑保持不变） |
| `control/session-tiers.json` | 新增（默认空表、`default:null`，即特性默认关闭） |
| `server/start.js` | 新增 `GET/POST/DELETE /__dshago/tier` 路由（`serveTier()` + 校验 + 原子写；约 +170 行）；spawn 子进程时注入 `MEMBRANE_SESSION_TIERS`；PM 读白名单放行档位表目录；启动日志加一行。`/__dshago/mode`、`/__dshago/bridge.json` 与 tier/env 逻辑未改 |
| `control/session-tier-report.md` | 本报告 |
| `vendor/` `app/` `scripts/pack-*` | **未改** |
