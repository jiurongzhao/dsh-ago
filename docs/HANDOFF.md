# 交接文档（HANDOFF）

> 生成时间：2026-12-09 22:45（Asia/Shanghai）
> 仓库：`https://gitee.com/zhao-jiurong/dsh-ago`（公开）
> 当前 HEAD：见 `git log -1`

## 0. 一句话概括

**给 DeepSeek Harness 套一个 Android 壳：官方前端零修改、官方后端零修改，手机装完点开即用。**

---

## 1. 最终架构

```
Android APK（com.dshago，约 317MB）
 ├─ InitActivity      启动页：解压进度 → 启动服务 → 轮询 8080 → 就绪进 WebView
 ├─ MainActivity      WebView 加载 http://127.0.0.1:8080
 ├─ DshServerService  前台服务：常驻 node，被杀自动拉起（≤5s）
 ├─ 权限层            无障碍/悬浮窗/后台白名单/全文件
 └─ assets/runtime.tar.gz（316MB）
      ├─ node（bionic，Termux 26.14.0，RUNPATH 重定位 $ORIGIN）
      ├─ server/（外部反向代理 start.js：补 token + 转发 WS）
      └─ vendor-current/（381 个 @deepseek-ai 包 + 第三方依赖）
           └─ node-addon-require-builtin/…/require_builtin.node（自编 android-arm64）

运行时链路：
  点图标 → 解压（首启 5.3s / 之后跳过）→ exec bionic node → dsh web(7070)
         → 我们的反代(8080，补 token) → WebView 显示官方 UI
```

**零修改验证**：
- `git log --diff-filter=M -- vendor` 为空
- 官方页面「响应体与上游逐字节一致」（smoke 断言）
- 无 HTML 注入（`grep -c "__dsh/" server/start.js` = 0）

---

## 2. 已达成的关键指标（全部真机实测）

| 指标 | 数值 | 出处 |
|---|---|---|
| **装完即用** | 真·首启全自动（解压→起 node→进界面） | `docs/SELF-CONTAINED.md` |
| 再次打开速度 | **328ms**（服务常驻，WebView 首绘） | `docs/WARM-START.md` |
| 首启解压 | **5.3–6.1s**（71433 文件；优化前 10.9–13.2s） | `docs/EXTRACTOR-PERF.md` |
| APK 体积 | ~317MB | — |
| 服务自愈 | kill node 后 ≤5s 自动拉起 | `docs/WARM-START.md` |
| 控制面开销 | +105ms（噪声级） | `docs/DATA-MEMBRANE.md` |
| 更新增量 | 已是最新时 1/381 包变化 | `docs/RUNTIME-UPDATE.md` |

---

## 3. 目录结构

```
app/                    Android 工程（Kotlin，无 androidx，手工 aapt2+kotlinc+d8 打包）
server/                 外部反向代理（唯一的「我们的后端交互层」）
vendor-current/         381 个官方包 + 依赖（运行时产物，不入库）
scripts/                打包/更新/清理/构建工具链脚本
control/                控制面（hook.mjs + policy.json + audit.jsonl）
native/seccomp-shim/    seccomp 静态过滤器 addon（含 android-arm64 产物）
kernel/                 内核更新清单
runtime/                应用内更新清单（schema 2：registry / scope / channel）
plugin/                 数据膜插件（可选形态；收敛后主用 control/ 三文件）
docs/                   全部文档（见下）
```

## 4. 文档索引

| 文档 | 内容 |
|---|---|
| `BUILD.md` | 从零到 APK 的完整步骤 |
| `MANUAL-BUILD.md` | 绕过 Gradle 的手工打包（含踩坑） |
| `TOOLCHAIN.md` | 本机工具链实测（JDK/sdkmanager/aapt2 arm64/Gradle 不可用） |
| `SELF-CONTAINED.md` | targetSdk 28 + bionic node 自包含（含上游阻断点） |
| `ANDROID-ADDON-BUILD.md` | 交叉编译 android-arm64 原生扩展（NDK r27c + bionic sysroot） |
| `BIONIC-NODE.md` | Termux node 获取与 $ORIGIN 重定位 |
| `WARM-START.md` | 秒开：常驻服务 + 快路径（含 NetworkOnMainThread 坑） |
| `EXTRACTOR-PERF.md` | 解压器流水线优化（10.9s→6.0s） |
| `STARTUP-LEVERS.md` | ART/zstd/snapshot 实测（zstd 采用，ART 与快照不采用） |
| `KERNEL-OPTIONS.md` / `KERNEL-UPDATE.md` | 内核方案调研与清单驱动更新 |
| `UPDATE.md` / `UPDATE-DRILL.md` / `RUNTIME-UPDATE.md` | 三条更新管线与实战演练 |
| `NODE.md` / `NODE-UPDATE.md` | node 升级到 26.14.0 与成对更新 |
| `CONTROL-INVENTORY.md` | 九域 860 个可包装导出点盘点 |
| `PLUGIN-CONTROL.md`（如存在）/ `DATA-MEMBRANE.md` | 控制面：L2 数据膜 |
| `SECCOMP-SHIM.md` | 控制面：L4 syscall 级阻断 |
| `MODULE-HOOK.md` | L2 模块钩子 PoC |
| `PERMISSIONS.md` | 权限层与 SDK 版本矩阵 |
| `CONTAINER.md` | 容器模式（备选路径） |
| `CLEANUP.md` | 单版本清理（prune） |
| `KNOWN-LIMITS.md` | 已知边界与代价（**必读**） |
| `AGENT-TEAM.md` | 子智能体实战手册（派活模板/成功率/35 个 agent 清单） |

---

## 5. 三条更新管线（均已实测）

| 管线 | 命令 | 状态 |
|---|---|---|
| DSH 本体 | `scripts/update-vendor.sh --check / --to <ver>` | ✅ 370/370 sha512 校验、原子切换、失败回滚、自动 prune |
| node | `scripts/update-node.sh --check / --switch / --rollback` | ✅ |
| 内核 | `scripts/update-kernel.sh --check / --apply` | ⚠️ `--check` 可用，`--apply` 未真跑（305MB） |
| App 内 runtime | `RuntimeUpdater.kt` + `runtime/manifest.json` | ⚠️ 设计为官方 npm 源 + 增量；**未端到端验证** |

启动检查：`server/start.js` 异步写 `update-check.json`（三线汇总 + 47 项自检），`DSH_UPDATE_CHECK=off` 可关。

---

## 6. 控制面（零修改后端）

```
L1 官方 Cordis API → 工具调用级（pre/post-execute、agent/pre-step、llm/stream）
L2 模块钩子        → 860 个函数点（control/hook.mjs，热更新，+105ms）
L4 seccomp         → syscall 号级硬阻断（native/seccomp-shim，子进程继承）
L3 LD_PRELOAD      → 路径/地址级（PoC，未产品化）
```

**两条维护性约束**（用户定调）：
1. 审计**追加写**（`control/audit.jsonl`）
2. **kill switch**：`rm control/policy.json` → 下一轮热更新即全放行

**已知不可行**（官方明确禁止或内核限制）：
- 改工具参数（`PreToolDecision` 注释 "Input rewriting is excluded"）
- 改 loop 构建的 LLM 请求（deep-frozen）
- **按路径字符串过滤 seccomp**（静态 BPF 不能解引用用户指针；本机 `seccomp(2)` 返回 ENOSYS）
- eBPF（`unprivileged_bpf_disabled=2`）、FUSE mount（无 CAP_SYS_ADMIN）

---

## 7. 环境事实（换机必看）

| 项 | 值 |
|---|---|
| 设备 | 云手机 SM-S711U1 / Android 10 / API 29 / arm64 |
| 运行时 | Cortex Terminal（org.cortex.terminal v1.29.4.1）提供的 Ubuntu GLIBC 2.43 容器 |
| 内核 | Linux 5.10.134 aarch64 |
| node | `/opt/node26` = v26.14.0（glibc，容器内）；bionic node 在 `server/prebuilt/bionic-node/` |
| root | 真 Android root 用 `tsu`；容器内 `su` 只是容器 root |
| 构建 | **Gradle 不可用**（Cortex hook 破坏 glibc `remove()`）→ 手工 aapt2 + kotlinc + d8 + apksigner |
| 已知坑 | `curl -o <路径>` 会被容器钩子吞（用 `>` 重定向）；`&` 起的进程随 bash 调用结束被杀 |

---

## 8. 已知问题 / 下一步

### P0（影响可用性）
1. **App 内更新未端到端**：`RuntimeUpdater.kt` 设计为官方 npm 源 + 增量，但从未在设备上跑通（清单是 schema 2 源描述）。
2. **内核 `--apply` 未实测**（305MB 下载 + pm install）。

### P1（体验）
3. **zstd 未在 App 侧启用**：打包侧已有 `--zstd -9`（体积 −21%），但 Java 侧纯 Java zstd 无提速，native 需编 Android `.so`。
4. **首启 6s**：gzip inflate 是硬下界，换 zstd 预计到 4.7–5.5s（估算未 A/B）。
5. **图标**：当前矢量图（`res/drawable/ic_launcher.xml`）；AI 生图任务（Stable Horde）曾排队未取用。

### P2（能力）
6. **seccomp 按路径**：需 `SECCOMP_RET_USER_NOTIF` + supervisor，本机内核 `seccomp(2)` ENOSYS → 换设备才可能。
7. **真实模型往返下的控制面**：第二实例无 API key，只验证到 `MISSING_CREDENTIAL`。

### 上游阻断（非我们能解）
8. **`node-addon-require-builtin` 无 android-arm64 官方构建** —— 我们已自编（`docs/ANDROID-ADDON-BUILD.md`），但每次 DSH 升级若该包结构变化需重编。
9. **`seccomp(2)` ENOSYS**：本机内核缺该 syscall。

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

# 5. 打 runtime + APK
bash scripts/pack-runtime.sh --with-node server/prebuilt/bionic-node/bin/node
bash scripts/manual-build.sh

# 6. 安装（注意先 cp 到 /data/local/tmp）
tsu -c 'cp /home/sfghhb/apkbuild/com.dshago.apk /data/local/tmp/a.apk && pm install -r --user 0 /data/local/tmp/a.apk'
tsu -c 'am start -W -n com.dshago/.InitActivity'
```

---

## 10. 给接手者的三条建议

1. **先读 `KNOWN-LIMITS.md`** —— 那里记录了所有代价与不可能项，避免重复踩坑。
2. **改 Kotlin 前先跑 `bash scripts/manual-build.sh`** —— Gradle 不可用，手工链是唯一验证途径。
3. **测试用独立 DSH_HOME + 不同端口** —— 不要 kill 正在用的实例（它可能就是别人的会话）。
