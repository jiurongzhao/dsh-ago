# 发版流程（全平台流水线）

本文记录 dsh-ago 的「每次版本更新全平台」发版流程：tag `v*` 触发
`.github/workflows/release.yml`，依次跑 `test → android → desktop → publish`，
最终在 GitHub Release 上产出 **APK + 5 个桌面包 + INSTALL.txt + SHA256SUMS.txt**。

相关文件：

| 文件 | 作用 |
|---|---|
| `.github/workflows/release.yml` | 发版编排（tag v* → test/android/desktop/publish） |
| `.github/workflows/desktop.yml` | 桌面包 5 平台矩阵（可复用 workflow_call + workflow_dispatch） |
| `.github/workflows/build-apk.yml` | APK 构建（可复用 workflow_call + workflow_dispatch） |
| `.github/workflows/ci.yml` | 语法/JSON/测试（test job 复用） |
| `scripts/pack-desktop.sh` | 桌面包打包（含 `--runtime-bundle`，vendor 不入库时从 runtime 资产抽源） |
| `scripts/pack-runtime.sh` | runtime.tar.zst 构建（Android 首启资产） |

---

## 1. Secret 清单

| Secret | 必需 | 说明 |
|---|---|---|
| `ANDROID_KEYSTORE_BASE64` | 推荐 | 发布 keystore 的 base64（`base64 -w0 release.keystore`）。**不设则 APK 用自签 debug key，不可作为正式发布。** |
| `ANDROID_KEYSTORE_PASSWORD` | 设 BASE64 时必需 | keystore 口令 |
| `ANDROID_KEYSTORE_ALIAS` | 可选 | key alias，默认 `dshago` |
| `GITEE_TOKEN` | 可选 | 同步 Gitee 镜像发版时用（本流水线 GitHub 侧未强依赖；Gitee 镜像推送用） |

> `GITHUB_TOKEN` 无需手动配置：release.yml 顶部 `permissions: contents: write` 已给足
> 创建/上传 Release 资产所需权限（`gh release create/upload` 用 `${{ secrets.GITHUB_TOKEN }}`）。

设置方法（GitHub 仓库 → Settings → Secrets and variables → Actions → New repository secret）。

---

## 2. 发版步骤

### 2.1 准备 runtime 资产

桌面包与 APK 都从 `runtime.tar.zst` 抽 `vendor-current/plugin/control` 作为构建源
（仓库 `vendor/` 被 `.gitignore` 排除，不入库）。发版前确认 runtime 资产已存在：

```bash
# 当前最后一个携带 runtime.tar.zst 的 tag 是 v0.1.6。
# 若本次发版要更新 runtime，先重打包并上传到某个 tag：
scripts/pack-runtime.sh --zstd --zstd-level 9
# 然后把 app/src/main/assets/runtime.tar.zst 上传到目标 tag 的 release asset，
# 并把 release.yml / desktop.yml 里的 runtime_tag 默认值改为该 tag。
```

### 2.2 打 tag 触发发版

```bash
git checkout master && git pull
git tag -a v0.2.1 -m "v0.2.1"
git push origin v0.2.1      # 也推 github 远端（release.yml 挂在 GitHub 上）
```

推送 tag 后 GitHub 自动触发 release.yml：

```
test ──▶ android ──▶ desktop ──▶ publish
  │                        │
  └──(desktop 与 android 并行)──┘
```

### 2.3 校验产物

publish 完成后，Release 页应包含 8 个资产：

- `com.dshago.apk`
- `dsh-ago-linux-x64.tar.gz`
- `dsh-ago-linux-arm64.tar.gz`
- `dsh-ago-darwin-x64.tar.gz`
- `dsh-ago-darwin-arm64.tar.gz`
- `dsh-ago-win-x64.tar.gz`
- `INSTALL.txt`
- `SHA256SUMS.txt`

本地校验：

```bash
sha256sum -c SHA256SUMS.txt
```

### 2.4 手动触发（不推 tag）

- 桌面包单发：GitHub Actions → **Desktop** → Run workflow（填 `runtime_tag`、`version`）。
- APK 单发：GitHub Actions → **Build APK** → Run workflow（填 `runtime_tag`）。

---

## 3. 产物矩阵

| 平台 | runner | 构建 | 原生冒烟 |
|---|---|---|---|
| linux-x64 | ubuntu-latest | pack-desktop.sh | ✅ start.sh + curl 18080 |
| linux-arm64 | ubuntu-latest | 交叉产出 | ❌（x64 runner 无法跑 arm64） |
| darwin-x64 | macos-15-intel | pack-desktop.sh | ✅ start.sh + curl 18080 |
| darwin-arm64 | macos-14 | pack-desktop.sh | ✅ start.sh + curl 18080 |
| win-x64 | windows-latest | pack-desktop.sh | ✅ start.cmd + Invoke-WebRequest 18080 |

> 已知限制：`linux-arm64` 在 `ubuntu-latest`（x64）上只能交叉产出、无法原生冒烟；
> 桌面包 vendor 内其它原生可选依赖（@img/sharp、@koromix/koffi、sherpa-onnx 等）仍是
> runtime 资产的 bionic/arm64 构建，真正的对应平台原生闭包需在对应平台重跑
> `scripts/pack-desktop.sh`（详见脚本头部注释与 `control/desktop-report.md`）。

---

## 4. 回滚

### 4.1 回滚某个 Release 资产

GitHub Release 本身是追加式；要回退只需重建同名 tag 并重新上传覆盖：

```bash
# 用旧版本代码重打同名 tag（先删远端 tag）
git push github :refs/tags/v0.2.1
git tag -fa v0.2.1 <旧 commit> -m "v0.2.1 (rollback)"
git push github v0.2.1 --force
# release.yml 会重新构建并 --clobber 覆盖同名资产
```

### 4.2 删除某个 Release

```bash
gh release delete v0.2.1 --yes   # 仅删 Release 及其资产，不影响代码/tag
```

### 4.3 App 内更新通道回滚

`runtime/manifest.json` 驱动 App 内更新（`url`/`size`/`sha256`）。要回滚 App 内 runtime：

1. 把 `runtime/manifest.json` 的 `url` 指回旧 runtime 资产地址；
2. 或删除新资产、保留旧 tag 资产，App 下次比对 `sha256` 不通过会拒绝切换（保持旧版本）。

### 4.4 只回滚桌面包

桌面包是静态 tar.gz，直接重新上传旧版 tar.gz 到 Release（`gh release upload --clobber`）
即可，无状态、无迁移。

---

## 5. 排障

- **desktop 腿失败在「缺 vendor-current/plugin/control」**：`runtime_tag` 指向的 tag 没有
  `runtime.tar.zst`，或该资产为旧格式。确认 `zstd -dc runtime.tar.zst | tar -tf -` 顶层含
  `vendor-current/ plugin/ control/`。
- **APK 签名提示 debug self-signed**：未配置 `ANDROID_KEYSTORE_BASE64`（见 §1）。
- **publish 报 403/404**：确认 release.yml `permissions: contents: write` 未被覆盖，且
  仓库 Settings 允许 Actions 写 contents。
