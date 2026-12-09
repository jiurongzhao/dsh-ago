# vendor 自我更新：scripts/update-vendor.sh + server/start.js 启动检查（2026-12-09）

> 目标：在不重新打包 APK 的前提下，把设备上的 `vendor/deepseek-ai`（370 个
> `@deepseek-ai/*` 包）整体更新到 npm registry 上的新版本，并让服务端启动时
> 自动“检查 + 提示”（不自动安装）。

## 设计原则

- **只检查 + 提示 + 手动/可调用地更新**，绝不在 APK 里自动安装。
- 全程中文日志，写入 `logs/update-<时间戳>.log`。
- 每个 tgz 都用 registry 的 `dist.integrity`（sha512）校验，不匹配**立即中止**。
- 切换用 `vendor-current` 符号链接，保留上一版目录；自检失败自动回滚。

## 版本模型（实测，重要）

本 monorepo **不是所有包同版本**。以 `0.2.3-alpha.3 → 0.2.3-alpha.4` 为例：

| 类别 | 数量 | 版本 | 解析方式 |
|---|---|---|---|
| `dsh-*` 同步发版包 | 361 | `0.2.3-alpha.3 → 0.2.3-alpha.4` | 直接用 `--to` 的版本 |
| 基础独立发版包 | 9 | 各自独立（见下） | 取该包 `versions` 里的最大语义化版本 |

9 个独立发版的基础包及本次实测解析结果：

| 包 | 旧 | 新（= versions 最大） |
|---|---|---|
| `cordis` | 4.2.0-alpha.2 | 4.2.0-alpha.3 |
| `schemastery` | 3.20.0-alpha.2 | 3.20.0-alpha.3 |
| `cosmokit` | 1.10.0-alpha.2 | 1.10.0-alpha.3 |
| `cordis-plugin-group` | 1.2.0-alpha.2 | 1.2.0-alpha.3 |
| `cordis-plugin-include` | 1.2.0-alpha.2 | 1.2.0-alpha.3 |
| `cordis-plugin-loader` | 1.2.0-alpha.2 | 1.2.0-alpha.3 |
| `cordis-plugin-timer` | 1.3.0-alpha.2 | 1.3.0-alpha.3 |
| `node-addon-system` | 0.1.2 | 0.1.2（不变） |
| `node-addon-system-linux-arm64` | 0.1.2 | 0.1.2（不变） |

> “最新”有两条口径，别混淆：`dist-tags.latest` 是**稳定频道**（当前 `0.2.2-rc.5`），
> 而 `versions` 里的**最大版本**才是真正最新发布（当前 `0.2.3-alpha.4`）。脚本与
> 启动检查都用后者判断「是否需要更新」。

## 用法

```bash
# 1) 检查（只读，不下载）
bash scripts/update-vendor.sh --check

# 2) 更新到指定版本（下载 + sha512 校验 + 解压 + 装第三方依赖 + 切换 + 自检）
bash scripts/update-vendor.sh --to 0.2.3-alpha.4

# 3) 只更新 @deepseek-ai/*，不装第三方依赖（旧布局，vendor 不完整）
bash scripts/update-vendor.sh --to 0.2.3-alpha.4 --no-deps

# 4) 复用已下载的 vendor-0.2.3-alpha.4/deepseek-ai，只装依赖 + 切换
bash scripts/update-vendor.sh --to 0.2.3-alpha.4 --reuse

# 5) 只下载+校验+解压+（装依赖），不切换
bash scripts/update-vendor.sh --to 0.2.3-alpha.4 --dry-run

# 6) 小规模验证流程（只处理前 5 个包，不切换）
bash scripts/update-vendor.sh --to 0.2.3-alpha.4 --dry-run --limit 5
```

> `--with-deps` 是默认行为，可省略；`--no-deps` 显式关闭（回到只含
> `@deepseek-ai/*` 的旧行为，跑真实 dsh 会缺第三方依赖）。

### `--check` 真实输出

```text
[2026-12-09 07:53:27] 日志文件：/home/sfghhb/work/dsh-ago/logs/update-20261209-075327.log
[2026-12-09 07:53:27] 执行 --check：对比本地与 registry 的 dsh 版本
[2026-12-09 07:53:28] 当前版本：0.2.3-alpha.3
[2026-12-09 07:53:28] registry dist-tags.latest：0.2.2-rc.5
[2026-12-09 07:53:28] registry dist-tags.alpha：0.2.3-alpha.4
[2026-12-09 07:53:28] 版本序列最新：0.2.3-alpha.4
[2026-12-09 07:53:28] 结论：需要更新（当前 0.2.3-alpha.3 → 最新 0.2.3-alpha.4）
```

退出码 0。

## 更新流程（`--to`）

1. 收集 `vendor/deepseek-ai/*/package.json` 的 `name`（370 个）。
2. 逐个**串行**处理（失败重试 2 次，共 3 次）：
   - 解析目标版本（先试 `--to` 版本，不存在则取该包最大版本）；
   - `npm pack <name>@<版本> --pack-destination <tmp>`；
   - 取 registry 的 `dist.integrity`，对 tgz 算 `openssl dgst -sha512 -binary | openssl base64 -A`，
     不匹配**立即中止**；
   - `tar -xzf` 解压（tgz 内是 `package/` 目录），组装成
     `vendor-<版本>/deepseek-ai/<短名>`。
3. （`--with-deps`，默认）在 `vendor-<版本>/` 生成最小 `package.json` 后跑
   `npm install --omit=dev --ignore-engines --no-audit --no-fund --foreground-scripts`，
   得到自包含的 `vendor-<版本>/node_modules`（370 个 `@deepseek-ai/*` + 58 个第三方依赖）。
   装完校验 `fuzzysort`、`zod` 存在，并把 `npm ls --json` 依赖树写入 `tree.json`；
   `package-lock.json` 保留作 integrity 来源。
4. 切换：`ln -sfn vendor-<版本> vendor-current`（保留旧目录）。
5. 自检：`node server/test/smoke.mjs`（独立端口 18080/18081/17070，**11 项**；
   2026-12-09 起终端改用官方内置插件，断言随自研注入终端的删除而调整，见 [VERIFY](VERIFY.md)）。
   - 通过 → 完成；
   - 失败 → 自动切回上一版并重跑自检，退出非 0。

## 启动时检查（server/start.js）

- 启动后**异步** `fetch` registry 一次（5s 超时，失败静默，不阻塞启动、不自动安装）。
- 结果写 `${DSH_STATE:-/data/local/tmp/dsh-ago}/update-check.json`：

```json
{
  "current": "0.2.3-alpha.3",
  "latest": "0.2.2-rc.5",
  "alpha": "0.2.3-alpha.4",
  "maxVersion": "0.2.3-alpha.4",
  "needsUpdate": true,
  "checkedAt": "2026-12-09T08:09:20.629Z"
}
```

- 控制台打一行日志：
  `[update-check] 当前 0.2.3-alpha.3 / 最新 0.2.3-alpha.4（可更新到 0.2.3-alpha.4）`
- `DSH_UPDATE_CHECK=off` 可关闭。
- `DSH_VENDOR` 默认值解析顺序：`vendor-current/deepseek-ai/dsh` → 回退
  `vendor/deepseek-ai/dsh`（旧布局兼容）。

## 已验证 / 未验证

**已验证（本机实测）**

- `bash -n scripts/update-vendor.sh`、`node --check server/start.js` 通过。
- `--check` 真实输出见上。
- `--dry-run --to 0.2.3-alpha.4 --limit 5` 的「解析版本 + 下载 + sha512 校验 + 解压」
  链路已走通（首包是 `cordis-plugin-group`，自动解析到独立版本 `1.2.0-alpha.3`）。
- 启动检查：用带 `package.json` 的假上游跑 `start.js`，`update-check.json` 字段正确、
  日志行正确、`DSH_UPDATE_CHECK=off` 可关、`vendor-current` 优先解析正确。
- 自检 `server/test/smoke.mjs` 在独立端口下 **8/8 通过**（commit af57702/aa81d87）。

**未验证（需完整跑一次 / 或受环境限制）**

- **全量 370 包下载**未执行（耗时且可能超时）——需在目标机上完整跑一次
  `bash scripts/update-vendor.sh --to 0.2.3-alpha.4` 才算真正升级。
- 脚本**只更新已存在的包**，不自动引入新版本里新增的 `@deepseek-ai/*` 包
  （0.2.3-alpha.4 相对 alpha.3 新增了 `dsh-environment`、`libreoffice-kit-*` 等），
  新包需要单独同步到 vendor。
- 「自检失败自动回滚 + 重启」的完整闭环未真跑（本机无在运行的服务实例，
  smoke 使用独立端口也不依赖 vendor-current 的实际内容）。
- 独立版本线包的“最大版本”解析是基于「当前 registry 状态」的启发式；若
  基础包在未来发布了比 dsh 依赖更新的版本，应改为从 dsh 的依赖声明解析精确版本。

---

## update-check.json 字段说明（补齐 node / kernel，2026-12-09）

> 本节由「启动检查补齐 node/kernel 字段」这条线追加，只描述 `server/start.js` 的
> `checkUpdates()` 写出的状态文件；上面 vendor 更新流程的章节不受影响。

启动检查现在统一从**同一个文件**输出三个更新组件的状态：dsh 本体（vendor）、
node 运行时、Chromium 内核。任何一个组件读不到都降级成 `null` / `false`，
**绝不抛错、绝不阻塞启动**；registry 失败时也会写一份降级文件（读文件的人不必
再区分「文件不存在」和「最新版是空」）。

### 真实样例（本机 2026-12-09 实测，非构造）

```json
{
  "current": "0.2.3-alpha.3",
  "latest": "0.2.2-rc.5",
  "alpha": "0.2.3-alpha.4",
  "maxVersion": "0.2.3-alpha.4",
  "needsUpdate": true,
  "node": {
    "current": "v24.11.1",
    "required": "^24.22.3 || >=26.13.1",
    "needsUpdate": true
  },
  "kernel": {
    "installed": "125.0.6422.165",
    "latest": "153.0.8010.37",
    "needsUpdate": true
  },
  "error": null,
  "checkedAt": "2026-12-09T08:44:46.251Z"
}
```

复现命令（只跑一次检查就退出，不启动反代/PTY）：

```bash
DSH_ROOT=/home/sfghhb/work/dsh-ago DSH_STATE=/tmp/updcheck-real \
  node server/start.js --update-check-only && cat /tmp/updcheck-real/update-check.json
```

### 字段口径

| 字段 | 来源 | 降级值 |
|---|---|---|
| `current` | `<vendor>/package.json`.version（vendor-current 优先，回退 `vendor/`） | `null` |
| `latest` / `alpha` | registry `dist-tags.latest` / `dist-tags.alpha` | `null`（原本是 `""`） |
| `maxVersion` | registry `versions` 里的最大语义化版本（**真正的“最新发布”**，见上文口径说明） | `null` |
| `needsUpdate` | `compareVersion(current, maxVersion) < 0` | `false` |
| `node.current` | 当前进程的 `process.version`（就是跑 start.js 的那个 node） | 恒有值 |
| `node.required` | `<vendor>/package.json`.engines.node，如 `^24.22.3 \|\| >=26.13.1` | `null`（vendor 无 package.json） |
| `node.needsUpdate` | `!satisfiesRange(node.current, node.required)`；范围解析支持 `a \|\| b`、空格「与」、「`^ ~ >= > <= < =`」、`x/*` 通配 | `false` |
| `kernel.installed` | `tsu -c "dumpsys webviewupdate"`：manifest 里的包名（`org.cromite.cromite`）**已装则优先取它**，否则取 Current WebView 包 | `null`（无 root / 命令失败 / 超时 5s） |
| `kernel.latest` | `kernel/manifest.json`.version（查找顺序：`DSH_KERNEL_MANIFEST` → `$DSH_ROOT/kernel/manifest.json` → 仓库内 `kernel/manifest.json`） | `null` |
| `kernel.needsUpdate` | `compareVersion(installed, latest) < 0` | `false` |
| `error` | `null` = registry 正常；否则是中文原因（如 `registry 超时（5s）`、`registry 不可用：HTTP 404`） | 字符串 |
| `checkedAt` | 写入时刻 ISO8601 | 恒有值 |

### registry 失败时的降级样例（5s 超时实测）

```json
{
  "current": "0.2.3-alpha.3",
  "latest": null,
  "alpha": null,
  "maxVersion": null,
  "needsUpdate": false,
  "node": { "current": "v24.11.1", "required": "^24.22.3 || >=26.13.1", "needsUpdate": true },
  "kernel": { "installed": "125.0.6422.165", "latest": "153.0.8010.37", "needsUpdate": true },
  "error": "registry 超时（5s）",
  "checkedAt": "2026-12-09T08:46:24.330Z"
}
```

控制台日志（正常两行 / 降级两行）：

```text
[update-check] 当前 0.2.3-alpha.3 / 最新 0.2.3-alpha.4（可更新到 0.2.3-alpha.4）
[update-check] node v24.11.1（要求 ^24.22.3 || >=26.13.1，需升级） / kernel 125.0.6422.165 → 153.0.8010.37（可更新）
[update-check] registry 超时（5s）；已写入降级状态      # registry 挂掉时第一行换成这行
```

### 自检

```bash
# 单测/自检：假 registry + 假 vendor + 假 tsu + 假 manifest 驱动真实 checkUpdates()
node server/test/update-check.test.mjs        # 47/47 通过，退出码 0（约 6s，含一次 5s 超时场景）

# 回归：现有 server 链路冒烟
node server/test/smoke.mjs                    # 8/8 通过
```

`server/test/update-check.test.mjs` 只用 node 内置模块，覆盖：正常三字段齐全、
registry 超时降级、vendor 缺失（`node.required=null`），另加 manifest 包名优先、
engines 不满足、tsu 失败、`DSH_UPDATE_CHECK=off` 四个附加场景。

### 测试用的环境变量（仅为自检/离线镜像留口子，默认行为不变）

| 变量 | 作用 |
|---|---|
| `DSH_UPDATE_CHECK_ONLY=1`（或 `--update-check-only`） | 只跑一次更新检查、写完 `update-check.json` 就退出，不启动 dsh 子进程/反代/PTY、不占端口 |
| `DSH_REGISTRY` | 覆盖 registry 地址（默认官方 `https://registry.npmjs.org/@deepseek-ai%2Fdsh`） |
| `DSH_KERNEL_MANIFEST` | 覆盖 `kernel/manifest.json` 路径 |
| `DSH_STATE` | 状态文件目录（默认 `$DSH_ROOT`，本机即 `/data/local/tmp/dsh-ago`） |

---

## --with-deps：自包含第三方依赖（2026-12-09）

`--with-deps`（默认开启）解决「vendor 只有 `@deepseek-ai/*`、缺第三方依赖 → dsh 跑不起来」的问题。实测：只用旧布局 `deepseek-ai/` 跑真实 dsh 报
`Cannot find package 'fuzzysort' imported from .../dsh-util-text-search/lib/index.js`；加 `--with-deps` 后反代返回 **200 / 48,456 字节 / `<title>DeepSeek Harness</title>` / 注入生效**。

> 历史口径：该次实测发生在自研注入终端仍存在时（页面里曾有 `__TERM_TOKEN__` / `panel.js`）。
> 2026-12-09 起注入已删除，同等检查现在看的是「200 + `__DSH_BOOT__` + 无注入标记」。

### 目录布局（`--with-deps` 后）

```
vendor-<版本>/
├── deepseek-ai/            # 逐包 npm pack + sha512 审计的短名树（370 个 @deepseek-ai/*）
├── node_modules/           # npm install 得到的自包含树（可运行）
│   ├── @deepseek-ai/       #   381 个 @deepseek-ai/*（npm 完整闭包，自动带上新增包）
│   └── <第三方>/           #   fuzzysort、zod、node-pty、sharp、koffi 等第三方依赖
├── package.json            # 最小 manifest（只声明 "@deepseek-ai/dsh": "<版本>"）
├── package-lock.json       # npm install 的 integrity 来源（每包 resolved URL + sha512）
└── tree.json               # npm ls --json --all 的完整依赖树（审计用，约 450 KB）
```

要点：

- `deepseek-ai/` 保留，作为**逐包 sha512 审计**路径（`--no-deps` 也只用该布局）；
  `node_modules/` 由 `npm install` 补齐第三方依赖，两者**并存**。
- `npm install` 解析出的是**完整闭包**：`@deepseek-ai` 有 **381 个**（比逐包流程的
  370 个多，顺带修掉了「脚本不引入新版本新增包」的老限制），直连第三方依赖 58 个，
  npm 本次共 `added 654 packages`。
- 装完校验 `fuzzysort`、`zod` 必须在 `node_modules/`，缺失立即报错退出。
- `npm install` 用 `/opt/node-current`（node 成对更新管线维护的软链，满足 `dsh` 的
  `engines`：`^24.22.3 || >=26.13.1`），并设 `npm_config_nodedir` 让 `node-pty` 等
  原生模块按正确 ABI 编译；可用 `DSH_NODE` 覆盖运行时 node。

### 运行指向

`--with-deps` 后真实 dsh 入口在：

```
vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js
```

**注意**：`server/start.js` 的 `DSH_VENDOR` 默认值仍优先解析
`vendor-current/deepseek-ai/dsh`（旧布局）。因此用 `--with-deps` 时必须**显式**把
`DSH_VENDOR` 指到 `vendor-current/node_modules/@deepseek-ai/dsh`（APK 的
`RootNodeLauncher` / 启动脚本要带上该环境变量），否则会退回缺第三方依赖的短名树。

### 体积（本机实测）

| 部分 | 体积 |
|---|---|
| `deepseek-ai/`（逐包审计树） | 264 MB |
| `node_modules/`（npm install 树） | 815 MB（其中 `@deepseek-ai/` 508 MB） |
| **`vendor-<版本>/` 合计** | **1.1 GB** |

> 早前估算「约 +300MB」偏低；实际 `--with-deps` 让单个 vendor 目录约 **1.1 GB**，
> APK 体积预算要按这个量级规划。

### APK 打包时如何带上

`build-apk.sh` 把 `assets/runtime/` 整体打进 APK，运行时 `RootNodeLauncher` 释放到
`/data/local/tmp/dsh-ago`。带自包含 vendor 的步骤：

1. 在**打包机**上跑一次 `bash scripts/update-vendor.sh --to <版本> --with-deps`，
   产出 `vendor-<版本>/`（含 `node_modules/`）。
2. 把整个 `vendor-<版本>/` 放进 `assets/runtime/`（连同 `server/`、node 二进制）。
3. 设备首次启动释放后，把 `vendor-current` 软链指向 `vendor-<版本>`，并以
   `DSH_VENDOR=<释放目录>/vendor-current/node_modules/@deepseek-ai/dsh` 启动
   `server/start.js`。

> `node_modules` 里的原生模块（`node-pty`、`sharp`、`koffi` 等）按打包机架构编译；
> 目标设备架构不同（如 aarch64）时需在同架构环境重跑 `npm install`，或让设备端
> 更新脚本用 `--with-deps` 现场补齐。
