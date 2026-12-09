# 更新演练实测（UPDATE-DRILL）

> 日期：2026-12-09　执行者：root（lead）
> 目的：验证 `scripts/update-vendor.sh --to` 的完整链路（此前只验证过 `--check`）

## 结果：机制全部正确，但暴露一个真实限制

命令：

```bash
bash scripts/update-vendor.sh --to 0.2.3-alpha.4
```

### 成功的部分（370/370）

| 阶段 | 结果 |
|---|---|
| 逐包解析版本 | ✅ 361 个 `dsh-*` 走 `0.2.3-alpha.4`；9 个基础包走独立版本线（如 `cordis 4.2.0-alpha.3`、`schemastery 3.20.0-alpha.3`） |
| 下载 | ✅ 370/370 全部成功（约 20 分钟，~2.5s/包） |
| sha512 校验 | ✅ **370/370 通过**（对照 registry 的 `dist.integrity`） |
| 解压组装 | ✅ `vendor-0.2.3-alpha.4/deepseek-ai/<短名>`，185 MB |
| 原子切换 | ✅ `vendor-current → vendor-0.2.3-alpha.4` |
| 切换后自检 | ✅ smoke **8/8** |
| 版本确认 | ✅ `vendor-current/deepseek-ai/dsh/package.json` = `0.2.3-alpha.4` |
| 回滚 | ✅ `ln -sfn vendor vendor-current` 即可切回 `0.2.3-alpha.3` |

### 暴露的限制（重要）

用**升级后的 vendor 直接跑真实 dsh** 会失败：

```text
session-reference (@deepseek-ai/dsh-session-reference): failed to import:
Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'fuzzysort'
  imported from .../vendor/deepseek-ai/dsh-util-text-search/lib/index.js
```

原因：`update-vendor.sh` **只更新 `@deepseek-ai/*`（370 个包），不提供第三方依赖**
（`fuzzysort`、`zod` 等 58+ 个）。这些依赖必须由部署目录的 `node_modules` 提供。

**对比证据**：用 `npm install @deepseek-ai/dsh` 装出的完整树（含第三方依赖）时，
反代链路返回 **200 / 41,452 字节 / `<title>DeepSeek Harness</title>` / 注入生效**。
用只有 `@deepseek-ai/*` 的 vendor 时，dsh 能启动、能打印 token，但插件加载失败，
页面请求返回 200 空体。

### 结论

1. **更新机制本身正确**：下载、校验、切换、自检、回滚全部可用。
2. **vendor 不能独立运行**——它只是官方包的一部分，必须配合完整 `node_modules`。
   APK 打包时 `assets/runtime/` 必须同时包含第三方依赖，否则界面空白。
3. 这一点已写进 `docs/KNOWN-LIMITS.md`，并由 `docs/BUILD.md` 的「准备 runtime」步骤覆盖。
