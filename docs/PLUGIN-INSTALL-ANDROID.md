# Android 设备插件安装（pnpm worker.js 修复说明）

## 问题现象

Android 云手机（bionic）上通过 GUI 或 `dsh plugin add` 安装插件失败，pnpm 日志只有一行：

```
pnpm: Worker pnpm#1 exited with code 1
    at Worker.<anonymous> (.../bin/pnpm.cjs:77813:27)
```

无任何网络/权限/磁盘错误，npm registry 连通正常。

## 根因

`server/prebuilt/pnpm/pnpm.cjs`（pnpm 9.15.9 的 dist bundle）**并非自包含**。
其 tarball 解包走 worker pool（@pnpm/worker），入口按 `__dirname` 找同目录文件：

```js
new WorkerPool({ workerScriptPath: path.join(__dirname, "worker.js") })
```

旧打包链路（`scripts/fetch-pnpm.sh` + `scripts/pack-runtime.sh` + 根换 runtime bin）
只带了 `pnpm.cjs`，漏了 `worker.js`，导致任何 `pnpm add` 在解包阶段必死。
与 bionic/node 版本无关——同一 bin 目录补上同版本 `worker.js` 后秒过。

## 修复内容（本仓库）

| 文件 | 改动 |
| --- | --- |
| `scripts/fetch-pnpm.sh` | 同时解出 `dist/worker.js`，双文件 sha256 校验，`SHA256SUMS` 两行 |
| `scripts/pack-runtime.sh` | bionic 分支打 runtime 时把 `worker.js`（644）一并打进 `<runtime>/bin`，缺省告警 |
| `server/start.js` | `ensurePnpmShim` 启动时诊断 worker.js 缺失并 `console.warn` 给出报错特征 |
| `server/prebuilt/pnpm/` | 新增 `worker.js`（sha256 见 SHA256SUMS）+ README 成对部署说明 |

pnpm.cjs `176d9190…860ac`，worker.js `98bac868…656ba`（pnpm 9.15.9，需 node ≥ 18.12）。

## 生效条件

- **需重新打包 runtime 并重装/更新 APK**（worker.js 随 `<runtime>/bin` 分发）。
- 线上旧 runtime 应急（不重装 APK）：root 把**与线上 pnpm.cjs 同版本**的 worker.js
  放进 `/data/user/0/com.dshago/files/runtime/bin/`（644）即可，无需改 shim。
  - 线上 pnpm.cjs 若是 8.15.9：取 pnpm 8.15.9 tarball 里的 `dist/worker.js`。
  - 若是 9.15.9：直接用 `server/prebuilt/pnpm/worker.js`。

## 真机验证（Android 10 arm64 / bionic node v26.14.0）

对照实验（同机、同 registry、同临时 DSH_HOME）：

- `bin/` 仅 pnpm.cjs：`plugin --profile web add -w --ignore-scripts @deepseek-ai/dsh-feishu@0.3.0-rc.2`
  → `Worker pnpm#5 exited with code 1`，EXIT=1（复现线上故障）。
- `bin/` 补 worker.js：同命令 EXIT=0，`+ @deepseek-ai/dsh-feishu 0.3.0-rc.2`，
  `Done in 3.7s using pnpm v9.15.9`（31 包全部 resolve/download/add）。

验证路径与线上一致：`runtime/bin/node`（bionic）→ `vendor-current` 的 dsh CLI →
`spawn pnpm`（PATH shim）→ `pnpm.cjs`。

## profile .npmrc seed（postinstall 平台限制的配套修复）

**问题**：`@larksuite/cli`（dsh-feishu 传递依赖）的 postinstall 显式拒绝
`android-arm64`（`Unsupported platform: android-arm64`）。pnpm 9 默认跑依赖
lifecycle 脚本，故 worker.js 修复后不带 `--ignore-scripts` 的安装仍以
ELIFECYCLE 失败（npm 兜底同样失败）。

**方案**：`server/start.js` 新增 `ensureProfileNpmrc()`，在 `buildDshEnv()`（拉起
dsh server 前）对 `DSH_HOME/profiles/` 下所有已存在 profile（至少 `web`）幂等
seed `.npmrc`：

- 文件不存在 → 创建（含注释 + `ignore-scripts=true`），与 `--ignore-scripts` 等效；
- 已存在且无 `ignore-scripts` 行 → 追加一行，保留用户其它配置（含无尾换行处理）；
- 已有 `ignore-scripts` 行（含用户显式 `=false`）→ 不动，尊重用户选择；
- profile 目录不存在（全新安装）→ 创建目录并放 `.npmrc`：已实测**不干扰** DSH
  首次创建 profile（目录里仅 .npmrc 时，`dsh plugin --profile web add` 正常初始化
  cordis.patch.yml / package.json / pnpm-workspace.yaml 并安装成功，.npmrc 原样保留）；
- 任何失败只 `console.warn`，不影响启动。

**真机验证**（Android 10 arm64 / bionic node v26.14.0）：

- 函数级 5 场景全过：全新创建 / 追加保留 / 尊重 =false / 多 profile / 幂等；
- e2e：临时 DSH_HOME 仅 seed 出 `profiles/web/.npmrc` 后，`plugin --profile web add -w
  @deepseek-ai/dsh-feishu@0.3.0-rc.2`（**不带** --ignore-scripts）EXIT=0，31 包装完，
  postinstall 被跳过、包本体正常落盘。

**风险与回滚**：`ignore-scripts=true` 会跳过**所有**依赖的 lifecycle 脚本——Android
上需要编译原生 addon 的依赖（理论风险，目前插件集未遇到）将不会构建。回滚：删除
profile 下 `.npmrc` 的该行即可；seed 不会复活用户已显式设置 `ignore-scripts=false`
的文件。

**生效条件**：随 `server/start.js` 更新（APK 内），无需重打 runtime。

## 已知遗留（与本修复无关，另行跟进）

- `dsh plugin add` 转发 pnpm  verbatim；profile 目录是 workspace root，需带 `-w`
  （GUI 路径自行处理，不受影响）。
