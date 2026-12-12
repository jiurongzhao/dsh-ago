# dsh-ago 后续路线图（2026-12-12 复核版）

> 依据：全仓库 140,174 行逐行通读（`AGO-READOUT.md`）+ 112 条借鉴清单逐条证据复核
> 状态口径：✅ 已落地 **53** / 🟡 部分 **14** / ⛔ 平台不适用 **15** / ⬜ 未做 **30**
> 本次修复提交：`1d7135d`（本地，未推送）
> 旧版 `BORROW-100-STATUS.md` 原记 “✅21/🟡1/⛔2/⬜88”，与实现严重脱节，已按本表校正

---

## 0. 一页速览

| 优先级 | 事项 | 为什么要现在做 | 预估 |
|---|---|---|---|
| **P0-1** | 控制面身份收口 | 4 个本机 HTTP 口只靠令牌，令牌还必须发给页面 | 3–5 天 |
| **P0-2** | 发布链可信化 | 清单地址占位、无签名、debug 包曾能进 Release | 2–3 天 |
| **P0-3** | 凭据轮换 | `dshago123` 已公开；PAT/AK 出现在对话与日志 | 0.5 天（需你操作） |
| **P0-4** | 策略单一来源 | 两个 policy JSON 对同一路径判定相反 | 1 天 + 决策 |
| **P1** | 可靠性与可观测（14 项） | 崩溃无采集、无限流、无熔断、日志不统一 | 2 周 |
| **P2** | 性能与平台能力（43 项） | 收益明确但不阻塞 | 按需 |

---

## 1. 已完成（本次提交 `1d7135d`）

| 项 | 文件 | 效果 |
|---|---|---|
| rootfastd 鉴权 | `scripts/rootfast/rootfastd.c` | socket 0600 + chown uid + `SO_PEERCRED`，堵住“任意 App 连上即 root” |
| 签名口令出库 | `scripts/manual-build.sh`、`docs/MANUAL-BUILD.md` | 改环境变量 `KS_PASS`，未设置即失败 |
| tag 构建守卫 | `.github/workflows/build-apk.yml` | 缺 release keystore 时失败，不再发 debug 包 |
| 快照 id 校验 | `server/workspace-snapshots.mjs` | 挡 `../` 与绝对路径 |
| APK 解包防护 | `scripts/alpine-install.py` | 拒 `..` 越界、补硬链接成员处理 |
| 去重不丢数据 | `scripts/dedupe-hardlinks.py` | 先建链接再原子替换 |
| 版本号白名单 | `scripts/update-vendor.sh` | `--to` 不再能拼出 `rm -rf` 路径 |
| 下载完整性 | `scripts/update-kernel.sh` | 只认 curl 成功的 `.part`；预置检查不再恒失败 |
| 算子成本计量 | `control/operators/handlers/_opresult.mjs` | `cost` 不再恒为 0 |
| MCP 缓存键 | `server/mcp-server.mjs` | 嵌套参数不再碰撞 |
| token 抓取 | `server/start.js` | 跨 chunk 缓冲 + 取最后一个匹配 |
| 预发布版本比较 | `app/.../KernelUpdater.kt` | `1.2.3-alpha < 1.2.3` |
| rm 规则 | `control/policy*.json` | 覆盖 `-rf / -fr / -r -f` |
| 仓库卫生 | `.gitignore`、`server/node_modules.bak24` | `node_modules*/` + 移除 372 文件 / 64 MB |

---

## 2. P0：安全与发布（2 周内）

### P0-1 控制面身份收口（架构级）

现状：`/__dshago/bridge.json` 无鉴权返回 `{port, token}`；`/v1/root-exec`、`/__dshago/operator`（`POST tool.bash`）、`/__dshago/tier` 只认这个 token，且后两者在鉴权前就响应。

问题：令牌必须交给本机页面，页面与本机任意进程同处一个信任域 —— HTTP 上没有可用的身份。

建议：控制面从 `127.0.0.1:18091` 迁到 Unix socket，用 `SO_PEERCRED` 校验对端 uid（rootfastd 已按此改，可复用同一模式）。页面侧改为读 App 注入的短时票据，票据只对单次会话有效。

验收：非 App uid 连接被拒；`bridge.json` 不再经 HTTP 暴露；`root-exec` 在 `uid != app uid` 时返回 403。

### P0-2 发布链可信化

- 清单地址仍是 `gitee.com/REPLACE_ME`（`RuntimeUpdater.kt:107`、`runtime/manifest.json`、`kernel/manifest.json`）。
- 清单与 sha256 同源，等于没有签名链。
- `REGRESSION.md` 发布前待办 3 条未勾：修 v0.3.22 残片 APK、校验 size/sha256、设备侧 `/v1/apk-check`。
- `#95` 只到 apksigner + SHA256SUMS，未接 cosign；`#94` 无 provenance；`#96` 无 SBOM。

建议：清单加 ed25519 签名（公钥编进 APK）；CI 产出 `SHA256SUMS` + in-toto provenance + SBOM。

### P0-3 凭据轮换（需你操作）

`dshago123` 已经进入公开仓库历史；GitHub PAT 与阿里云 AK 在对话/日志里出现过。换 keystore、换 PAT、换 AK，并在 `HANDOVER.md` 记录轮换时间。

### P0-4 策略单一来源

`policy.json` 与 `policy-matrix.json` 同时生效且无优先级约定（`thinking` 档写 `/system`：前者 deny、后者放行）。需要你拍板保留哪一份，另一份改成生成物或删除。

---

## 3. P1：可靠性与可观测（14 项）

| 编号 | 条目 | 现状 | 缺口 |
|---|---|---|---|
| #73 | 崩溃上报 | 无采集 | 无 Sentry/Breakpad/`UncaughtExceptionHandler`，只有 logcat |
| #74 | 熔断器 | 无 | 只有握手失败冷却，没有开/半开/闭状态机 |
| #81 | 限流 | 无 | 控制面只有 token，没有令牌桶；仅算子预算返回 429 |
| #82 | 优雅暂停 | 无 | 更新只能 kill+重启，会话必断 |
| #72 | 结构化日志 | 部分 | 审计/轨迹是 JSONL，主进程日志仍纯文本 |
| #79 | 特性开关 | 部分 | 有 `DSHAGO_*` 环境开关，无统一开关与分组下发 |
| #87 | 无障碍服务 | 部分 | 服务已绑定，`onAccessibilityEvent` 空实现 |
| #85 | WorkManager | 未做 | 下载/解压是裸线程，进程被杀即失败 |
| #98 | CI 缓存 | 未做 | Kotlin 编译器与 SDK 每次重下 |
| #96 | SBOM | 未做 | 只有 lock 文件与 NOTICE |
| #94 | SLSA/in-toto | 未做 | workflow 无 provenance |
| #21 | cgroup v2 | 部分 | 只有 v1；v2 unified 未实现（设备本身是 v1） |
| #22 | fanotify 审计 | 部分 | fanotify 未编译，靠 ptrace/FUSE 替代 |
| #78 | 灰度发布 | 未做 | 只有 prerelease Beta 通道，无放量分流 |

---

## 4. P2：性能与平台能力（43 项，按需）

| 方向 | 条目 |
|---|---|
| 启动/传输 | #37 permessage-deflate、#103 SSR 骨架、#106 预连接、#110 冷路径精简、#111 gzip/br（文档已声称有，实际没有） |
| 存储 | #9 内容寻址、#10 差分更新、#30 sparse、#36 CoW 备份 |
| IO/CPU | #31 io_uring、#32 sendfile、#33 mlock、#107 worker_threads、#108 NEON、#109 绑核 |
| 网络 | #38 连接池、#40 Tailscale/WG、#41 SSH 转发、#42 QUIC、#45 DoH、#46 请求合并 |
| Android | #88 Shizuku、#89 通知监听、#90 画中画、#92 Split APK |
| 引擎 | #4 预热池、#19 wasm 沙箱 |

---

## 5. 平台不适用（15 条，不建议投入）

| 编号 | 条目 | 原因 |
|---|---|---|
| #5 | CRIU | Android 无 ptrace 权限 |
| #15 | user namespace | `unshare(CLONE_NEWUSER)` 返回 ENOSYS |
| #16 | Landlock | 内核 5.10 不支持（需 5.13+） |
| #17 | gVisor | 用户态内核数 MB，移动端不现实 |
| #18 | Firecracker | 移动端无 KVM |
| #92 | Split APK/AAB | 300–400 MB 超 base 上限，商店政策禁 |
| #101 #102 | 编号空洞 | 清单正文里没有这两条（原标 ⬜ 属误记） |
| 其余 7 条 | 见 `BORROW-100-STATUS.md` ⛔ 行 | 环境或平台限制 |

---

## 6. 发布与演练的未验证项

| 来源 | 未验证项 |
|---|---|
| `REGRESSION.md` | 残片 APK 修复、发布后 size/sha256 校验、设备侧 `/v1/apk-check` |
| `UPDATE-DRILL.md` | 完整重跑（不 `--reuse`）、失败回滚闭环、aarch64 现场装依赖 |
| `RELEASE.md` | 灰度通道只做过 DRY_RUN 与 Beta 预演 |
| 本次修复 | `rootfastd.c` 未编译验证（本机无 gcc/clang）；Kotlin 改动未编译（无 kotlinc） |

---

## 7. 环境运维待办（`HANDOVER.md` §9）

1. 轮换 GitHub PAT 与阿里云 AK/SK；
2. 删除 `48137` 防火墙规则（已无监听）；
3. 决定 `48122` 是否保留；
4. 确认 `80/443` 用途；
5. 有条件时换真实域名 + Let's Encrypt；
6. 重启一次验证 autostart 能拉起 `48140` + TLS 代理 + frpc（**尚未实测**）。

---

## 8. 复核方法与证据

- 65 条原标 ⬜ 的条目，逐条在 `scripts/`、`app/src/main/`、`server/`、`native/`、`control/`、`.github/workflows/` 中检索实现；
- 判定规则：`done` 需能指到可运行文件；`partial` 需有雏形但缺关键环节；`na` 需给出平台原因；
- 关键反例：#11 原子切换、#28 zstd、#29 硬链接去重、#39 frp、#80 看门狗、#84 BOOT_COMPLETED、#91 电池白名单 —— 原表都标“未开始”，实际都已上线；
- 逐条证据已回写 `docs/BORROW-100-STATUS.md` 的“证据：…”列。

---

*本路线图与 `BORROW-100-STATUS.md`（已校正）配套使用；打印版见 `docs/roadmap-print.html`。*
