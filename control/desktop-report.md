# 桌面包报告（desktop packaging, v0.2.0）

> 配套：`scripts/pack-desktop.sh`（实现）。把「完整 runtime」打成**独立运行的桌面三平台发行包**
> （无 Android APK），与本仓库 `scripts/pack-runtime.sh`（APK 内置 runtime，bionic node）互补。
> 不 commit `dist/desktop` 大文件、不装真机、不碰 3080/8080。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 目标平台/架构 | `linux-x64 / linux-arm64 / darwin-x64 / darwin-arm64 / win-x64`（5 目标 / 3 平台） |
| node 发行包 | nodejs.org 官方 **glibc/mac/win** 包（默认 `v26.15.0` LTS），**非** Android bionic node |
| 校验 | 下载后按官方 `SHASUMS256.txt` 校验 sha256 |
| 启动入口 | `server/start.js`（反代 + dsh 子进程管理器）+ `start.sh` / `start.cmd` |
| 产物 | `dist/desktop/<ver>/dsh-ago-<os>-<arch>.tar.gz` + `SHA256SUMS.txt` |

## 1. 与 APK runtime 的差异

- **node 不同**：桌面包用 nodejs.org 官方发行包（linux/darwin: `bin/node` + `lib/`；win: `node.exe`），
  支持 glibc/macOS/Windows；APK 内用 Android bionic node。
- **不含 Android 专属产物**：`native/seccomp-shim`（Android addon）、`ptrace-supervisor`、
  `fuse-guard`、bionic node、container 兜底脚本均**不打进桌面包**；桌面的深控
  （seccomp/cgroup/ptrace/FUSE）由 `server/start.js` 按 platform guard **静默降级**。
- **平台 native addon**：只处理 `@deepseek-ai/node-addon-system` 一族——
  `linux-arm64` 已随 `vendor-current` 装好（glibc/musl system.node + landlock-run）；
  `linux-x64` / `darwin-x64` / `darwin-arm64` 从 npm 拉对应平台包；
  `win-x64` 官方未发布 win32 平台包（optionalDependencies 里没有），跳过并记录。

## 2. 包内容（每平台 tar.gz）

```
node/                    ← 官方 node 发行包解包
server/start.js          ← 反代 + dsh 子进程管理器（唯一启动入口）
server/package.json      ← 元数据
server/node_modules/     ← start.js 纯 JS 依赖闭包（http-proxy/ws 等；node-pty 不打，dsh 终端自带 prebuilds）
vendor-current/          ← node_modules + deepseek-ai 审计树 + package*.json + tree.json
plugin/<name>/           ← 含 cordis.patch.yml 的插件（dshago-updates、dshago-reasoning-modes）
node_modules/@dshago/    ← 同批插件包名副本
control/                 ← 控制膜（hook/策略/算子/AIOS/反馈/闭环/sandbox-exec，剔除运行时可写状态与测试）
start.sh / start.cmd     ← 启动脚本（设 DSH_ROOT/DSH_HOME、端口参数、打开浏览器）
README                   ← 桌面包使用说明
```

## 3. 当前构建状态（如实记录）

| 平台 | 状态 |
| --- | --- |
| **linux-arm64** | ✅ **已构建**（本机构建机同构，原生闭包完整，已跑本地解包启动验证） |
| linux-x64 | ❌ 未构建（交叉平台，本机 linux-arm64 只能产出、不能运行验证；原生闭包需在 x64 重跑） |
| darwin-x64 / darwin-arm64 | ❌ 未构建（macOS 需在 macOS 上跑本脚本 + npm install） |
| win-x64 | ❌ 未构建（Windows 需在 Windows 上跑本脚本；`node-addon-system` 无 win32 包，已按脚本跳过） |

**当前唯一产物**（linux-arm64）：

- 路径：`dist/desktop/0.2.3-alpha.4/dsh-ago-linux-arm64.tar.gz`
- 字节数：**344,269,738 B**（≈ 328 MiB / 329 MB）
- sha256：`d33279876de38f3a8953a2d7d4958c83a031f7922219b30e8165da038c733763`

> `scripts/pack-desktop.sh --only linux-arm64` 可复现；`--only linux-x64,darwin-arm64` 等可产出
> 其它目标，但交叉平台包的原生可选依赖（@img/sharp、@koromix/koffi、sherpa-onnx 等）仍是
> 本机 linux-arm64 构建，真正的 x64/darwin/win 原生闭包需在对应平台重跑。

## 4. 构建命令

```bash
scripts/pack-desktop.sh                          # 构建全部 5 个目标
scripts/pack-desktop.sh --only linux-arm64       # 只构建本机平台（本地验证）
scripts/pack-desktop.sh --only linux-x64,darwin-arm64
scripts/pack-desktop.sh --node-version v24.24.0  # 指定 node 版本
scripts/pack-desktop.sh --no-verify              # 只打包，不跑本地解包启动验证
```

环境变量：`REPO` / `VERSION` / `OUT_DIR` / `CACHE_DIR` / `NODE_VERSION`。

## 5. 限制（如实记录）

1. **只产出 linux-arm64**：macOS/Windows 未构建，不是「三平台全绿」，是「脚本已就绪、
   仅本机同构平台完成」。
2. **交叉平台包原生闭包不完整**：x64/darwin/win 的其它原生可选依赖仍是本机构建，需对应平台重跑。
3. **深控在桌面静默降级**：seccomp/cgroup/ptrace/FUSE 是 Android 专属产物，桌面端按 platform guard 降级，
   `server/start.js` 的 dsh 子进程控制膜（hook/policy/算子/AIOS/反馈/闭环）照常生效。
