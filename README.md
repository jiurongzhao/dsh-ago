# dsh-ago

> 状态：**非官方衍生工程仓库**（2026-12-09 创建）。
> 目标：把 DeepSeek Harness（DSH）搬到 Android 上运行 —— 内置 DSH Web 界面，
> 终端直接用 **DSH 官方内置的 sidebar 终端**（我们不再自己注入任何前端代码）。

## 这是什么

一个**工程仓库**（不是占位、不是纯归档）：包含 Android 壳工程、Node 服务端、
DSH 全部已发布包，以及构建脚本与文档。

它跑起来的样子：App 内嵌一个 Chromium（或降级为系统 WebView）加载本机
`http://127.0.0.1:8080` 上的 DSH Web 界面；终端由 DSH 自带的
`dsh-terminal` / `dsh-client-ui-sidebar-terminal` 等官方插件提供（右侧边栏 shell 标签），
进程以 **root** 身份运行（由 Magisk `su` 可选拉起；无 root 时以 App uid 运行自带 bionic node）。
即 **Android 自包含（系统 sh + 可选 Magisk su）**，不再依赖 Cortex/容器终端。

**这不是官方仓库**，与 DeepSeek 官方无关。

## 目录结构

```text
settings.gradle.kts      Gradle 工程根（include(":app")；gradlew 需自行生成）
gradle.properties        Gradle 配置
app/                     Android 工程（Kotlin，包名 com.dshago，minSdk 29）
  src/main/assets/        运行时资产：单文件 runtime.tar.gz（node + server + vendor + 兜底脚本）
  src/main/assets/chromium/browser.apk   内嵌 Chromium（外部产物，需自备）
server/                  Node 服务端
  start.js                 反向代理（127.0.0.1:8080 → 7070）+ dsh 子进程管理
  test/smoke.mjs           链路自检（含「页面无注入」「8081 无监听」断言）
scripts/                 脚本
  init-root.sh             设备侧 root 初始化（可放 Magisk/KernelSU service.d）
  build-apk.sh             构建机侧预检 + gradlew 封装
docs/                    文档
  BUILD.md                 从零到 APK 的完整步骤与验证清单
  KNOWN-LIMITS.md          诚实列出的代价与限制（**上手前必读**）
  VERIFY.md                `server/` 链路的离线冒烟记录（8/8，假上游）
vendor/deepseek-ai/      370 个 DSH 已发布包（MIT，约 103 MB）
LICENSE                  MIT（第三方代码的许可证全文）
NOTICE                   来源、版本、复制日期与非官方声明
```

运行时约定（代码里的实际值）：

| 项 | 值 |
| --- | --- |
| 包名 | `com.dshago` |
| 工作目录 | `/data/local/tmp/dsh-ago` |
| DSH Web 服务（内部） | `127.0.0.1:7070` |
| 反向代理（App 加载它） | `http://127.0.0.1:8080` |
| 终端 | DSH 官方内置插件（走 DSH 自身端口，经 8080 反代透传；**无独立 PTY 端口**） |
| 服务端入口（仓库内） | `server/start.js` |
| 服务端入口（设备上） | `/data/local/tmp/dsh-ago/start.js`（由 `server/start.js` 平铺而来） |
| DSH 本体入口 | `vendor/deepseek-ai/dsh/lib/bin.js` |
| Gradle 工程根 | 仓库根（`settings.gradle.kts` 里 `include(":app")`） |

## 快速开始

```bash
scripts/build-apk.sh --check-only && scripts/build-apk.sh   # 预检 + 打包（先补两个外部产物与依赖）
```

```bash
adb install -r app/build/outputs/apk/release/app-release.apk   # 装机后按 docs/BUILD.md 验证清单逐项确认
```

前提（**缺一不可，详见 [docs/BUILD.md](docs/BUILD.md)**）：

1. 构建机是 **x86_64 Linux + Android SDK + JDK 17**；
2. 自备两个外部产物：`assets/chromium/browser.apk`（Chromium APK）与
   `assets/runtime/node`（aarch64 Linux glibc 的 node，版本须 `^24.22.3` 或 `>=26.13.1`）；
3. 安装 **58 个外部依赖** 与 `server/` 依赖（`vendor/` 不含它们，`node_modules/` 也不进版本库）；
4. 目标设备**已 root**（Magisk/KernelSU），Android 10+。

## vendor 里装了什么

`vendor/deepseek-ai/` 是 DSH 全部 **370 个已发布 npm 包**（`@deepseek-ai/*`，
主版本 `0.2.3-alpha.3`，`cordis` 系为 `4.2.0-alpha.2` / `1.3.0-alpha.2` 等）：

```text
vendor/deepseek-ai/
  dsh/                    dsh 主包（CLI 入口 lib/bin.js）
  dsh-base/               bundle 基础层（含 cordis.patch.yml）
  dsh-web-app/            Web 界面应用（内置 profile 模板 web）
  dsh-agent-loop/         Agent 循环
  cordis/                 Cordis 依赖注入/插件内核
  dsh-client-ui-*/        Web 客户端插件
  ...                     共 370 个
```

几个必须知道的性质（会直接影响构建，详见 [docs/BUILD.md](docs/BUILD.md) 步骤③④）：

1. **只有发布产物，没有源码**：`lib/` 里是转译/打包后的 JavaScript，不含 TypeScript 源、
   构建脚本与测试。可以运行与阅读，但修改困难。
2. **版本是 alpha**：主版本 `0.2.3-alpha.3`，API 不稳定。
3. **不含第三方依赖**：`react`、`zod`、`yaml`、`koffi` 等 58 个外部包**没有**被复制
   （它们是 DSH 的依赖，不是 DSH 本身），必须另外安装。
4. **包间依赖写的是 pnpm 工作区协议**（`"workspace:*"`）。直接用 Node 运行需要在
   `node_modules` 里建立 `@deepseek-ai/*` 的解析入口（设备上由
   `scripts/init-root.sh` 用软链接完成）。
5. **缺 6 个包**（发布时按平台裁剪）：其中 5 个是可选的平台包，但
   `@deepseek-ai/libreoffice-kit` 是 `dsh-office-kit` 的必需依赖，已记入
   [docs/KNOWN-LIMITS.md](docs/KNOWN-LIMITS.md)。

## 重要限制（摘要）

完整清单在 **[docs/KNOWN-LIMITS.md](docs/KNOWN-LIMITS.md)**，**上手前请务必读完**。摘要：

- APK **约 300-400 MB**，不适合也无法上架应用商店；
- 终端是 **root** 权限、Chromium 以 **关闭沙箱** 的方式运行、SELinux 被降级为
  permissive、工作目录 `chmod 777`；
- 两个端口（7070 / 8080）都只绑 `127.0.0.1`，但**同机其它 App 也能连**；DSH Web 界面
  本身要凭 token 访问，而该 token 在同一台设备上并非密不透风 ——
  **它是唯一防线，而它在同机 App 面前并不牢固**；
- 云手机厂商的后台清理无法用白名单彻底对抗，实例重置会清掉工作目录；
- 内嵌的 Chromium APK **许可需自行核对**，本仓库不作任何声明；
- 依赖预装与 `pm install` 静默安装都**依赖 root**，多用户/工作资料场景不成立。
- 仓库内部还有三处**已核对到的不一致**（`DSH_VENDOR` 少一层、设备上入口路径、
  内嵌 Chromium 的写死包名），会让「装上了但跑不起来」；当前可行的绕过方式与修法都写在
  [docs/KNOWN-LIMITS.md](docs/KNOWN-LIMITS.md) 第 5 节。

## 许可证与来源

- `vendor/deepseek-ai/` 下的第三方代码遵循 **MIT**，许可证全文见 [`LICENSE`](LICENSE)，
  来源、版本、复制日期与非官方声明见 [`NOTICE`](NOTICE)。
- 本仓库的 Android 工程、服务端、脚本与文档同样是**非官方**内容；
  与 DeepSeek 官方无关，不代表官方立场。
- 本仓库不对可用性、安全性、合规性作任何担保。

---

创建于 2026-12-09。
