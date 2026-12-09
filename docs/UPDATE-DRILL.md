# 更新演练实测（UPDATE-DRILL）

> 日期：2026-12-09　执行者：root（lead）+ vendor-deps
> 目的：验证 `scripts/update-vendor.sh` 的完整链路，重点是 `--with-deps`（自包含第三方依赖）
>
> **历史存档（2026-12-09 收尾标注）**：本文记录的是**当时**的实测输出，文中出现的
> `__TERM_TOKEN__` / `panel.js` / `xterm.js` 注入断言与 `--term-port 18601` 命令行都属旧状态。
> 自研注入终端与 8081 PTY 已删除，`server/start.js` 现在静默忽略 `--term-port`，
> `scripts/update-vendor.sh` 传给 smoke 的 `SMOKE_TERM_PORT` 只用于断言「该端口无人监听」。
> 当前产物的真实数字见 [FIRST-RUN](FIRST-RUN.md) §九。

## 结论先行

`--with-deps`（默认开启）**成功**。自包含 vendor 实测：

- `node vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js --version` → **`0.2.3-alpha.4`**
- 反代 e2e：**200 / 48,456 字节 / `<title>DeepSeek Harness</title>`**，且注入
  `__DSH_BOOT__`、`__TERM_TOKEN__`、`panel.js`、`xterm.js` 全部生效
  *（历史口径：该次实测早于 2026-12-09 的终端改造。自研注入终端已删除，此后同等检查只
  断言「200 + `__DSH_BOOT__` + 无注入标记」，见 [VERIFY](VERIFY.md)。）*
- vendor 目录体积：**1.1 GB**（`deepseek-ai/` 264 MB + `node_modules/` 815 MB）
- 修掉了上一轮 drill 暴露的 `Cannot find package 'fuzzysort'` 限制

---

## 第一轮：逐包 sha512 审计（此前已完成，370/370）

命令：

```bash
bash scripts/update-vendor.sh --to 0.2.3-alpha.4        # 当时还没有 --with-deps
```

| 阶段 | 结果 |
|---|---|
| 逐包解析版本 | ✅ 361 个 `dsh-*` 走 `0.2.3-alpha.4`；9 个基础包走独立版本线 |
| 下载 | ✅ 370/370（约 20 分钟） |
| sha512 校验 | ✅ 370/370 通过（对照 registry `dist.integrity`） |
| 解压组装 | ✅ `vendor-0.2.3-alpha.4/deepseek-ai/<短名>`，264 MB |
| 原子切换 + 自检 | ✅ smoke 8/8 |

**暴露的限制**：只有 `@deepseek-ai/*`（无第三方依赖）时跑真实 dsh 报
`ERR_MODULE_NOT_FOUND: Cannot find package 'fuzzysort'`（来自
`dsh-util-text-search/lib/index.js`）。这是本轮 `--with-deps` 要解决的问题。

---

## 第二轮：`--with-deps`（本轮新增，实测通过）

复用第一轮已下载、已 sha512 校验的 `vendor-0.2.3-alpha.4/deepseek-ai`（370 个包），
只重跑「装依赖 + 校验 + 切换 + 自检」，命令：

```bash
bash scripts/update-vendor.sh --to 0.2.3-alpha.4 --with-deps --reuse
```

> `--reuse` 跳过逐包下载（第一轮已证明 370/370 + sha512）；`--with-deps` 是默认值，
> 生产上直接 `bash scripts/update-vendor.sh --to <版本>` 就会带上。完整重跑（不 `--reuse`）
> 只会多花约 20 分钟做逐包下载，后续逻辑一致。

### 实测结果

| 阶段 | 结果 |
|---|---|
| 最小 `package.json` | ✅ `{ "name": "dsh-vendor-0.2.3-alpha.4", "private": true, "dependencies": { "@deepseek-ai/dsh": "0.2.3-alpha.4" } }` |
| `npm install` | ✅ `added 654 packages in 2m`（node26 运行时 + `npm_config_nodedir` 编原生模块） |
| 完整性检查 | ✅ `fuzzysort` 4.0.2、`zod` 4.6.6 均在 `node_modules/` |
| 依赖树审计 | ✅ `tree.json`（457 KB，`npm ls --json --all`）+ `package-lock.json`（integrity 来源） |
| npm 装的 dsh 版本 | ✅ `0.2.3-alpha.4` |
| 原子切换 | ✅ `vendor-current → vendor-0.2.3-alpha.4` |
| 自检 | ✅ smoke **8/8** |

### 关键观察

- npm 解析出的是**完整闭包**：`node_modules/@deepseek-ai/` 有 **381 个**包，比逐包流程的
  370 个多——顺带把「脚本不引入新版本新增包」的老限制一起修掉了。
- 原生模块（`node-pty`、`koffi`、`sharp` 等）编译正确：`node-pty` 能在 node26 下
  `require` 并 spawn。

---

## 第三轮：真实运行验证（`--version` + e2e）

### 版本

```bash
/opt/node26/bin/node vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js --version
# → 0.2.3-alpha.4

python3 -c "import json;print(json.load(open('vendor-0.2.3-alpha.4/node_modules/@deepseek-ai/dsh/package.json'))['version'])"
# → 0.2.3-alpha.4
```

> 注意：直接在旧的 `vendor-<版本>/deepseek-ai/dsh/lib/bin.js`（短名树）上跑 `--version`
> 会经模块解析回到仓库根 `node_modules`（软链到 `vendor-current` 的短名树），可能读到
> 旧版本。所以 `--version` 必须从 `node_modules/@deepseek-ai/dsh`（自包含树）里跑。

### e2e（反代注入 + 真实 dsh web）

起 `server/start.js`（node26），`DSH_VENDOR` 指向自包含树，`curl -L` 反代：

```bash
export DSH_ROOT=/home/sfghhb/work/dsh-ago
export DSH_VENDOR=/home/sfghhb/work/dsh-ago/vendor-current/node_modules/@deepseek-ai/dsh
/opt/node26/bin/node server/start.js --port 17600 --proxy-port 18600 --term-port 18601
curl -s -L -c /tmp/cj -b /tmp/cj http://127.0.0.1:18600/
```

| 检查项 | 结果 |
|---|---|
| HTTP 状态 | ✅ 200 |
| 字节数 | 48,456 |
| `<title>` | ✅ `<title>DeepSeek Harness</title>` |
| `__DSH_BOOT__`（dsh 注入） | ✅ 存在 |
| `__TERM_TOKEN__`（反代注入） | ✅ 存在 |
| `panel.js` / `xterm.js`（反代注入） | ✅ 存在 |

> `curl` 需要 `-L` + cookie jar：dsh 首次返回 303 + `Set-Cookie`，带 cookie 重试才拿到 200。
> 另外本机 `curl -o <绝对路径>` 会被容器钩子吞掉（返回 200 但文件不存在），
> 抓 body 要用 `> 文件` 重定向。

---

## 体积（本机实测）

| 部分 | 体积 |
|---|---|
| `deepseek-ai/`（逐包审计树） | 264 MB |
| `node_modules/`（npm install 树） | 815 MB（其中 `@deepseek-ai/` 508 MB） |
| **`vendor-0.2.3-alpha.4/` 合计** | **1.1 GB** |

早前「约 +300MB」的估算偏低，实际自包含 vendor 约 **1.1 GB**，APK 体积预算按此规划。

---

## 过程中发现并修掉的两个脚本 bug

1. **env 数组展开不被当作赋值**：`"${install_env[@]}" npm install` 里 `VAR=val` 元素
   被 bash 当命令执行（`No such file or directory`）。改为「字面 `npm_config_nodedir=...` 前缀」。
2. **npm 落到旧 node**：`/opt/node-current/bin/npm` 的 `#!/usr/bin/env node` 会解析到 PATH
   上的 node24（`EBADENGINE`）。改为用运行时 node 显式执行：
   `"$node_bin" "$npm_bin" install ...`。

---

## 未验证项

- **完整重跑**（不 `--reuse`）的「逐包下载 → 装依赖 → 切换」同一条命令未重跑：
  逐包下载段与第一轮完全一致（已 370/370 证明），本轮用 `--reuse` 跳过以省时；
  生产命令 `bash scripts/update-vendor.sh --to <版本>` 会走完整流程。
- **失败回滚闭环**未真跑（本机无在运行的服务实例；smoke 失败回滚逻辑未改动，沿用原有实现）。
- **aarch64 设备上现场装依赖**未验证：`node_modules` 原生模块按本机架构编译，
  目标设备架构不同时需同架构重跑 `npm install`。
