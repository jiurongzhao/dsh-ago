# GitHub About 与 Releases 资产说明

本文件用于填写 GitHub 仓库右侧 **About** 栏，并说明三个主要的 Release 资产。

## About description（≤ 350 字符）

可直接复制到 GitHub → About → Description（以下文本共 141 个字符，含空格、标点与英文，未超 350 字符上限）：

```text
把 DeepSeek Harness (DSH) agent 运行环境与本地 Qwen3-1.7B 小模型装进 Android 手机：内置 Web 控制台、agent 插件、自愈运行时，以及支持多模式压缩、预算控制、精确/语义缓存、共享计划与监督者的 LLM 网关。非官方衍生工程。
```

## Topics（10–20 个）

建议填写以下 20 个 topic（全部为 GitHub 允许的小写字母、数字与连字符）：

```text
android
android-app
deepseek
deepseek-harness
dsh
kotlin
on-device-ai
local-llm
qwen3
llama-cpp
llm-gateway
prompt-compression
semantic-cache
ai-agent
proot
alpine
self-contained
termux
llm-optimization
edge-ai
```

## Homepage 建议

仓库目前没有独立官网。建议：

- **留空**；或
- 填写仓库地址：`https://github.com/jiurongzhao/dsh-ago`；
- 若希望引导下载，可填写 Releases 页面：`https://github.com/jiurongzhao/dsh-ago/releases`。

不建议填写镜像 IP 作为 Homepage；镜像可能变化或滞后，以 GitHub 为准。

## Releases 资产说明

### 1. `apk-latest`（最新全内置 APK）

- **性质**：GitHub Actions 滚动构建的预发布（prerelease）Release，资产名 `com.dshago.apk`。
- **内容**：全内置包 = runtime（`runtime-20261221`，DSH 0.3.0-rc.2）+ 模型 Qwen3-1.7B-Instruct UD-Q4_K_XL（`llm-qwen3-1.7b`）+ 应用。
- **大小**：`1,433,821,192` 字节。
- **SHA-256**：`67111fc2ecbc867b8e6494d544c57b7b2667effee750683bdaf2c0cc9065cb63`。
- **安装要求**：设备剩余空间 ≥ 3 GB。
- **下载**：<https://github.com/jiurongzhao/dsh-ago/releases/download/apk-latest/com.dshago.apk>
- **镜像**：<http://39.106.131.12/com.dshago.apk>（可能滞后，以 GitHub 为准；下载后仍按上述大小与 SHA-256 校验）。

### 2. `runtime-20261221`（运行时，DSH 0.3.0-rc.2）

- **Release 标题**：Runtime 2026-12-14（含 agent 自动档位修复）。
- **资产**：`runtime.tar.zst`（`180,754,194` 字节，SHA-256 `b37ff199ac40dff49e546651fe7630fa91a446f70fdedc167414bf3f49f829c9`）。
- **内容**：由设备实机 runtime 打包，包含新版 `start.js`（`/__dshago/mode/auto`、`/__dshago/health`）、server helpers 与 `@dshago` 插件。
- **用途**：全内置 APK 的 runtime 组成部分；也用于运行时更新通道。

### 3. `llm-qwen3-1.7b`（本地小模型）

- **Release 标题**：Qwen3-1.7B UD-Q4_K_XL（APK 内置/本地辅助）。
- **资产**：`qwen3-1.7b-ud-q4_k_xl.gguf`（`1,132,952,128` 字节，SHA-256 `01977643b1d7292d09eb6ef75c7af8b084a3bbf2cb4e1d128ab76adeb8d75490`）。
- **内容**：Qwen3-1.7B-Instruct UD-Q4_K_XL，约 1.08 GB，用于 APK 内置与本地压缩辅助。
- **用途**：全内置 APK 的本地模型组成部分；构建时通过 `bundle_model_url` 输入打包进 `assets/llm/model.gguf`。

> 仓库另有历史或实验性发布（如 `v0.3.*`、`llama-android-latest`、`llm-deepseek-qwen1.5b` 等），不代表当前全内置组合；当前推荐入口为 `apk-latest`。
