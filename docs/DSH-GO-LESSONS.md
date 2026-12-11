# 从 dsh-Go 借鉴什么（2026-12-11）

> 参考：https://github.com/ccch1mneyyy/dsh-Go（AGPL-3.0，`docs/architecture.md`）
> **法务注意：dsh-Go 是 AGPL-3.0，不能把它的代码复制进本仓库（MIT）。以下只借鉴设计与思路，实现需重写。**

## P0：最值得做

### 1. 引擎分层 + 事务升级 + 回滚
- dsh-Go：`runtime/` 分引擎层/用户层，Android `RuntimeInstaller.kt` + `EngineUpgrade.kt` 事务替换引擎层并保留用户 `/root`，`ENGINE_PATHS` 与构建脚本 `rtbuild.py` 单一事实源。
- 我们：`RuntimeUpdater` 现在是"下载→替换"。
- 借鉴：引入 `engine-vN/` 版本目录 + symlink 切换 + 失败回滚 + 保留 `files/runtime/.dsh`；升级前后校验 runtime.tar.zst 的 size/sha。

### 2. 控制面版本化 + capabilities 协商 + 统一错误
- dsh-Go：`/dsh-go/v1/*` 带 `capabilities/inventory`，统一 `{error:{code,message}}`，未知路由 404 `route-not-found` 作为旧桥降级判据。
- 我们：`/__dshago/*` 是零散路由（bridge/probe/bench…）。
- 借鉴：改为 `/__dshago/v1/*`，加 `capabilities`（支持哪些特性/版本），统一错误结构；旧路径保留别名。

### 3. 运行时模式自动探测与降级
- dsh-Go：Android 有 PRoot / direct / tawcroot 多档，按能力选择。
- 我们：proot 默认，rootfast 靠 `.rootfast` 标记。
- 借鉴：启动时探测（root 可用？rootfastd socket？proot 可用？）→ 按 `rootfast > direct > proot` 自动选，失败逐级降级并记录原因；用户设置可覆盖。

## P1：有明显收益

### 4. APK 自更新
- dsh-Go：`dsh/update` 原生自更新（下载 APK + 安装器，targetSdk=28 + legacy packaging）。
- 我们：手动 `pm install`。
- 借鉴：App 内检查 GitHub Release → 下载 APK → FileProvider 安装；保留手动下载兜底。

### 5. 引擎桥的插件协议化
- dsh-Go：`sdk/plugin-kit`（schema、校验器、视图解析 JS/Dart 孪生、测试宿主）+ `examples/plugins`。
- 我们：设置页插件/深控路由偏"手写接口"。
- 借鉴：为我们的控制面定义 JSON Schema + 双端校验 + 契约测试；先覆盖 bridge/probe/update 三组。

## P2：工程护栏

### 6. 文档导航协议
- dsh-Go：架构文档给 AI agent 的"§3 功能垂线矩阵"（功能→UI→state→bridge→验证命令）。
- 借鉴：`docs/FEATURES.md`：每功能一行"入口文件 / 关键类 / 验证命令"，方便 agent 改码。

### 7. CI 护栏
- dsh-Go：生成物禁手改 + l10n/schema 同步校验 + `ui/` 依赖方向棘轮。
- 借鉴：加轻量 CI（构建 + `node --check server/start.js` + payload 资产清单校验 + APK 冒烟）。

### 8. 流式渲染性能契约
- dsh-Go：`ChatScreen.build` 只 watch select 元组、`ChatRowsCache` 增量、抽屉滑动不重建。
- 借鉴：Web 端在反代层做事件批处理/压缩（已有 gzip），前端减少全量重渲染。

## P3：生态类（暂不做）

- 伙伴/桌宠/酒馆/鲸屿 3D、插件市场/工坊、Cloudflare Worker 分享与统计。
- 与"轻量、官方 DSH 原样"的定位不符，暂不跟进。

## 不建议抄的

- 整包 AGPL 代码（许可证传染）；
- Flutter 自绘聊天全量替代官方 Web（我们定位是"官方 UI + 可控注入面"）；
- 三端（iOS/鸿蒙）适配——投入产出比低。
