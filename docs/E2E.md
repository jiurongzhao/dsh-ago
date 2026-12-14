# 真机 E2E 验收集

`scripts/e2e/e2e.mjs` 是一个零依赖、可复跑的真机端到端验收集，面向 release 回归。
它只做**探测 + 只读断言**（默认不写任何状态），覆盖启动、控制面、网关、缓存、本地模型、插件 shim 与自愈标记。

## 覆盖范围（11 用例）
| # | 用例 | 端点 | 断言要点 |
|---|------|------|----------|
| 1 | 代理根可达 | `GET {web}/` | HTTP 200 |
| 2 | 控制面健康 | `GET {web}/__dshago/health`（免鉴权） | `ok:true` |
| 3 | 档位读写 | `GET/POST {web}/__dshago/mode`（gated） | GET `ok:true`+`tier`；POST 同 tier 幂等（仅 `--with-writes`） |
| 4 | 能力面 | `GET {web}/__dshago/v1/capabilities`（gated） | `apiVersion:'v1'`+`capabilities`；404→SKIP |
| 5 | 自愈标记 | `GET {web}/__dshago/metrics`（免鉴权） | `dsh.alive:true`、`boot.elapsedMs`、`uptimeSec` |
| 6 | 运行标志 | `GET {web}/__dshago/flags`（gated） | `ok:true`+`flags`+`ports` |
| 7 | 网关聊天 | `POST {base}/llm/gateway/v1/chat/completions` | 仅 `--with-cloud` 才执行（默认 SKIP，避免误用官方/云端 API）；200 + `choices[0].message` |
| 8 | 缓存探测 | `GET {base}/llm/gateway/cache/probe?text=ping` | 200 + `ok:true`+`wouldHit` 布尔；404→SKIP |
| 9 | 本地模型只读 | `POST /llm/config {}` + `/llm/status` + `/llm/metrics` | `localResidency∈{off,ondemand,always}`、`running` 布尔、`degraded` 布尔 |
| 10 | 插件 shim | 本地 `plugin/dshago-tool-rag` | `package.json`(`@dshago/*`)+`cordis.patch.yml`+`index.js` 齐备 |
| 11 | 本地模型启停 | `/llm/start`→`force:local` chat→`/llm/stop` | 仅 `--with-local`，默认 SKIP |

## 前置条件
- Node ≥ 18（自带 `fetch`）。
- 真机已运行且两个端口可达：
  - 控制服务 `{base}`（默认 `http://127.0.0.1:18091`）
  - 代理/web `{web}`（默认 `http://127.0.0.1:8080`）
- 鉴权材料（可缺失，缺失时对应用例 SKIP）：
  - 桥接令牌 `X-DSHAGO-TOKEN`（`/llm/*`），来自 `dshago-bridge.json` 的 `token`。
  - 控制票据 `X-Dshago-Ctrl`（`/__dshago/*` gated），来自 `server/start.js` 进程 argv `--control-ticket`。

## 运行

```sh
# 提取鉴权材料（不打印明文，仅供一次性注入 env）
TOK=$(tsu -c "cat /data/user/0/com.dshago/files/runtime/dshago-bridge.json" | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
CTRL=$(tsu -c "cat /proc/<start.js-PID>/cmdline" | tr '\0' '\n' | awk '/^--control-ticket$/{getline; print; exit}')

DSHAGO_TOKEN="$TOK" DSHAGO_CTRL="$CTRL" \
  /home/444/node-v24.22.3-linux-arm64/bin/node scripts/e2e/e2e.mjs \
  --base http://127.0.0.1:18091 --web http://127.0.0.1:8080 --json
```

完整 CLI：

```sh
node scripts/e2e/e2e.mjs [--base <url>] [--web <url>] [--token <s>] [--ctrl <s>] \
  [--with-local] [--with-writes] [--with-cloud] [--json] [--timeout <ms>]
```

- `--json`：额外写 `scripts/e2e/reports/e2e-<时间戳>.json`（令牌/票据只存布尔，不含明文）。
- 退出码：0 当且仅当无 FAIL；SKIP 不影响退出码。

## SKIP 语义
| SKIP 原因 | 含义 |
|-----------|------|
| 无桥接令牌 / 无控制票据 | 未注入对应凭证，属于环境未配置，不算失败 |
| `401` 于 gated 路由 | 控制票据缺失/错误 |
| `404` 于 `v1/capabilities` / `cache/probe` | 该部署未实现对应路由，属能力差异 |
| 未启用 `--with-local` / `--with-writes` | 默认只读，写操作需显式开启 |

## 与其他脚本分工

- `scripts/bench/**`：性能/容量基准（吞吐、延迟、压缩），非正确性回归。
- `scripts/security-eval/**`：安全与越狱评估，非功能回归。
- `scripts/check-control-api.mjs`：离线契约校验（静态对照），非真机探测。
- **本集**：真机可达性 + 关键面（控制/网关/缓存/本地/插件/自愈）的存活与契约回归，release 前一键跑。

## 真机验收记录（留待 root 填写）
| 日期 | 版本/commit | PASS | FAIL | SKIP | 遗留项 |
|------|-------------|------|------|------|--------|
|      |             |      |      |      |        |

## 控制票据（--ctrl）怎么来

`/__dshago/*`（含 v1、mode、flags、metrics）需要 App 注入的 `X-Dshago-Ctrl` 票据；票据只存在内存里（不落盘、不写日志），可从 `server/start.js` 进程参数读取：

```bash
P=$(ss -ltnp | grep ':8080' | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)
tr '\0' ' ' < /proc/$P/cmdline | grep -oE -- '--control-ticket [a-f0-9]+'
```

- 不带 `--ctrl` 时：健康/自愈/网关/缓存等开放端点仍可测，`mode`/`v1`/`flags` 会 SKIP（401）；
- `--ctrl` 只用于验收，**不要写入仓库、日志或报告**（脚本只记录布尔值）。
- 真机复测（2026-12-15 首跑）：PASS=8 / SKIP=3（v1 待新部署、`--with-cloud` 默认关、`--with-local` 默认关）。
