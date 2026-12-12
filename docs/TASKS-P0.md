# dsh-ago P0 任务卡

> 2026-12-12 · 配套 `docs/ROADMAP.md`
> 四张卡，每张一页，可直接打印贴看板；验收标准均为可执行的判据

---

## 卡 1／4　控制面身份收口

**优先级** P0　**预估** 3–5 天　**依赖** 无　**负责** 待定

**进度（2026-12-12）**：反代侧票据门禁 + 插件请求头 + App 侧票据生成/透传已落地，
App 侧 Unix socket + `SO_PEERCRED` 已落地，反代新增 `/__dshago/ctl/*` 走 socket 转发（不带 token）。
测试：门禁单测 7、集成 8、Unix 转发 7、回退开关 2、冒烟 11，全过；
Kotlin 全量编译校验通过（`scripts/check-app-compile.sh`，99 个 class）。
真机验证（2026-12-12，CI 出包 + `pm install`，设备 root）：门禁 401/200 生效；
抽象 socket `@dshago-control` 可连；以 root 经 socket 调 `/status` 返回 200 JSON（无 token）。
剩余：runtime 资产里的 start.js 是旧版（本次改动在仓库代码里），App 更新 runtime 后才会带上；
另发现首启换入后 bridge 文件落在 `runtime.prev`（旧目录），需在下一次迭代修。

### 背景

App 侧控制面跑在 `127.0.0.1:18091`（`app/.../UpdateControlServer.kt`），server 侧反代暴露 `/__dshago/*`。四个入口只靠令牌：

| 入口 | 现状 | 风险 |
|---|---|---|
| `GET /__dshago/bridge.json` | 无鉴权返回 `{port, token}` | 本机任意进程一个 HTTP 请求拿到令牌 |
| `POST /v1/root-exec` | 任意 root 命令，仅校验令牌 | 配合上一条 = 一条命令拿 root |
| `POST /__dshago/operator` | `tool.bash` 任意命令，鉴权前就响应 | 同上，且默认无鉴权 |
| `POST /__dshago/tier` | 改会话档位，鉴权前就响应 | 可静默关掉 deny/redact |

死结：令牌必须交给页面，页面与本机任意进程同处一个信任域 —— HTTP 上没有可用身份。

### 目标

非 App uid 的进程**不能**读令牌、不能执行 root 命令、不能改档位；页面功能不回归。

### 设计（建议）

1. 控制面主通道改为 Unix socket：`<filesDir>/control.sock`，权限 `0600`，属主 App uid；
2. 服务端用 `SO_PEERCRED` 校验对端 uid（rootfastd 已在 `scripts/rootfast/rootfastd.c` 用同一模式，可直接复用）；
3. `root-exec` 仅接受 `uid == app uid`；`bridge.json` 只经 socket 下发，HTTP 路由删除；
4. 页面票据：App 注入一次性短票据（`window.__DSHAGO_TICKET`），仅对该会话有效，不再下发长期令牌；
5. HTTP 18091 保留，但只允许 `GET /v1/status`（无令牌、无副作用）。

### 实现步骤

1. `UpdateControlServer.kt` 增加 Unix socket listener（`LocalSocket`/`LocalServerSocket`），复用现有 handler；
2. 每个请求取 `peerCredentials.uid`，与 `Process.myUid()` 比对，不符返回 403 并记审计；
3. `start.js` 删除 `/__dshago/bridge.json`，改为启动时从 socket 读取；`operator`/`tier` 前置鉴权；
4. 页面脚本改读注入票据，去掉 `fetch('/__dshago/bridge.json')`；
5. 加开关 `CONTROL_SOCKET=1`，出问题可退回 HTTP-only（仅同 uid 可用）；
6. 更新 `docs/CONTROL-API.md`、`docs/PERMISSIONS.md`。

### 验收标准（2026-12-12 真机结果）

- [x] 无 token 打 `127.0.0.1:18091/v1/root-exec` → **401**（token 门禁）
- [x] `/__dshago/bridge.json` 无票据 → **401**；带 `X-Dshago-Ctrl` → **200**（票据门禁）
- [x] 抽象 socket `@dshago-control`：root 连接（无 token）→ **200**（SO_PEERCRED 放行）
- [x] 抽象 socket：非 App uid（容器进程）连接 → **ECONNRESET / EPIPE**（对端关闭）
- [x] 反代（系统分配端口）页面 → **200**，更新入口可用
- [x] 更新页链路（用控制面 API 等价驱动，2026-12-12 真机）：
      页面无票据 `/__dshago/bridge.json` → **401**；带 `X-Dshago-Ctrl` → **200**（返回新 token）；
      `/__dshago/ctl/status` 经抽象 socket → **200**。
- [x] `POST /check` → **202**；随后 `/status` 记录 `stage=检查失败`，
      原因 `清单拉取失败 HTTP 404（https://gitee.com/REPLACE_ME/...）` —— 即 P0-2 的清单地址占位符，
      说明检查链路本身是通的，缺的只是正确的 manifest。
- [x] `POST /v1/token/rotate` → 200；旧 token 再请求 → **401**，新 token → **200**，
      bridge 文件被原子重写。
- [ ] 真实安装包下载+安装（`/apply` 会替换 App，留到发版前人工确认）

### 风险与回滚

风险：页面拿不到票据 → 更新入口不可用。回滚：`CONTROL_SOCKET=0` 退回现状，socket 监听保留不影响。

<!-- pagebreak -->

## 卡 2／4　发布链可信化

**优先级** P0　**预估** 2–3 天　**依赖** 卡 1（票据下发）可选

**进度（2026-12-12）**：清单已从 `REPLACE_ME` 换成真实清单并发到镜像；
ECDSA P-256 签名 + App 内置公钥验签（失败即拒）；默认来源「镜像 → GitHub raw」双回退；
真机 `POST /check` → 202，随后 `stage=检查完成`、`runtimeUpdateAvailable=true`、`error=null`。
负向验证（JVM 同算法）：篡改清单 / 缺签名 / 错签名 全部 false。剩余：provenance、SBOM、内核清单。

### 背景

- 清单地址仍是 `gitee.com/REPLACE_ME`：`app/.../RuntimeUpdater.kt:107`、`runtime/manifest.json`、`kernel/manifest.json`
- 清单与其 sha256 同源 —— 改了包就能改校验值，等于无签名
- `build-apk.yml` 的 tag 守卫已加（无 release keystore 时失败），但 `runtime_tag` 兜底仍硬编码 `v0.2.17`，下载后不校验 sha256
- `REGRESSION.md` 发布前待办 3 条未勾
- `#94` 无 provenance、`#95` 无 cosign、`#96` 无 SBOM

### 目标

任何人拿到 APK 与清单，都能验证「包来自我们的 CI、内容未被改」。

### 设计

- 清单格式加 `signature`（ed25519 over canonical JSON）；公钥编进 APK（`BuildConfig.LIST_MANIFEST_PUBKEY`）；
- CI 产出 `SHA256SUMS` + `provenance.intoto.jsonl`（`slsa-github-generator`）+ SBOM（`syft`）；
- Release 附件同时上传三件；客户端校验失败直接拒绝，不降级。

### 实现步骤

1. `RuntimeUpdater.kt`：清单解析后验签（`java.security.Signature` ed25519，Android 10 支持），失败 `throw`；
2. `scripts/publish-github.sh` 加签名步骤（私钥走 secret，不进仓库）；
3. `.github/workflows/build-apk.yml` 加 provenance 与 SBOM 上传；
4. `runtime_tag` 兜底改为必填输入，禁止默认值；
5. 勾选 `REGRESSION.md` 三条待办并附证据。

### 验收标准

- [ ] 手改清单里任意字段 → 客户端拒装并提示「签名不匹配」
- [ ] 手改 APK 一个字节 → 客户端 `sha256` 校验失败
- [ ] Release 页面同时有 `com.dshago.apk`、`SHA256SUMS`、`provenance.intoto.jsonl`、`sbom.spdx.json`
- [ ] tag 构建未配 keystore → CI 失败（已有守卫，回归验证）
- [ ] `REGRESSION.md` 三条全部勾选

### 风险与回滚

风险：私钥丢失则无法发新版。回滚：保留旧公钥一个版本（双公钥接受），下一版移除。

<!-- pagebreak -->

## 卡 3／4　凭据轮换

**优先级** P0　**预估** 0.5 天（需人工操作）　**依赖** 无

### 背景

- `dshago123` 曾明文写在 `docs/MANUAL-BUILD.md` 与 `scripts/manual-build.sh`，已随公开仓库泄露（本次已改为 `KS_PASS` 环境变量，但**历史提交里仍在**）
- GitHub PAT（`/home/444/.github_token`）与阿里云 AK/SK 在对话与日志里出现过
- `HANDOVER.md` §8 已自述「交接后建议轮换」

### 目标

三套凭据全部更换，旧值失效，轮换时间入档。

### 步骤

1. **签名密钥**：`keytool -genkeypair` 生成新 keystore（口令只存密码管理器），`export KS_PASS=...`；旧 keystore 归档；
2. **GitHub PAT**：新建 fine-grained PAT（仅 `dsh-ago`、`wind-and-moon`，contents/workflows 权限），写 `/home/444/.github_token`（600），旧 PAT 立即吊销；
3. **阿里云 AK**：新建 RAM 用户子 AK，仅 SWAS 与云助手权限，更新 `/home/444/.aliyun_env`（600），旧 AK 禁用；
4. **历史清理**：`git filter-repo` 或 BFG 抹掉 `MANUAL-BUILD.md` 里的口令（会改写历史，需协调所有克隆）；
5. `HANDOVER.md` 记录轮换日期与新凭据位置（不写值）。

### 验收标准

- [ ] 旧 keystore 签名的新 APK 无法覆盖安装（签名不匹配）
- [ ] 旧 PAT 调 `/user` → 401
- [ ] 旧 AK 调 SWAS `DescribeInstances` → 403
- [ ] `git log -S dshago123 --all` 在清理后无结果
- [ ] `HANDOVER.md` 有三条轮换记录

### 风险与回滚

风险：PAT 吊销后 CI 与本地脚本同时失效。回滚：先建新、验证通过再吊销旧。

<!-- pagebreak -->

## 卡 4／4　策略单一来源

**优先级** P0　**预估** 1 天 + 决策　**依赖** 需你拍板

### 背景

`control/policy.json` 与 `control/policy-matrix.json` 同时被 `hook.mjs` 读取，且没有优先级约定。实测冲突：

- `thinking` 档写 `/system`：`policy.json` deny，`policy-matrix.json` 放行（它的写 deny 只覆盖 `pro` / `deep-research`）
- 两份文件对 `rm` 的规则已分别调整过，容易出现「改了一份没改另一份」

### 目标

同一路径、同一档位，只有一个判定；规则改动只改一处。

### 决策点（需要你选）

| 方案 | 做法 | 代价 |
|---|---|---|
| A | 保留 `policy-matrix.json`（字段级、带 tier），`policy.json` 改为由前者生成 | 需要迁移脚本与一次全量回归 |
| B | 保留 `policy.json`，矩阵只作展示 | 丢掉字段级 deny/redact 能力 |
| C | 显式定义「matrix 优先、json 兜底」并写进文档与测试 | 改动最小，但双源仍在 |

### 实现步骤（按方案 A）

1. 统计两份文件规则集差集，列出每条差异的归属档位；
2. 写 `scripts/gen-policy.mjs`：matrix → policy.json，幂等；
3. `hook.mjs` 只读生成物；`policy.json` 加头注释「generated, do not edit」；
4. 加一致性测试 `control/policy-consistency.test.mjs`：随机档位 × 路径，两文件判定必须一致。

### 验收标准

- [ ] `thinking` 档写 `/system` 只有一个结论，且与文档一致
- [ ] 修改 matrix 后重跑生成器，`policy.json` diff 符合预期
- [ ] 一致性测试通过（含 `rm -rf` 系列与 `/data/data` 系列）
- [ ] `control/README.md` 写明「单一来源 + 生成命令」

### 风险与回滚

风险：合并后误放行。回滚：生成器保留旧文件副本，`policy.json.bak` 可一键还原。

---

*卡 1 是唯一需要改 App 侧协议的一张；卡 2、4 可并行；卡 3 是人工操作，建议今天就做。*
