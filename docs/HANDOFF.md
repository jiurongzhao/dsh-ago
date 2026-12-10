# 交接文档（HANDOFF）

> 更新时间：2026-12-09 23:45（Asia/Shanghai）
> 仓库：`https://gitee.com/zhao-jiurong/dsh-ago`（公开）
> 当前 HEAD：见 `git log -1`（本轮新增 4 个 commit：功能 1 + 文档 3）
> **必读顺序**：本文 → `docs/KNOWN-LIMITS.md`（尤其第 12 节，今天新增的边界）→ `docs/AGENT-TEAM.md`

## 0. 一句话概括

**给 DeepSeek Harness 套一个 Android 壳：官方前端零修改、官方后端零修改，手机装完点开即用。**
现在这条链在真机上**整条跑通**：装 APK → 首启自解压（zstd，4.8s）→ bionic node（App uid）→
dsh web(7070) → 反代(8080，服务端持有 cookie) → 内嵌 Cromite/系统 WebView 显示官方 UI；
支持 App 内更新 runtime、命令行更新内核（Cromite）。

---

## 1. 当前架构（2026-12-09 真机形态，和旧文档的差异已标出）

```
Android APK（com.dshago）
 ├─ InitActivity       启动页：解压资产（zstd 优先）→ 起 node → 轮询 8080 → 就绪进 MainActivity
 ├─ MainActivity       ActivityView 嵌入已装内核（Cromite 153），失败回退系统 WebView
 ├─ UpdateActivity     App 内 runtime 更新 UI（可以 intent 触发：--es action check|apply）
 ├─ KernelActivity     内核更新 UI（Cromite；用户点击才下载/安装，需 root，约 309MB）
 ├─ DshServerService   前台服务，5s 监控；node 挂了自动拉起
 ├─ ChromiumProvisioner 动态解析已装内核包名 + 预置「跳过首次运行」prefs
 └─ assets/runtime.tar.zst（249MB）   ← 首启解压成 files/runtime（1.01GB）

运行时链路（实测）：
点图标 → 解压 assets/runtime.tar.zst → files/runtime（4.8s，71,433 条目）
      → bionic node（**App uid 子进程，从 files/runtime exec**；不再是 /data/local/tmp + root）
      → dsh web 127.0.0.1:7070
      → 反代 127.0.0.1:8080（**服务端自己持有 dsh 会话 cookie**，浏览器不需要 cookie）
      → ActivityView 里的 Cromite（displayId=16 虚拟显示）/ 或系统 WebView
```

**与旧文档的三处关键差异**（都以真机为准）：

1. **node 不再是 root、也不在 /data/local/tmp**：从 `files/runtime` 以 App uid 子进程运行。
   原因：`cp -a` 1.1GB 到 /data/local/tmp 实测 **64.8s > su 的 15s 超时**，旧路径必然失败。
2. **反代不再让浏览器存 cookie**：反代内部握手后用服务端 cookie 访问 dsh，
   浏览器（Cromite 默认不存 cookie）也能直接拿到已认证页面。代价见 `KNOWN-LIMITS.md` 12.2。
3. **内核真的被用上了**：`update-kernel.sh` 装 Cromite 后，App 通过 ActivityView 嵌入显示；
   前提是包名动态解析 + 预置 FRE prefs（都已实现）。

---

## 2. 已达成的关键指标（全部真机实测，2026-12-09）

| 指标 | 数值 | 出处 |
|---|---|---|
| 装完即用 | 真·首启全自动（解压→起 node→进界面） | `docs/SELF-CONTAINED.md` + 本次 fresh install |
| 首启解压（gzip） | 6 轮中位 **6055.5 ms** | `docs/STARTUP-LEVERS.md` §9.6 |
| 首启解压（zstd） | 6 轮中位 **3959.5 ms**（−34.6%，1.53×） | 同上 |
| APK 体积 | gzip **332,268,436 B** / zstd **261,710,741 B**（−21.2%） | §9.5 / §9.7 |
| 再次打开速度 | **328 ms**（服务常驻，WebView 首绘） | `docs/WARM-START.md` |
| 服务自愈 | kill node 后 ≤5s 自动拉起（前台服务监控） | `docs/WARM-START.md` |
| **内核 `--apply`（首次跑通）** | 323,809,949 B / 292MB 段 **218.5s（1.37 MB/s）** / sha256 通过 / `pm install Success` / 153.0.8010.37 | `docs/KERNEL-UPDATE.md` 实测记录 |
| **App 内更新 e2e** | apply **25,900 ms**（331MB 本地源）/ 成功切换 alpha.5 / 8080=200 | `docs/RUNTIME-UPDATE.md` 真机记录 |
| **App 内内核更新（点击）** | 检查 6ms；force 重装 **5,711 ms**（308.8MB 本地源）；坏 sha **3,277 ms** 拒绝、版本不变 | `docs/KERNEL-UPDATE.md` §7 |
| **官方设置页更新入口** | 官方「设置→版本与更新」里一行「DSH AGO（Android）」：检查→更新→已是最新全链路；首启 6015ms（含插件）；update 316MB 本地源 | `docs/RUNTIME-UPDATE.md` §10 |
| 更新失败路径 | sha256 不一致 **2.1s** 拒绝；runtime 不切换、服务不断 | 同上 |
| 降级/升级回测 | alpha.5 → alpha.4 → alpha.5 全程走官方设置页入口；修掉 7070 残留 bug | `docs/RUNTIME-UPDATE.md` §11 |
| 反代（无 cookie） | **200 / 0 重定向**；WS `/api/remote.mux` → **101** | `docs/RUNTIME-UPDATE.md`、`KNOWN-LIMITS` 12.2 |
| 嵌入式内核 | `dumpsys display` 见 `Display 16`；截图显示 DSH UI | `docs/KERNEL-UPDATE.md` §5 |
| 控制面开销 | +105ms（噪声级） | `docs/DATA-MEMBRANE.md` |
| 推理模型四档（新） | 设置页「推理模型」即时/思考/专业/深度研究 → `control/profile.json`；官方 Effort 菜单仍 Off/Low/High/Max（无 Ultra） | `docs/REASONING-MODES.md` |
| 深控四档（新） | 即时/思考/专业/深度研究 → 膜/PM/cgroup/rlimit/seccomp/ptrace；boot 基线 3.01→4.95s（deep）；无 root 安静降级 | `docs/DEEP-CONTROL.md` |
| 启动零 su | 冷启动/二次启动 app uid 0 次 su、0 弹窗；root 三态仅用户触发 | `control/root-perm-report.md` |
| 官方远程连接 | `web-access.json` → `--host/--public-url/--trusted-host` 透传；真机配对：码 `FNE4 92ZM`、来源 IP、批准后自动登录 | `docs/REMOTE-ACCESS.md` |
| 刀 B 通用 D0 包装 | 1086 个原子 ID（524 绑定 + 562 类方法）；纯包装 +23–52 ns/call；26 例等价；boot 3.0→9.7s（采样 50） | `control/generic-report.md` |
| 刀 C1 Node PM | 越界读写/spawn/worker/dlopen 全拒；3083 boot 200（+14%，+402ms）；bash 子进程逃逸（边界） | `control/node-pm-report.md` |
| 刀 C2 cgroup/rlimit | pids.max=8 → EAGAIN；mem 64M → OOM(137)；cpu 50% → 1.98×；nofile/nproc/as 全生效 | `control/cgroup-report.md` |

---

## 3. 目录结构

```
app/                    Android 工程（Kotlin，无 androidx，手工 aapt2+kotlinc+d8 打包）
  src/main/java/com/dshago/   InitActivity / MainActivity / UpdateActivity / RuntimeUpdater /
                              RootNodeLauncher / ChromiumProvisioner / EmbeddedChromium /
                              FirstRunInitializer / TarGzExtractor / ZstdNative …
  src/main/jniLibs/arm64-v8a/libzstddsh.so   zstd 原生解码器（115,392 B）
  src/main/assets/runtime.tar.zst            首启资产（249MB；gzip 版已移到 /tmp 备份）
server/                 外部反向代理（补 token → 服务端持有 cookie + 转发 WS）
vendor-current/         381 个官方包 + 依赖（运行时产物，不入库）
scripts/                打包/更新/清理/构建/验收脚本（见下）
native/zstd-android/    zstd 交叉编译源码/产物/README
native/seccomp-shim/    seccomp 静态过滤器 addon
kernel/                 内核更新清单（Cromite）
runtime/                App 内更新清单（schema 1）
control/                控制面（hook.mjs + policy.json + audit.jsonl）
plugin/                 数据膜插件（可选形态）
docs/                   全部文档（见下）
```

本轮新增脚本：

| 脚本 | 用途 |
|---|---|
| `scripts/e2e-runtime-update.sh` | 真机端到端验收：安装 APK / 触发 check / apply / 坏 sha 失败路径 / 打印设备状态 |
| `scripts/make-test-runtime.sh` | 造「App 内更新」测试载荷（合成版本 + 支持 Range 的本地清单源） |
| `scripts/zstd-ab.sh` | 首启解压 A/B（清状态 → 冷启 → 抓 logcat → 取中位） |
| `scripts/build-zstd-android.sh` | 交叉编译 `libzstddsh.so` + 独立解码器（可复现） |

---

## 4. 文档索引

| 文档 | 内容 |
|---|---|
| `BUILD.md` / `MANUAL-BUILD.md` | 从零到 APK / 绕过 Gradle 的手工打包（含踩坑） |
| `TOOLCHAIN.md` | 本机工具链实测（JDK/aapt2 arm64/Gradle 不可用） |
| `SELF-CONTAINED.md` | targetSdk 28 + bionic node 自包含 |
| `ANDROID-ADDON-BUILD.md` | 交叉编译 android-arm64 原生扩展（本轮 zstd 也走这条链） |
| `BIONIC-NODE.md` | Termux node 获取与 $ORIGIN 重定位 |
| `WARM-START.md` | 秒开：常驻服务 + 快路径 |
| `EXTRACTOR-PERF.md` | 解压器流水线优化（10.9s→6.0s） |
| `STARTUP-LEVERS.md` | ART/zstd/snapshot 实测；**§9 是本轮 zstd App 侧落地 + A/B 实测** |
| `KERNEL-OPTIONS.md` / **`KERNEL-UPDATE.md`** | 内核方案 / **本轮 `--apply` 真机实测记录（含 App 侧接入）** |
| `UPDATE.md` / `UPDATE-DRILL.md` / **`RUNTIME-UPDATE.md`** | 三条更新管线 / **App 内更新真机 e2e 记录** |
| `NODE.md` / `NODE-UPDATE.md` | node 升级到 26.14.0 与成对更新 |
| **`CONTROL-ATOMS.md`** / `CONTROL-INVENTORY.md` / `DATA-MEMBRANE.md` / `SECCOMP-SHIM.md` / `MODULE-HOOK.md` | 控制面（**原子总表：d0–d3 深度 × 15 个优先点 × 策略/审计 schema**） |
| `PERMISSIONS.md` / `CONTAINER.md` / `CLEANUP.md` | 权限层 / 容器模式 / 单版本清理 |
| **`REASONING-MODES.md`** | **「推理模型」四档位（控制细腻度轴，与官方推理等级分离；插件式、零改后端）** |
| **`REMOTE-ACCESS.md`** | **官方远程连接（QR/配对/Token）与本机 `web-access.json` 透传；真机配对实测** |
| **`DEEP-CONTROL.md`** | **深控落地总览：四档→膜/PM/cgroup/rlimit/seccomp/ptrace、无 root 降级、per-session、实测数字** |
| **`KNOWN-LIMITS.md`** | 已知边界与代价（**新增第 12 节：输入注入、服务端 cookie、部署形态、FRE、curl 事实**） |
| `AGENT-TEAM.md` | 子智能体派活经验（成功率/模板/五条经验） |

---

## 5. 四条更新管线（现状，全部真机跑过）

| 管线 | 命令 | 状态 |
|---|---|---|
| DSH 本体 | `scripts/update-vendor.sh --check / --to <ver>` | ✅（早些时候验证；上游最新就是 0.2.3-alpha.4） |
| node | `scripts/update-node.sh --check / --switch / --rollback` | ✅ |
| 内核（Cromite） | `scripts/update-kernel.sh --check / --apply / --rollback`；App 内 `KernelActivity`（用户点击） | ✅ 命令行 `--apply` 本轮首次跑通（下载/校验/安装/复查 + 预置 FRE）；✅ App 内检查/安装实测（5,711ms，失败路径 3,277ms）；回滚未跑（无上一版） |
| App 内 runtime | 用户点击 `UpdateActivity` 的「开始更新」+ `runtime/manifest.json`（`--es action check|apply` 仅验收用） | ✅ 本轮端到端跑通（**载荷是合成版本 0.2.3-alpha.5**，上游无新版本） |
| 跟随官方上游 | `scripts/follow-upstream.sh --check / --apply` | ✅ 新增：以 npm 官方 dist-tags 为准，`--apply` 才更新 vendor + zstd 资产 + App 内更新清单（手动执行） |

启动检查：`server/start.js` 异步写 `update-check.json`（三线汇总 + 47 项自检），**只检查不更新**，`DSH_UPDATE_CHECK=off` 可关。

> **更新触发规则（用户定调）**：App 只在用户点一下（快捷方式/更新页「开始更新」）时才下载安装；
> 没有任何后台/定时自动更新。官方上游发版后，维护者手动跑 `scripts/follow-upstream.sh --apply`
> 重建 Android 兼容 runtime 并刷新清单，用户再点一次完成升级。

### 5.1 官方设置页「版本与更新」入口（插件随 runtime 交付）

- 插件源码 `plugin/dshago-updates/`（`package.json` 的 `dsh.bundle.patch` + `dsh.client`，`client.js` 注册进官方
  `settings.general.group.updates.item`，id=`dshago-android`）。
- 打包：`scripts/pack-runtime.sh`（APK 内置 assets）与 `scripts/release-runtime.sh`（App 内更新）都把插件放进 runtime 的
  `plugin/dshago-updates/`，并在 runtime 根 `node_modules/@dshago/dshago-updates/` 放一份包名副本 —— runtime 以
  `DSH_HOME=<root>/.dsh` 启动，profile 目录（`<root>/.dsh/profiles/web`）的祖先链包含 `<root>`，patch 里的包名才解析得到。
- 加载：`server/start.js` 发现 `<DSH_ROOT>/plugin/dshago-updates/cordis.patch.yml` 存在时，spawn `dsh` 时在 profile 名
  之前追加 `--patch <绝对路径>`（`--patch` 是启动器 flag；写成 `web --port ... --patch` 会被 web 应用当成未知选项）。
- 验证：首页 `__DSH_BOOT__` 的 entries 含 `@dshago/dshago-updates`，`/plugins/??@dshago/dshago-updates/client.js&rev=...` 返回 200。

---

## 6. 控制面（零修改后端）

```
L1 官方 Cordis API → 工具调用级（pre/post-execute、agent/pre-step、llm/stream）
L2 模块钩子        → 860 个函数点（control/hook.mjs，热更新，+105ms）
L4 seccomp         → syscall 号级硬阻断（native/seccomp-shim，子进程继承）
L3 LD_PRELOAD      → 路径/地址级（PoC，未产品化）
```

维护性约束：审计追加写（`control/audit.jsonl`）；kill switch = `rm control/policy.json`。
已知不可行：改工具参数、改 loop 的 LLM 请求、按路径字符串过滤 seccomp、eBPF、FUSE mount。

---

## 7. 环境事实（换机必看）

| 项 | 值 |
|---|---|
| 设备 | 云手机 SM-S711U1 / Android 10 / API 29 / arm64；显示 720×1280（screencap 输出 1080×1920，1.5×） |
| 运行时 | **Android 自包含**：系统 sh + 可选 Magisk `su`；bionic node 从 filesDir/runtime 直接 exec（详见 docs/SELF-CONTAINED.md） |
| root | Magisk `su`（可选）；无 root 时 bionic node 以 App uid 运行 |
| **Magisk 放行 App** | `su -c 'magisk --sqlite "INSERT OR REPLACE INTO policies (uid,policy,until,logging,notification) VALUES (10102,2,0,1,1)"'`；不放行时 App 的 `su` 静默失败 |
| **输入注入** | **不可用**：`input tap/swipe/keyevent` 退出码 0 但界面不变（对照 Settings 截图 md5 相同）→ 自动化只能用 intent |
| **curl** | `/system/bin/curl`（Android bionic 7.64.1）：`-o` 写容器路径（/tmp、/home）**rc=23**；写 `/data/local/tmp` 正常。脚本一律用 `>` 重定向 |
| 网络 | `raw.githubusercontent.com` 不可达；GitHub release 直连超时；可用镜像 `ghfast.top` ≈0.85–1.4 MB/s（`gh-proxy.com` 仅 ~90 KB/s） |
| 构建 | Gradle 不可用（Cortex hook 破坏 glibc `remove()`）→ `bash scripts/manual-build.sh`（约 45–60s） |
| 端口 | 7070=dsh、8080=反代、3080=**当前会话 DSH（不能杀）**、18080=本地测试清单源 |
| 磁盘 | `/data` 约 19GB 可用；runtime 1.01GB；更新期需要约 1.5GB 临时空间 |

---

## 8. 已知问题 / 下一步

### P0（影响可用性）

1. **「真实上游升级」未验证**：上游最新就是 0.2.3-alpha.4（= 设备版本），App 内更新只验证了
   **合成版本 0.2.3-alpha.5**（内容相同、version +1）。通道、校验、切换、重启、回滚逻辑都真跑过，
   但真实版本跨度的兼容性只能等上游发新版。
2. **App 内更新的载荷格式是 gzip**（`RuntimeUpdater` 用内置 `GZIPInputStream`），
   首启资产已经是 zstd；两条通道格式不统一，未做（见 `RUNTIME-UPDATE.md` §8）。
3. **内核回滚未跑**：第一次 `--apply` 没有 `previous.apk`，`--rollback` 正确拒绝。
   要验证回滚，需要先跑第二次 `--apply` 产生上一版。App 内 `KernelActivity` 也还没做「上一版回滚」按钮。
4. **App 内内核更新只验证了同版本重装**：上游 Cromite 当前就是 153.0.8010.37（= 已装），
   跨版本升级要等上游发新版才能真测；下载/校验/安装/版本校验/失败路径都已真跑过。

### P1（体验）

4. **浏览器 UI 交互未验证**：本机不接受合成输入，只能截图证明渲染；真人操作正常。
5. **嵌入的 Cromite 带完整浏览器 UI（地址栏）**，没有隐藏/全屏开关。
6. **图标**：仍是矢量图（`res/drawable/ic_launcher.xml`）；AI 生图任务（Stable Horde）未取用。

### P2（能力）

7. **seccomp 按路径**：需 `SECCOMP_RET_USER_NOTIF` + supervisor；本机 `seccomp(2)` ENOSYS。
8. **反代没有独立鉴权**：现在同机任意进程 GET 8080 就拿到已认证 UI（比旧文档更弱，见 KNOWN-LIMITS 12.2）。
   缓解方向：App 私有 header/文件凭证、只接受内嵌 Chromium 的请求 —— 都未实现。
9. **真实模型往返下的控制面**：第二实例无 API key，只验证到 `MISSING_CREDENTIAL`。

### 上游阻断（非我们能解）

10. `node-addon-require-builtin` 无 android-arm64 官方构建（我们已自编，DSH 升级需重编）。
11. `seccomp(2)` ENOSYS。

---

## 9. 如何复现（从零）

```bash
# 1. 环境
git clone https://gitee.com/zhao-jiurong/dsh-ago && cd dsh-ago

# 2. 取官方包（1.1GB，约 20 分钟）
bash scripts/update-vendor.sh --to 0.2.3-alpha.4

# 3. 取 bionic node（Termux 26.14.0 + $ORIGIN 重定位）
bash scripts/fetch-bionic-node.sh

# 4. （可选）重编 android-arm64 原生扩展
bash scripts/build-android-addon.sh /tmp/narb-src 26.14.0

# 5. 打 runtime + APK（先用 zstd；原生 zstd 库已在 app/src/main/jniLibs）
bash scripts/pack-runtime.sh --zstd --zstd-level 9     # → assets/runtime.tar.zst（约 249MB）
bash scripts/manual-build.sh                            # → /home/sfghhb/apkbuild/com.dshago.apk（约 262MB）

# 6. 安装（先 cp 到 /data/local/tmp）并首次启动
tsu -c 'cp /home/sfghhb/apkbuild/com.dshago.apk /data/local/tmp/a.apk && pm install -r --user 0 /data/local/tmp/a.apk'
tsu -c 'am start -W -n com.dshago/.InitActivity'

# 7. （可选）装内核 Cromite（305–324MB）
bash scripts/update-kernel.sh --apply --url 'https://ghfast.top/https://github.com/uazo/cromite/releases/download/v153.0.8010.37-.../arm64_ChromePublic.apk'
#   安装后脚本会自动预置「跳过首次运行」prefs；App 下次启动走 ActivityView 嵌入内核

# 8. （可选）App 内更新端到端（本地合成载荷）
bash scripts/make-test-runtime.sh --build --manifest --serve
bash scripts/e2e-runtime-update.sh install
bash scripts/e2e-runtime-update.sh check
bash scripts/e2e-runtime-update.sh apply

# 9. （可选）zstd 首启 A/B
LABEL=gzip bash scripts/zstd-ab.sh 3
LABEL=zstd bash scripts/zstd-ab.sh 3
```

---

## 10. 给接手者的三条建议

1. **先读 `KNOWN-LIMITS.md` 第 12 节** —— 今天新增的边界（输入注入不可用、服务端 cookie 让 8080
   变成已认证通道、node 部署形态、FRE 预置、curl 是 bionic 版）会直接决定你怎么测。
2. **改 Kotlin 后必须 `bash scripts/manual-build.sh`** —— Gradle 不可用；手工链是唯一验证途径。
   构建目录用独立的 `BUILD_DIR`，不要覆盖别人正在用的 APK。
3. **测试用独立 DSH_HOME + 不同端口；绝对不要 kill 3080**（那是当前会话）。
   App 自己的 8080 实例在被测时可以被重启（更新/清数据都属于被测行为），但测完要让它恢复 200。
