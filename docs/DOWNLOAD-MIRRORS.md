# GitHub 下载加速源与取用策略（2026-12-16）

> 背景：云手机/国内网络直连 GitHub 速度波动大；公共加速源（ghfast、gh-proxy 等）时快时慢、随时可能下线；本仓库镜像 `39.106.131.12` 随云手机到期也会失效。**GitHub Releases 是权威源**，加速源只是加速，必须校验 size + sha256。
> 实测时间：2026-12-15 晚（云手机/阿里云服务器，2MB Range 探测）。

## 一、实测可用性（2026-12-15 晚）

| 源 | 状态/速度 | 备注 |
|---|---|---|
| 直连 `https://github.com/...` | 波动 8KB/s–0.7MB/s；**并行 8–16 路可 1–5MB/s** | 权威源；大文件用并行 Range |
| `https://ghfast.top/` | 曾 1–2MB/s，随后 000（不可用） | 不稳定，仅作候选 |
| `https://ghproxy.org/` | ~155KB/s（单连接） | 当晚可用 |
| `https://gh-proxy.org/` | ~155KB/s | 当晚可用 |
| `https://gh-proxy.com/` | 0–200KB/s | 时好时坏 |
| `https://ghproxy.cfd/` | ~19KB/s | 慢 |
| `https://gh.ddlc.top/` | HTTP 429 | 限流 |
| `https://ghproxy.net/`、`github.moeyy.xyz`、`gh.llkk.cc`、`ghproxy.cc`、`hub.gitmirror.com`、`ghp.ci`、`mirror.ghproxy.com` | 000 / 超时 | 当晚不可用 |

> 结论：**不要依赖单一加速源**；大文件优先并行直连，失败再轮询 `ghproxy.org`/`gh-proxy.org`/`ghfast.top`；小文件直连即可。每次下载必须校验 sha256（见各 Release 的 `.sha256` 文件或本文档）。

## 二、仓库内脚本

- `scripts/fetch-github-asset.sh <url> <out> [size] [sha256]`：并行 Range + 镜像我轮询重试 + size/sha256 校验。
  ```sh
  bash scripts/fetch-github-asset.sh \
    https://github.com/jiurongzhao/dsh-ago/releases/download/runtime-20261222/runtime.tar.zst \
    /tmp/runtime.tar.zst 249219045 ebb12b8575b76d0abe31c5672aa51055bf44f5d62c6dc6e3659d75a284c4ce15
  GH_MIRRORS="https://ghproxy.org/,https://ghfast.top/," GH_CHUNKS=16 bash scripts/fetch-github-asset.sh ...
  ```
- `scripts/fetch-connectors-android.sh`：连接器 CLI/skills 下载；支持 `GITHUB_PREFIX`（codeload 镜像前缀）与直连/ghfast 回退；缓存命中后不重下。
- 应用内更新（RuntimeUpdater）：`runtime/manifest.json` 资产 URL 目前指向镜像 `39.106.131.12`；GitHub Release 已备份 `runtime-20261222.tar.gz`（339,024,269 B / `485e2a88…`）；**资产级多 URL 回退尚未实现**（见 `docs/BACKLOG-UNFINISHED.md` P1-5.2）。
- APK 下载：直接取 `apk-latest` 的 `com.dshago.apk`（1,500,631,048 B / sha256 `79d9ee53…197d34`）；手机侧可用 `curl -L -C -` 断点续传或本脚本并行分片（建议 8–16 路）。

## 三、校验清单（当前发布）

| 资产 | 大小 | sha256 |
|---|---|---|
| APK `com.dshago.apk` | 1,500,631,048 | `79d9ee53d289e0873a0e2fe363ab09f1a2639f6d37bcacc9dba6a13b7f197d34` |
| `runtime-20261222.tar.zst` | 249,219,045 | `ebb12b8575b76d0abe31c5672aa51055bf44f5d62c6dc6e3659d75a284c4ce15` |
| `runtime-20261222.tar.gz` | 339,024,269 | `485e2a886def4f3cfedbb9ba84d2d5a04dcee6f1846cb3ea17d2df7cbf980159` |
| `connectors-android-arm64.tar.zst` | 27,698,238 | `476aac099c9ff9cfef9c8e670301f98a5aacb4c36d5319ee97e091b34445b631` |
| `qwen3-1.7b-ud-q4_k_xl.gguf` | 1,132,952,128 | 见 `llm-qwen3-1.7b` Release 资产 |

## 四、安全与限制

- 加速源是第三方，可能篡改内容；**未校验 sha256 的镜像产物一律不要安装/运行**。`fetch-github-asset.sh` 强制校验大小，给了 sha256 时强制校验哈希。
- 镜像可能随时失效；脚本会自动尝试下一镜像/直连。全部失败时请改 `GH_MIRRORS` 或直接用 GitHub 直连并行。
- 镜像 `39.106.131.12` 只作加速/备份，不再作为唯一来源；`runtime/manifest.json` 的资产回退改造见 BACKLOG。
- 若需为 git 同步加速：本仓库 push 曾遇 GnuTLS 断连，重试即可；不建议把 git remote 改为第三方镜像（push 凭据风险）。
