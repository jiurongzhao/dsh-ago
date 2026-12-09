# node 与 vendor 成对更新（dsh-ago）

本文记录 **node 升级**这一侧的管线：脚本 `scripts/update-node.sh` 的能力、实测 ABI 矩阵、
真跑输出、回滚方法与磁盘预算。vendor 侧的脚本（`scripts/update-vendor.sh`）与启动检查
（`server/start.js` 的 `update-check.json`）由另一条任务线维护，本文只写"两者如何配对使用"。

---

## 1. 为什么必须成对更新

* dsh 的 `package.json` 带 `engines.node` 约束。本仓库 `vendor/deepseek-ai/dsh`（0.2.3-alpha.3）
  要求 **`^24.22.3 || >=26.13.1`**；本机原先的 `/opt/node24` 是 **v24.11.1**，**不满足**。
* `server/` 依赖 `node-pty`（原生模块 `.node`）。换 node 时若二进制与目标 node 的
  `NODE_MODULE_VERSION`（ABI）不匹配，`require('node-pty')` 会直接失败，PTY 终端整条链路挂掉。
* 所以「升 vendor」与「升 node」必须一起做，并且**切换 node 之前**先确认原生模块可用，
  否则宁可拒绝切换。

## 2. 脚本能力：`scripts/update-node.sh`

全部子命令（中文日志走 stderr，stdout 只留可捕获的结果；**失败一律非零退出**）：

| 子命令 | 作用 |
| --- | --- |
| `--check` | 输出三元组：当前 node 版本（含路径/ABI/软链） / dsh engines 要求（含 dsh 版本与来源） / 官方最新稳定版（含最新 LTS） |
| `--status` | 已装 node 列表 + ABI、软链、回滚点、`pty.node` 指纹、**跨版本 pty 自检**、预置模块、架构 |
| `--auto [--apply]` | 读 dsh engines，自动挑「满足 engines 且 >= 当前」的最新稳定版；`--apply` 才真的下载+切换 |
| `--node <ver>` | 下载 `linux-<arch>.tar.xz` → 用 `SHASUMS256.txt` 校验 sha256 → 解压到 `/opt/node<major>`；**已存在则跳过、绝不覆盖** |
| `--fetch <ver> [--extract-to <dir>]` | 只下载+校验（可顺带解压验证），用于验证分发链路或预热缓存 |
| `--switch <ver>` | 把 `/opt/node-current` 软链切到 `/opt/node<major>`；切换前查目标 ABI，**优先用 `server/prebuilt/pty-<abi>.node`**，没有则现场重编；两条路都失败 → 拒绝切换并回滚 `pty.node` |
| `--rollback` | 切回上一次切换前的版本（读 `/opt/node-current.prev`） |
| `--rebuild [<ver>]` | 在 `server/` 下用 `npm_config_nodedir=/opt/node<ver>` 重编 node-pty；成功后自动预置 `server/prebuilt/pty-<abi>.node` |
| `--help` | 用法 |

环境变量覆盖：`NODE_MIRROR`（镜像基址）、`NODE_PREFIX`（安装根，默认 `/opt`）、
`NODE_CACHE`（缓存目录，默认 `/opt/.node-cache`）、`DSH_PKG_JSON`（dsh 包路径）、`NODE_ARCH`。

推荐的成对更新流程：

```bash
scripts/update-vendor.sh --check            # 1) vendor 侧：看 dsh 最新版（task-7 负责）
scripts/update-node.sh --check             # 2) node 侧：当前 / engines / 官方最新
scripts/update-node.sh --auto --apply      # 3) 需要时下载 + 切换 + 预置原生模块
node server/test/smoke.mjs                 # 4) 8 项冒烟（失败就回滚，见第 5 节）
```

隔离端口跑冒烟（避免撞其它进程）：

```bash
cd server
SMOKE_PROXY_PORT=18080 SMOKE_TERM_PORT=18081 SMOKE_DSH_PORT=17070 node test/smoke.mjs
```

## 3. 实测 ABI 矩阵

| 安装路径 | node 版本 | `process.versions.modules` | 角色 |
| --- | --- | --- | --- |
| `/opt/node24` | v24.11.1 | **137** | 回退用（不满足当前 engines 的 `^24.22.3`） |
| `/opt/node24.23.0` | v24.23.0 | **137** | 满足 engines 的 24 线版本；同 major 同 ABI |
| `/opt/node26` | v26.14.0 | **147** | 目标版本（LTS，满足 `>=26.13.1`） |

实测命令：

```bash
$ /opt/node24/bin/node -p process.versions.modules
137
$ /opt/node26/bin/node -p process.versions.modules
147
```

### 3.1 关键发现：node-pty 1.1.0 是 N-API 模块，本机 ABI 风险实际为 0

任务原本假设「node24 编的 `pty.node` 在 node26 下必然 ABI 不匹配」。真跑结论相反：

* `node-pty@1.1.0` 的 `binding.gyp` 依赖 `node-addon-api`，产物是 **N-API** 模块
  （二进制里是 `Napi::Env` / `N4Napi` 符号，**没有** `NODE_MODULE_VERSION` 字样）。
* 分别用 node24 与 node26 的头文件编译，产物**字节完全相同**：

  ```
  81112 字节  sha256=760ef7021017bd046c8d16db6a9b98e3c642ef2c59bffae5744470201d06fc7a
  （pty-137.node == pty-147.node == build/Release/pty.node，cmp 结果 identical）
  ```
* 同一份 `pty.node` 在 ABI 137 与 147 下都能 `require` 成功（见 `--status` 的跨版本自检）。

因此本机「node24 → node26」不会有 ABI 事故。**脚本仍坚持按 ABI 管理**（`pty-<abi>.node`
预置 + 切换前自检 + 拒绝切换回滚），因为将来若换成 NAN 类模块，ABI 会真的不匹配，
这套机制能挡住静默失败；代价只是每次切换多一次 `cp`。

`node-pty` 的加载顺序（`lib/utils.js`）是 `build/Release` → `build/Debug` →
`prebuilds/<platform>-<arch>`，**没有**按 ABI 命名的目录，所以预置物不能直接丢进
`prebuilds/`，必须由脚本复制到 `build/Release/pty.node`。

## 4. 真跑输出（逐字粘贴，未修饰）

### 4.1 `--check`（软链尚未建立时）

```
$ bash scripts/update-node.sh --check
==================== node / dsh engines / 官方最新 ====================
当前 node      : v24.11.1   (ABI 137)
                 路径 /usr/local/bin/node
                 软链 /opt/node-current 不存在（App/脚本应统一改用它）
dsh engines    : ^24.22.3 || >=26.13.1
                 dsh 版本 0.2.3-alpha.3
                 来源 /home/sfghhb/work/dsh-ago/vendor/deepseek-ai/dsh/package.json
官方最新        : v26.14.0   (最新 LTS v26.14.0)   镜像 https://mirrors.tuna.tsinghua.edu.cn/nodejs-release
结论           : 当前 node v24.11.1 **不满足** engines → 必须成对更新 node
                 官方最新 v26.14.0 满足 engines
=====================================================================
```

> 注意：镜像的 `index.json` 也列预发布版（例如 `v27.0.0-alpha.0.2.0`）。
> 脚本会**过滤掉带 `-` 的版本**，只认稳定版，否则 `--auto` 会挑到 alpha。

### 4.2 `--status`（切换完成后）

```
$ bash scripts/update-node.sh --status
安装根目录   : /opt
软链         : /opt/node-current → /opt/node26
回滚点       : v26.14.0
缓存目录     : /opt/.node-cache
已安装 node：
  /opt/node24            v24.11.1     ABI=137
  /opt/node24.23.0       v24.23.0     ABI=137
  /opt/node26            v26.14.0     ABI=147
pty.node     : 81112 字节 sha256=760ef7021017bd046c8d16db6a9b98e3c642ef2c59bffae5744470201d06fc7a
             : N-API 模块（跨 NODE_MODULE_VERSION 兼容）
  pty 自检 v24.23.0   ABI=137  OK
  pty 自检 v24.11.1   ABI=137  OK
  pty 自检 v26.14.0   ABI=147  OK
预置原生模块 :
  pty-137.node  81112 字节 sha256=760ef7021017bd046c8d16db6a9b98e3c642ef2c59bffae5744470201d06fc7a
  pty-147.node  81112 字节 sha256=760ef7021017bd046c8d16db6a9b98e3c642ef2c59bffae5744470201d06fc7a
架构         : arm64（tar.xz 后缀 linux-arm64.tar.xz）
```

### 4.3 `--node`：已存在则跳过（不覆盖）

```
$ bash scripts/update-node.sh --node 26.14.0
[info ] 2026-12-09 08:09:43 已存在 /opt/node26（v26.14.0），跳过下载与解压（不覆盖）
[info ] 2026-12-09 08:09:43 完成：node 26.14.0
（退出码 0）
```

### 4.4 `--auto`（只决策，不落地）

```
$ bash scripts/update-node.sh --auto
[info ] dsh engines：^24.22.3 || >=26.13.1（dsh 0.2.3-alpha.3）；当前 node v24.11.1
[info ] 自动选择：v26.14.0（官方最新 v26.14.0）
[info ] 需要成对更新：node v24.11.1 → v26.14.0
[warn ] （演练）加 --apply 才会真的下载并切换：--node v26.14.0 然后 --switch v26.14.0
（退出码 0）
```

### 4.5 `--switch 26`：走预置原生模块

```
$ bash scripts/update-node.sh --switch 26
[info ] 切换目标：/opt/node26（v26.14.0，ABI=147）
[info ] 已备份现有 pty.node → /opt/.node-cache/pty.node.1796803783.bak
[info ] 使用预置原生模块：/home/sfghhb/work/dsh-ago/server/prebuilt/pty-147.node
[info ] 已切换：/opt/node-current → /opt/node26（v26.14.0，ABI=147）
[info ] 重启服务后生效：/opt/node-current/bin/node /home/sfghhb/work/dsh-ago/server/start.js
$ ls -l /opt/node-current; /opt/node-current/bin/node -v; /opt/node-current/bin/node -p process.versions.modules
lrwxrwxrwx 1 root root 56  /opt/node-current -> /opt/node26
v26.14.0
147
```

### 4.6 无预置时的现场重编路径（把 `pty-147.node` 临时移走后切回 26）

```
[info ] 没有预置 /home/sfghhb/work/dsh-ago/server/prebuilt/pty-147.node，需要现场重编 node-pty（ABI=147）
[info ] 在 /home/sfghhb/work/dsh-ago/server 用 node v26（ABI=147）重编原生模块 node-pty
[info ] 命令：npm_config_nodedir=/opt/node26 /opt/node26/bin/npm install --foreground-scripts
npm warn install-scripts 1 package has install scripts not yet covered by allowScripts:
npm warn install-scripts   node-pty@1.1.0 (install: node-gyp rebuild)
[info ] 重编成功：81112 字节，require 自检通过
[info ] pty.node sha256=760ef7021017bd046c8d16db6a9b98e3c642ef2c59bffae5744470201d06fc7a
[info ] 已预置到 /home/sfghhb/work/dsh-ago/server/prebuilt/pty-147.node（供下次切换免编译）
[info ] 已切换：/opt/node-current → /opt/node26（v26.14.0，ABI=147）
（退出码 0）
```

> `npm_config_nodedir` 在 npm 11 会打 `Unknown env config "nodedir"` 警告，但 node-gyp
> 确实读到了它（gyp 参数里出现 `-Dnode_root_dir=/opt/node26`），编译产物如上，可忽略该警告。

### 4.7 拒绝切换的守门（目标不存在 → 非零退出）

```
$ bash scripts/update-node.sh --switch 99
[error] 目标不存在或不可执行：/opt/node99/bin/node（先跑 --node 99）
（退出码 1）
```

### 4.8 `--fetch`：真下载 32MB + sha256 校验 + 解压验证（不动 `/opt`）

```
$ bash scripts/update-node.sh --fetch 26.14.0 --extract-to /tmp/np-e2e/node26-extract
[info ] 下载 node v26.14.0（arm64）← https://mirrors.tuna.tsinghua.edu.cn/nodejs-release
[info ] 已下载 32M → /opt/.node-cache/node-v26.14.0-linux-arm64.tar.xz
[info ] sha256 校验通过：node-v26.14.0-linux-arm64.tar.xz（99064162db575e6a4cf77a6c34ea278b41d535808078766ec6ebd833915e872b）
[info ] 解压到 /tmp/np-e2e/node26-extract（仅验证，不动 /opt）
[info ] 解压后：v26.14.0 ABI=147
[info ] 下载并校验完成：26.14.0
（退出码 0）
```

### 4.9 冒烟：node26 11/11（隔离端口）与 node24 对照

```
$ cd server && SMOKE_PROXY_PORT=18080 SMOKE_TERM_PORT=18081 SMOKE_DSH_PORT=17070 /opt/node-current/bin/node test/smoke.mjs
PASS  反代端口就绪
PASS  页面返回 200 且为 HTML
PASS  页面含官方 __DSH_BOOT__
PASS  响应体未被改写（与上游逐字节一致）
PASS  页面不含自研注入标记
PASS  普通请求被代理
PASS  旧注入路径 /__dsh/* 已下线（404）
PASS  上游无 token 时 401
PASS  反代补齐 token 后放行并下发 dsh-auth cookie
PASS  已有 cookie 时不再补 token（仍 200）
PASS  旧 PTY 端口 18081 已无监听

11/11 通过
```

> 说明（2026-12-09）：终端已改用 DSH 官方内置插件，自研注入终端与 8081 PTY 一并删除，
> 冒烟断言因此从 8 项改为上面 11 项（[VERIFY](VERIFY.md) 有完整口径）。
> `SMOKE_TERM_PORT` 现在表示「**应无人监听**」的旧 PTY 端口，取值本身不再影响被测服务。

### 4.10 真实 dsh 可运行

```
$ /opt/node26/bin/node /home/sfghhb/work/dsh-real/node_modules/@deepseek-ai/dsh/lib/bin.js --version
0.2.2-rc.5
$ /opt/node-current/bin/node /home/sfghhb/work/dsh-real/node_modules/@deepseek-ai/dsh/lib/bin.js --version
0.2.2-rc.5
```

（说明：`dsh-real` 里那份 dsh 的 engines 是 `>=24.9.0`，与仓库 vendor 的 0.2.3-alpha.3
（`^24.22.3 || >=26.13.1`）不同；两台口径都以**仓库 vendor** 为准。）

## 5. 回滚方法

三层，任选：

1. **脚本回滚**（推荐，保留 ABI 检查与预置模块）：

   ```bash
   scripts/update-node.sh --rollback          # 回 /opt/node-current.prev 记的版本
   scripts/update-node.sh --switch 24         # 或直接指定已装过的版本
   ```

   `--switch` 会把切换前版本写进 `/opt/node-current.prev`，所以 `--rollback` 总能回到上一步。

2. **手工回滚软链**（脚本本身出问题时）：

   ```bash
   ln -sfn /opt/node24 /opt/node-current
   /opt/node-current/bin/node -v      # 应为 v24.11.1
   ```

3. **手工回滚原生模块**：`--switch` 每次都会先把现有 `pty.node` 备份到
   `/opt/.node-cache/pty.node.<时间戳>.bak`，需要时直接覆盖回去：

   ```bash
   cp /opt/.node-cache/pty.node.<时间戳>.bak server/node_modules/node-pty/build/Release/pty.node
   ```

回滚后请重启 server（`/opt/node-current/bin/node server/start.js`），并用
`node server/test/smoke.mjs` 复验 8/8。

## 6. 磁盘预算

| 项目 | 实测大小 | 说明 |
| --- | --- | --- |
| `/opt/node26` | 233 MB | v26.14.0（目标版本） |
| `/opt/node24` | 301 MB | v24.11.1（回退保底） |
| `/opt/node24.23.0` | 205 MB | v24.23.0（24 线满足 engines 的版本） |
| `node-v26.14.0-linux-arm64.tar.xz` | 32 MB | 下载缓存（`/opt/.node-cache/`） |
| `SHASUMS256*.txt` + `index.json` | < 1 MB | 校验与版本列表缓存 |
| `server/prebuilt/pty-*.node` | 81 KB × N | 每个 ABI 一份 |

规划建议：**预留 3 × 250 MB ≈ 750 MB 给 node 安装 + ~100 MB 缓存**。本机当前 52 GB 可用，
空间充裕；但注意别把每个历史版本都留在 `/opt`（`--node` 不覆盖已有版本，是**有意为之**的安全
设计，清理旧版本请人工 `mv` 走后再装）。

## 7. 本机（Cortex 容器）踩坑备忘

这些坑都在真跑时踩到并已规避，换机器/换容器时请留意：

1. **`curl -o <绝对路径>` 会被容器钩子吞掉**：curl 返回 200、`size_download` 也正常，但文件
   根本不存在。脚本因此一律用 shell 重定向 `curl ... > 文件` 落盘并校验非空。
2. **`bash -c` 里用 `&` 起的后台进程会随该次调用结束被杀**：起 server 请在同一次调用里完成
   「起 + 测 + 收」，或 `nohup` 并记录 pid。否则会留下**占着 8080/8081/7070 的孤儿进程**，
   让后续冒烟 `EADDRINUSE`（本次排查中真实发生过两次）。
3. **冒烟端口可配**：`server/test/smoke.mjs` 支持 `SMOKE_PROXY_PORT` / `SMOKE_TERM_PORT` /
   `SMOKE_DSH_PORT`，并行测试请务必用隔离端口。
   （2026-12-09 起 8081 PTY 已删除，`SMOKE_TERM_PORT` 用于断言「该端口无人监听」。）
4. `unshare -n` 在本机内核上不可用（`Function not implemented`），别指望独立 netns 隔离。
5. `npm_config_nodedir` 会触发 npm 的 `Unknown env config` 警告，但功能正常。
6. 本机 `node`（PATH 上的 `/usr/local/bin/node`）仍是 **v24.11.1**；这是系统/容器自带的路径。
   App 与脚本请统一改用 **`/opt/node-current/bin/node`**（由本脚本维护），不要依赖 PATH。

## 8. 未验证项（如实列出）

* `--auto --apply` 的**单次完整调用**（自动下载 + 切换）没有跑过：本次 `--auto` 只跑到决策，
  下载路径由 `--fetch 26.14.0` 单独验证（真实 32 MB + sha256 + 解压 ABI=147），
  切换路径由 `--switch 26` / `--switch 24` / `--rollback` 单独验证。三段都真跑过，但
  没有在同一次 `--auto --apply` 里串起来（因为 26.14.0 已安装，`--node` 会按设计跳过下载）。
* 「预置物与实际 ABI 不匹配」的失败分支没有真造出来（本机 node-pty 是 N-API，造不出 ABI
  不匹配）。拒绝切换的分支只验证了「目标不存在」这一种（`--switch 99` → 退出码 1）。
* `armv7l` / `x64` 架构的 tar.xz 命名与下载未实测（本机是 arm64）。
* 磁盘紧张、网络中断时 `--fetch` 的中断恢复（断点续传）未实现，失败需重下。
* `server/start.js` 的 `update-check.json` **没有**加 `node` 字段：那属于 task-7 的写范围
  （`server/start.js`），本任务按约定未触碰；node 侧信息目前由 `scripts/update-node.sh --check`
  提供。若要让 App 启动即可见 node 状态，请由 start.js 的 owner 追加。
