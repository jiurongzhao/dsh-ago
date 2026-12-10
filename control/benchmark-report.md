# 基准报告：四档平价 + 官方 Low/High/Max（token/能力/速度）

> 状态：**BLOCKED（未能执行实测）** — 设备 8080 无已登录账号、无可用模型。
> 生成：benchmark 子代理，2026-12-10（Asia/Shanghai）。

## 0. 一句话结论

**无法跑基准**：`127.0.0.1:8080` 的官方 Web GUI 当前处于「未登录 / 无可用模型」状态
（账号菜单只有「登录」，模型菜单显示「暂无可用模型」，首屏弹「登录 DeepSeek 账号，或添加 API Key」）。
P1 需要真实模型往返 + 工具调用，无模型则无法产生四档 token/耗时、effort 表。
任务前提「已登录官方账号」与现场不符，需 lead 先恢复登录/API Key 后重跑。

## 1. 现场实测证据（只读 8080）

| 探测 | 结果 |
|---|---|
| `GET /__dshago/mode` | `{"ok":true,"tier":"thinking","recommendedEffort":"high","updatedAt":"2026-12-10T03:34:20.140Z","exists":true}` |
| `GET /__dshago/tier` | `{"ok":true,"file":"/data/user/0/com.dshago/files/runtime/control/session-tiers.json","active":false,"default":null,"count":0,"sessions":{}}` |
| `GET /__dshago/bridge.json` | `{"port":18091,"token":"bcd03ed01736e2d130c02db18549ddb6"}` |
| 页面首屏 | 弹窗「开始使用｜登录 DeepSeek 账号，或添加 API Key，即可开始使用」 |
| 账号菜单 | 项含「设置 / 意见反馈 / **登录**」（= 未登录） |
| 模型菜单 | 「**暂无可用模型**」 |
| 浏览器 Cookie | 空（8080 反代服务端持有 cookie，浏览器侧无凭据） |

关键差异：任务描述称「当前 node 为 deep 档」，但 `GET /__dshago/mode` 返回 **thinking**
（updatedAt 为今日 03:34）。本仓库 `control/profile.json` 仍写 `deep-research`（2026-12-09 18:17），
说明**设备运行时根 `control/` 在 `/data/user/0/com.dshago/files/runtime/control/`，与本仓库
`control/` 是两份不同文件**；设备侧已被切到 thinking。进程级收紧（PM/cgroup/rlimit/seccomp/ptrace）
由 spawn 时档位决定、无法热改，与策略层（audit/deny/redact，可经 `/mode` 或 `/tier` 热更）分属两层。

## 2. 计划中的方法（未执行部分，留作重跑脚本）

- 档位表（server/start.js `MODE_TIERS`）：`instant→low`、`thinking→high`、`pro→max`、`deep-research→max`。
- 切档：`POST /__dshago/mode {"tier":"<id>"}`（写设备 `control/profile.json`，hook `fs.watch` 热更策略层，
  进程级收紧需重启，取不到不强求）。
- 每档 P1 ×2：`用 bash 创建 /tmp/bench.txt 写入 ok 并读回，报告内容`；记录墙钟、工具调用数、成功/拒绝、
  token 用量（UI/网络取不到则以请求/响应 body 字节数 + 页面上下文提示文本作代理）。
- 官方 Effort：模型菜单切 Low/High/Max 各 ×1，同 P1，记录 token/耗时/质量。
- 预算：~10 次短任务。

## 3. 已确认的机制事实（来自代码与文档，非本次实测）

- `control/README.md` §5：**深控不增 token、不改模型**（模型可见 token 与推理档位均不受深控影响）。
- 策略层四档 = 控制膜规则集粗细（instant 5 条 audit → deep-research 18 条 + PM/cgroup/rlimit/seccomp/ptrace）；
  通用采样 1/200 等进程级开销只在 spawn 时按档位注入，运行中 `POST /mode` 只热更策略层规则集。
- `docs/HANDOFF.md` §8「P2 能力」第 9 条（原文）：**「真实模型往返下的控制面：第二实例无 API key，
  只验证到 `MISSING_CREDENTIAL`」** —— 与本次「暂无可用模型」一致，说明真实模型往返从未在此设备跑通。

## 4. 重跑前置条件（交给 lead）

1. 在 8080 官方 UI 登录 DeepSeek 官方账号（或配置 API Key），确认「请选择模型」菜单出现可用模型；
2. 确认 `GET /__dshago/mode` 档位（如需 deep 档进程级收紧，需在 deep 档下重启 node，而非仅 `POST /mode`）；
3. 重新派发 task-44（或新建等价任务），本报告可覆盖。

## 5. 未交付项（如实声明）

- 四档 token/耗时表：**未测得**（无模型）。
- 官方 Low/High/Max 表：**未测得**（无模型）。
- 结论（深控对 token/能力/速度的影响）：**无实测数据**，仅有文档层面的静态结论（见 §3）。
