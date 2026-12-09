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

# 2) 更新到指定版本（下载 + sha512 校验 + 解压 + 切换 + 自检）
bash scripts/update-vendor.sh --to 0.2.3-alpha.4

# 3) 只下载+校验+解压，不切换
bash scripts/update-vendor.sh --to 0.2.3-alpha.4 --dry-run

# 4) 小规模验证流程（只处理前 5 个包，不切换）
bash scripts/update-vendor.sh --to 0.2.3-alpha.4 --dry-run --limit 5
```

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
3. 切换：`ln -sfn vendor-<版本> vendor-current`（保留旧目录）。
4. 自检：`node server/test/smoke.mjs`（独立端口 18080/18081/17070，8 项）。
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
