# CI 报告：GitHub Actions CI + APK 构建工作流（task-62）

> 生成：actions-ci · 仓库 https://github.com/jiurongzhao/dsh-ago（master）

## 1. 结论摘要

| 项 | 结果 |
|---|---|
| runtime.tar.zst 资产 | ✅ 已上传 Release v0.1.6 资产 `runtime.tar.zst`（260,998,145 B） |
| 两个 workflow | ✅ `ci.yml` + `build-apk.yml` 已创建并推送到 GitHub（active） |
| push 方式 | ⚠️ 本机 git https 不通（Android git GnuTLS 错误），改用 **Contents API 直接提交到 master** |
| token 权限 | ✅ admin + push + Actions（workflow_dispatch 触发成功，204） |
| CI run | ❌ 语法/JSON/operator-runtime(43)/aios-kernel(33) 全过，**closed-loop/feedback-bus/capability-ops 测试文件未入库 → MODULE_NOT_FOUND** |
| build-apk run | ✅ 首跑失败（`kotlinc` 缺 +x）→ 修复后 **run 48505401760 全绿**，产出 APK 262,007,762 B（与本地 release 一致） |

## 2. runtime.tar.zst 资产方案

- 文件：`app/src/main/assets/runtime.tar.zst`（gitignore 忽略，249 MB，zstd -9）
- 上传：GitHub Release **v0.1.6** 资产名 `runtime.tar.zst`
  - size 260,998,145 B；sha256 `f1e2e74df725e9f47d461a361e90862bb6450ec967c4d9727b5888cde137c96f`
  - 下载 URL `https://github.com/jiurongzhao/dsh-ago/releases/download/v0.1.6/runtime.tar.zst`
- CI 用法：build-apk.yml 用 `curl -sSL` 拉取该 URL → `app/src/main/assets/`，再 `sha256sum` 校验（实测 runner 下载后 sha256 一致）。

## 3. `.github/workflows/ci.yml`

- 触发：`push` / `pull_request`（master）；permissions `contents: read`
- 步骤：
  1. `node --check` 全部 `control/*.mjs` + `server/start.js`
  2. JSON 校验：`control/ kernel/ runtime/ plugin/` 下所有 `*.json`
  3. 5 组测试：`operator-runtime` / `aios-kernel` / `closed-loop` / `feedback-bus` / `capability-ops`
- 本地验证：node --check 全过；JSON 全过；operator-runtime 43 ✅、aios-kernel 33 ✅、closed-loop 38 ✅、capability-ops 102 ✅、**feedback-bus 80/4 ❌（task-61 进行中）**。

## 4. `.github/workflows/build-apk.yml`

- 触发：`workflow_dispatch` + `push.tags: v*`；permissions `contents: write`
- 步骤：JDK17 → Android SDK(android-34 + build-tools 34.0.0 + **NDK r27c**) → 下载 kotlinc 1.9.22 → 下载 runtime.tar.zst → `bash scripts/manual-build.sh` → 签名 → artifact → tag 时 `gh release upload`。
- 签名：有 `ANDROID_KEYSTORE_BASE64`(+`_PASSWORD`/`_ALIAS`) 则用 apksigner 重签；否则 **self-signed（debug）并告警**。

## 5. token 权限结果

- push：本机 `git ls-remote github` / `git push` 均失败（`GnuTLS recv error (-110)`，且本机 curl 为 `/system/bin/curl`，`-o` 写文件损坏）→ **改用 Contents API** 成功创建两个 workflow 文件。
- workflow_dispatch 触发：**成功（HTTP 204）** → token 具备 Actions 写权限。
- 说明：本机是 Android/Termux 环境（`/system/bin/curl`、GnuTLS git），直连 github.com 超时；`api.github.com`/`uploads.github.com`/`codeload.github.com` 可达，故用 API 通道。

## 6. run 结果

- CI（push，commit 064cf54c / f5403925）：**failure**。失败点 `Cannot find module '.../control/closed-loop.test.mjs'`（closed-loop/feedback-bus/capability-ops 三个 v0.2.0 测试文件尚未提交到 GitHub，仍在本地工作区未 commit）。
- build-apk #1（run 48505046220）：**failure**，`scripts/manual-build.sh:87: .../kotlinc: Permission denied`（exit 126）——`zipfile.extractall` 不恢复可执行位。已修复：解压后 `chmod +x kotlinc/bin/*`，并重新 workflow_dispatch。
- build-apk #2（run 48505401760）：**success**，全步骤绿。产出 `com.dshago.apk` **262,007,762 B**（与本地/Release v0.1.6 的 APK 字节数一致），`apksigner verify` v3=true，`signing: debug-self-signed`（无 keystore secret）。artifact `com.dshago-apk`（ID 16383970891，zip 261,753,236 B）：
  <https://github.com/jiurongzhao/dsh-ago/actions/runs/48505401760/artifacts/16383970891>
  说明：APK 字节数与 release 完全一致 → CI 构建与本地构建可复现（runtime.tar.zst 资产 + jniLibs .so + 同 keytool 自签）。

## 7. 限制 / 未验证

1. **只能 unsigned/debug**：当前无 `ANDROID_KEYSTORE_BASE64` secret；`manual-build.sh` 用 keytool 自签（`dshago123/dshago`），产出 self-signed APK，不是 release 签名。
2. **vendor-current 不入库**：CI 无法从源码全量构建 dsh runtime；但 APK 构建不需 vendor（资产为 runtime.tar.zst + 预编译 `jniLibs/arm64-v8a/libzstddsh.so`）。
3. **versionName 硬编码 0.1.0**：`manual-build.sh` 内 `--version-name 0.1.0` 不可通过环境覆盖（非本任务写范围）。
4. **feedback-bus 4 例失败**：本地 `80 passed / 4 failed`（grain 采样、deny 决策、decision/field 发射），对应 task-61（feedback-atomic）进行中，需其完成后重跑。
5. **NDK r27c** 已按 spec 装好（供 `build-zstd-android.sh`/`build-android-addon.sh` 未来重编 .so），但 `manual-build.sh` 本身不用 NDK。
6. 未装真机、未碰 3080/8080；未改 vendor/app。
