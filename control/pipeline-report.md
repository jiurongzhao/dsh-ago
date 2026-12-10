# 全平台发版流水线报告（task-68）

## 结论（TL;DR）

完成全平台发版流水线：`release.yml`（tag v* → test→android→desktop→publish）+ `desktop.yml`
（5 平台矩阵 + 原生启动冒烟 + artifact）+ `pack-desktop.sh --runtime-bundle`（vendor 不入库时
从 runtime.tar.zst 抽 vendor/plugin/control）+ `docs/RELEASE.md`。全部工作流通过 actionlint v1.7.12
校验（exit 0），`pack-desktop.sh` 用假 runtime 包端到端跑通构建。**workflow_dispatch 未实际触发**
（本机无 gh CLI + 未 commit/push，遵守「不 commit」约束），已给出触发命令。

## 1. 交付文件

| 文件 | 动作 | 说明 |
|---|---|---|
| `.github/workflows/desktop.yml` | 新增 | 5 平台矩阵 + 冒烟 + artifact（可复用 workflow_call + workflow_dispatch） |
| `.github/workflows/release.yml` | 新增 | tag v* 编排 test→android→desktop→publish，上传 APK+5 包+INSTALL/SHA |
| `.github/workflows/build-apk.yml` | 修改 | 加 workflow_call + `runtime_tag` 输入；移除 `push: tags` 触发器与内部 publish（发布收敛到 release.yml），避免 tag 时重复构建 |
| `.github/workflows/ci.yml` | 修改 | 加 `workflow_call`（供 release.yml 的 test job 复用） |
| `scripts/pack-desktop.sh` | 修改 | 新增 `--runtime-bundle`；并做 macOS/Windows 跨平台加固 |
| `docs/RELEASE.md` | 新增 | secret 清单 / 发版步骤 / 产物矩阵 / 回滚 / 排障 |
| `control/pipeline-report.md` | 新增 | 本报告 |

未改 vendor/app，未碰 3080/8080，未 commit。

## 2. desktop.yml matrix

| runner | platform | 构建 | 原生冒烟 |
|---|---|---|---|
| ubuntu-latest | linux-x64 | pack-desktop.sh | ✅ start.sh + curl 18080 |
| ubuntu-latest | linux-arm64 | 交叉产出 | ❌（x64 runner 跑不了 arm64） |
| macos-15-intel | darwin-x64 | pack-desktop.sh | ✅ start.sh + curl 18080 |
| macos-14 | darwin-arm64 | pack-desktop.sh | ✅ start.sh + curl 18080 |
| windows-latest | win-x64 | pack-desktop.sh | ✅ start.cmd + Invoke-WebRequest 18080 |

> 注：原 task 描述写 `macos-13→darwin-x64`，但 actionlint 报 `macos-13` 已下架
> （GitHub 当前可用 Intel 标签是 `macos-15-intel`/`macos-26-intel`），已改为 `macos-15-intel`。

每腿流程：checkout → setup-node → 装 zstd（apt/brew/choco，按 runner OS）→ 下载
`runtime.tar.zst`（`https://github.com/jiurongzhao/dsh-ago/releases/download/<runtime_tag>/runtime.tar.zst`）
→ 解析版本 → `pack-desktop.sh --only <platform> --runtime-bundle … --no-verify` → 冒烟 → 上传 artifact
（`dsh-ago-<platform>`，retention 7 天）。

## 3. release.yml 编排

```
tag v* ── test(ci.yml) ──┬─ android(build-apk.yml) ──┐
                          └─ desktop(desktop.yml)   ──┴─ publish
```

- `permissions: contents: write`，publish 用 `${{ secrets.GITHUB_TOKEN }}`。
- publish：`download-artifact@v4`（`pattern: '*'` + `merge-multiple: true`）拉齐 6 个 artifact →
  校验凑齐 APK + 5 tarball → 生成 `SHA256SUMS.txt`（apk + 5 包）与 `INSTALL.txt`（嵌入各 sha256）→
  `gh release create/upload`（`--clobber` 覆盖同名）上传 8 个资产。
- `runtime_tag` 默认 `v0.1.6`（当前最后一个携带 runtime.tar.zst 的 tag；见 §5 限制）。

## 4. pack-desktop.sh --runtime-bundle

- 新增 `--runtime-bundle <runtime.tar.zst>`：解包（`zstd -dc | tar`，回退 `tar --zstd`）取
  `vendor-current/` `plugin/` `control/` 覆盖本地源；node 仍从 nodejs.org 官方发行包下载，
  server 闭包仍取 `$REPO/server`；版本此时必须用 `VERSION` 环境变量显式指定（bundle 内
  vendor-current 无版本名）。
- 跨平台加固（矩阵要在 macOS/Windows 原生跑所必需）：`python3`→`python` 回退、`readlink -f`→
  `resolve_link`（macOS 无 -f）、`sha256sum/sha1sum`→`sha256_file/sha1_file`（macOS 用 shasum）、
  `stat -c %s`→`file_size`（macOS 用 -f）、npm addon integrity 校验改 python hashlib（去掉
  openssl/LibreSSL 依赖）。
- 验证：用假 runtime.tar.zst（含 vendor-current/plugin/control + dsh bin.js）端到端跑通
  `--only linux-arm64 --no-verify --runtime-bundle`，产出 60.81MB 测试包 + SHA256SUMS，全绿。

## 5. 校验结果

| 项 | 结果 |
|---|---|
| actionlint v1.7.12（4 个 workflow） | ✅ exit 0（修复 3 处：workflow_call `required+default` 矛盾 ×2、`macos-13` 下架） |
| pyyaml 解析（4 个 workflow，`on`→`True` 兼容） | ✅ 全部 OK |
| `bash -n scripts/pack-desktop.sh` | ✅ OK |
| pack-desktop --runtime-bundle 端到端 | ✅ 通过（假 bundle） |

## 6. workflow_dispatch 触发状态：未触发

- 原因（真实阻塞）：本机 **无 `gh` CLI**（`command -v gh` 为空）；工作流文件尚未 commit/push 到
  GitHub（遵守「不 commit」约束）；`github` 远端 git 直连 TLS 失败（`GnuTLS recv error -110`）。
  workflow_dispatch 需要工作流已存在于 GitHub 远端，故无法从本环境触发。
- 人工 push 后触发命令：
  ```bash
  gh workflow run desktop.yml -f runtime_tag=v0.1.6 -f version=0.2.3-alpha.4
  # 或 GitHub Actions → Desktop → Run workflow
  gh run watch   # 记录 run 结果
  ```
- 预期：5 条 matrix 腿，linux-arm64 无冒烟、其余 4 腿原生冒烟；若 runner 排队，`gh run list`
  可看到 queued 状态。

## 7. 已知限制 / 风险

1. **linux-arm64 无原生冒烟**：ubuntu-latest 是 x64，arm64 只能交叉产出（符合 task 约定）。
2. **vendor 原生闭包不完整**：runtime.tar.zst 的 vendor 内 `@img/sharp`、`sherpa-onnx`、
   `@koromix/koffi`、`node-addon-require-builtin` 只有 linux-arm64 构建（实测 `find
   vendor-current/node_modules -name '*.node'` 确认）。因此 x64/darwin/win 的「原生冒烟」可能
   在这些可选原生依赖被加载时失败；真正的对应平台原生闭包需在对应平台重跑 `npm install`
   （pack-desktop.sh 头部注释与 `control/desktop-report.md` 已记录）。node-pty 已含全平台 prebuild，
   不受影响。
3. **runtime_tag 需手工维护**：当前默认 `v0.1.6`（最后携带 runtime.tar.zst 的 tag）；发新版若更新
   runtime，需同步改 release.yml/desktop.yml 的 `runtime_tag`（docs/RELEASE.md §2.1 已说明）。

## 8. 后续动作（建议）

1. 人工 review 后 commit+push 这些 workflow/docs/script（不含 vendor/app 大文件）。
2. push 后手动 `gh workflow run desktop.yml` 一次，记录 5 腿 run 结果，回填 §6。
3. 若 x64/darwin/win 冒烟因 vendor 原生闭包失败，评估「每平台 npm install 重建 vendor」作为独立任务。
