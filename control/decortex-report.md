# decortex-report：移除 Cortex Terminal 外部依赖残留

目标：App 改为 **Android 自包含（系统 sh + 可选 Magisk su）**，不再依赖 Cortex/容器终端的 glibc node。

## 1. 删除清单

### 1.1 App Kotlin（app/src/main/java/com/dshago/）

- `FirstRunInitializer.kt`
  - 删除常量 `CONTAINER_PKG = "org.cortex.terminal"`（容器终端包名）
  - 删除常量 `SDCARD_DIR = "/sdcard/dsh-ago"`（容器可读共享目录）
  - 删除常量 `BOOTSTRAP_CMD = "bash /sdcard/dsh-ago/container-bootstrap.sh"`（无 root 兜底剪贴板命令）
  - 删除常量 `ROOT_DIR = "/data/local/tmp/dsh-ago"`（删除后无引用）
  - 删除死代码 `RUNTIME_ENTRIES` / `syncToRoot()` / `syncToSdcard()`（已停用的「复制 runtime 到共享位置」路径）
  - 类 doc 注释与 `doInit()` 的「同步已停用」注释改为自包含表述（去掉 /sdcard/dsh-ago / 容器）
- `InitActivity.kt`
  - 删除「复制启动命令」按钮及 `copyBootstrapCommand()`
  - 删除「打开容器终端」按钮及 `openContainerTerminal()`
  - 删除随之失效的 import：`ClipData` / `ClipboardManager` / `Context`
- `RuntimeUpdater.kt`：删除常量 `SDCARD_DIR = "/sdcard/dsh-ago"`，注释去掉「容器共享目录」
- `UpdateActivity.kt`：注释去掉「/sdcard/dsh-ago 中转/兼容路径」

### 1.2 运行时脚本 tsu → su（随包）

- `server/start.js`：kernel 版本检查 `execCapture('tsu', ['-c','dumpsys webviewupdate'])` → `execCapture('su', …)`；两处注释同步
- `scripts/deep-cgroup.sh`：权限降级链去掉 tsu（`direct|tsu|sudo|su` → `direct|sudo|su`）
- `scripts/container-run.sh`：root 检测去掉 tsu 分支（仅保留 `su`）
- `server/test/update-check.test.mjs`：假 tsu 改假 su（`makeFakeTsu` → `makeFakeSu`），与 start.js 保持一致

### 1.3 文档

- `README.md`：root 运行方式改为「Android 自包含（系统 sh + 可选 Magisk su）」
- `docs/HANDOFF.md`：环境表「运行时 / root / Magisk 放行」三行改为自包含 + Magisk su
- `docs/FIRST-RUN.md`：§一流程图去掉 `/sdcard/dsh-ago`；§三整段改为「无 root 也能自包含运行」；§六 1/2 标注「已解决 / 已废弃」；相关文件指向 `SELF-CONTAINED.md`

## 2. 验证

### 2.1 grep 复核

- `grep -rn "org.cortex\|CONTAINER_PKG\|container-bootstrap\|/sdcard/dsh-ago" app/` = **0** ✓
- 运行时脚本 tsu 残留 = **0**（`server/start.js`、`scripts/deep-cgroup.sh`、`scripts/container-run.sh`、`server/test/update-check.test.mjs` 均无 `\btsu\b`）✓

### 2.2 构建验证

- `bash scripts/manual-build.sh`：**exit 0，APK 产出 ✓**
  - 产物：`/home/sfghhb/apkbuild/com.dshago.apk`（262,048,722 字节）
  - `kotlinc` 编译 0 error（仅 2 条既有 warning：`ACTION_INSTALL_PACKAGE` deprecated、inline 性能提示，非本次改动引入）
  - `apksigner verify` v3 通过，签名者 1

## 3. 剩余开发脚本说明（「开发脚本除外」）

以下脚本仍含 `tsu`，但均为**开发/调优脚本，不进 runtime 包**（`pack-runtime.sh` 只打入
`container-bootstrap.sh` / `scripts/container-run.sh` / `scripts/deep-cgroup.sh` / `scripts/deep-fuse.sh`）：

- `scripts/startup-bench.sh`（已加「仅开发」注释；真机 ART/zstd 基准）
- `scripts/zstd-ab.sh`、`scripts/build-zstd-android.sh`（zstd 编译 / 压测）
- `scripts/warm-start-bench.sh`（冷启动基准）
- `scripts/update-kernel.sh`（Cromite 内核装包）
- `scripts/follow-upstream.sh`、`scripts/e2e-runtime-update.sh`（上游跟进 / e2e 测试）

`control/*.md`（bash-fix / node-pm / deep-gaps / APP-CONTROL / cgroup / benchmark 报告）里的 `tsu`
均为历史实测记录，非运行时脚本。

## 4. 遗留说明（未改）

- `scripts/container-bootstrap.sh` / `scripts/container-run.sh` 仍由 `pack-runtime.sh` 打入 runtime，但 App
  已不再引用（`BOOTSTRAP_CMD` / `RUNTIME_ENTRIES` 已删）；其内 `org.cortex` 路径检测仅作历史兜底，
  不影响自包含启动。
- 未改 vendor、未 commit、未装真机、未碰 3080/8080。
