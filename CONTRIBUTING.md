# 贡献指南（CONTRIBUTING）

欢迎改进 **DSH AGO**。这是**非官方衍生工程**，与 DeepSeek 官方无关；提交贡献前请自行确认没有引入不兼容的第三方代码、模型或资产。

## 改动范围

- `vendor/`、`node_modules/`、`runtime.tar.gz/.zst`、模型 GGUF 等体积产物**不入库**；请勿提交到版本库。
- 官方 DSH 发布包由 `scripts/update-vendor.sh` 拉取，不要直接手改 `vendor/`；自研改动落在 `app/`、`server/`、`plugin/`、`control/`、`scripts/`、`tools/`、`docs/`。
- 功能与验证入口速查见 [`docs/FEATURES.md`](docs/FEATURES.md)。
- 不要提交任何 token、API Key、keystore、`dshago-bridge.json`、真实设备日志或大体积二进制。

## 开发与校验

提交前至少运行与改动相关的检查：

```bash
# 仓库护栏：JS 语法、控制面契约/单测、payload、shell 语法、版本一致性（不联网）
bash scripts/ci-check.sh

# 仅运行控制面单测
node --test control/*.test.mjs

# 修改 app/ 下的 Kotlin 后（需准备 JDK 17 与脚本头部列出的依赖 jar）
bash scripts/check-app-compile.sh

# 需要完整依赖时的 server 链路冒烟
node server/test/smoke.mjs
```

涉及真机行为、性能或限制的改动，请尽量补充可复现命令、实测数字与失败边界，而不是只改结论。

## 文档改动

- 文档以中文为主，专有名词保留英文；只写仓库或实测能够证实的结论，并标明未验证项。
- 新增或改名文档时，请同步相关文档链接与 `docs/INDEX.md`（如已存在）；README 中的相对链接必须指向真实存在的文件。
- 重要限制、权限与安全边界请同步更新 [`docs/KNOWN-LIMITS.md`](docs/KNOWN-LIMITS.md)、[`docs/PERMISSIONS.md`](docs/PERMISSIONS.md) 与 [`SECURITY.md`](SECURITY.md)。

## 提交与 PR

- 保持提交聚焦、说明“改了什么 / 为什么 / 如何验证”。
- 安全漏洞请**不要**公开开 issue，按 [`SECURITY.md`](SECURITY.md) 私密报告。
- 提交前确认 `git status` 不包含未跟踪的体积产物、日志、密钥或本机路径。
