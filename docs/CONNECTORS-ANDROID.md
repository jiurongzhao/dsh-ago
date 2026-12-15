# 官方连接器在云手机 Android/bionic 的适配结论

> 实测日期 2026-12-15。设备：redroid 云手机（Android 10、arm64、bionic libc、Magisk root、SELinux Disabled）。

## 运行时背景

云手机上同时存在两套 DSH 运行时，连接器二进制对两者均须可用：

1. **APK 内运行时**：bionic node v26（uid 10110，`process.platform === 'android'`），工作文件在 `/data/user/0/com.dshago/files/`。
2. **`:48140` GUI**：由 cortex proot 内的 glibc node v24 运行（`process.platform === 'linux'`），linux-arm64 产物原生可跑。

`/data` 挂载无 `noexec`，SELinux Disabled，故应用私有目录下的 ELF 可直接执行。

## 构建、打包与运行时接入

三连接器的 CLI、skills 与钉钉 glibc 依赖库都不是源码构建产物，而是从上游发布包/设备提取后随仓库外的
prebuilt 缓存进入 runtime：

1. **生成 prebuilt**：`bash scripts/fetch-connectors-android.sh`（在设备上执行；默认输出
   `server/prebuilt/connectors/connectors/`，约 89 MB，不入库）。脚本按 `SHA256SUMS` 缓存下载，
   产出 `bin-wecom/`、`bin-tmeet/`、`bin-dws/`、`skills/` 与 `SHA256SUMS`。可用
   `OUT_DIR`、`WORK_DIR`、`NPM_REGISTRY`、`GITHUB_PREFIX`、`GLIBC_LIB_DIR`、`DWS_PAYLOAD_DIR`
   覆盖默认路径/源；详细实测限制见本文末尾。
2. **打进 runtime**：`bash scripts/pack-runtime.sh` 默认从
   `server/prebuilt/connectors/connectors`（可用 `CONNECTORS_SRC` 覆盖）复制为 runtime 顶层
   `connectors/`；缺失时仅告警，不阻断旧 runtime 打包含启动。随后按既有链路重建 APK：
   `bash scripts/manual-build.sh`（产物与安装方式见 `docs/FIRST-RUN.md`）。
   `scripts/pack-runtime.sh --check` 可只体检 tar 内容一致性和体积。
3. **启动时同步**：`server/start.js` 已 require `server/connectors-provision.js`，并在拉起
   dsh 子进程前调用 `provisionConnectors(RUNTIME_ROOT, DSH_HOME_DIR)`：
   - 比较 `<runtime>/connectors/SHA256SUMS` 与 `<filesDir>/connectors/SHA256SUMS`；相同且目标为
     目录则跳过，不重复拷贝。
   - 不同则以临时目录复制、修正权限，保留目标 `bin-dws/` 下已有的运行时缓存（如 dws 自下载的
     `.so`、`skt.bin`），再 rename 原子替换；失败只告警并沿用旧目录。
   - 目标稳定路径是 `/data/user/0/com.dshago/files/connectors/`，跨 runtime 升级保留；若换成
     cortex GUI（无 `runtime/`）等场景，同步安全 no-op。
   - 仅当 profile 已安装对应 bundle（`profiles/web/node_modules/@deepseek-ai/dsh-{wecom,dingtalk,tencent-meeting}/package.json`）
     时，把 `binDir`/`skillsDir` 追加进 `cordis.patch.yml`：只认顶层 `- id:`、幂等、不覆盖已有项；
     写失败仅告警。

**升级**：重新跑 fetch（或替换 `CONNECTORS_SRC`）→ `pack-runtime.sh` → 重建/安装 APK。新 runtime
启动后 SHA 变化会自动同步到 `files/connectors`，已有登录态（`$HOME/.wecom`、`~/.dws`、`~/.tmeet`）
与 dws 缓存保留。**回滚**：装回旧 APK/runtime 即可；若旧 runtime 不带 `connectors/`，启动不会改写
现有 `files/connectors`，已装连接器仍可用；若需恢复旧版连接器，重新放入旧 `files/connectors` 并对
该目录执行 `chown -R 10110:10110`。App 内热更新 runtime 使用 `scripts/release-runtime.sh`：其
打包清单与 `manifest.json` 的必需文件已包含 `connectors/`、`server/connectors-provision.js` 及
`connectors/skills/wecom/wecomcli-sheet/SKILL.md` 等条目；缺 prebuilt 时仅告警并打出不含连接器的
runtime，因此发布前需确认 `server/prebuilt/connectors/connectors/SHA256SUMS` 存在。

## 结论一览

| 连接器 | CLI | bionic 可跑 | 方案 |
|---|---|---|---|
| 企业微信 | wecom-cli 1.3.4 | ✅ | static ELF arm64，直接执行 |
| 腾讯会议 | tmeet 1.1.4 | ✅ | static ELF arm64，直接执行 |
| 钉钉 | dws 1.0.71 | ✅ | glibc 动态二进制 + 自包含 ld-linux wrapper |
| Telegram IM | — | ❌ | npm 无官方包 `@deepseek-ai/dsh-im-connector-telegram`（404 Not Found） |

实测证据（bionic node `execFileSync`，最终部署路径）：

- `wecom-cli --version` → `wecom-cli 1.3.4`
- `tmeet --version` → `tmeet version v1.1.4`（`@tencentcloud/tmeet@1.1.4` 自带 `dist/tmeet-Linux-ARM64`，static）
- `dws version` → `Version: v1.0.71`（经 wrapper）

## 钉钉 wrapper 原理

dws 官方 Linux 产物是 glibc 动态链接 ELF，bionic 缺少 `ld-linux-aarch64.so.1` 与 glibc 库。解决：把解释器与全部依赖库随二进制打包，wrapper 脚本显式调用 ld-linux：

```sh
#!/system/bin/sh
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/lib/ld-linux-aarch64.so.1" --library-path "$DIR/lib" "$DIR/dws-real" "$@"
```

`lib/` 内含 ld-linux、libc、libm、libpthread、libdl、libresolv（取自 cortex proot 的 Debian arm64 glibc，`cp -L` 解符号链接）。同法可迁移任何 glibc-only CLI。

## 运行期稳定路径（`/data/user/0/com.dshago/files/connectors/`）

以下为同步目标布局；部署时该目录须对 app uid（10110）可读写。由 root 重建/复制后请执行
`chown -R 10110:10110 /data/user/0/com.dshago/files/connectors`，避免旧 root 属主文件导致替换或
dws 自更新失败。仓库的 `server/prebuilt/connectors/connectors` 由 fetch 脚本生成，权限经
`chmod -R a+rX` 处理。

```
connectors/
├── bin-wecom/wecom-cli          # static，直跑
├── bin-tmeet/tmeet              # static，直跑
├── bin-dws/{dws,dws-real,lib/}  # wrapper + glibc 二进制 + 依赖库
└── skills/
    ├── wecom/                   # wecomcli-*/SKILL.md（repo WecomTeam/wecom-cli @078e7e1 的 skills/ 内容）
    ├── dingtalk/multi/          # dws-skills.zip 的 multi/ 目录
    └── tmeet-src/tmeet-skill/   # TencentCloud/tencentmeeting-cli @fae35f6 的 skills/tmeet-skill/
```

## 插件配置样例（插件页或 profile 的 connector 配置）

```jsonc
// @deepseek-ai/dsh-wecom
{ "binDir": "/data/user/0/com.dshago/files/connectors/bin-wecom",
  "skillsDir": "/data/user/0/com.dshago/files/connectors/skills/wecom" }
// @deepseek-ai/dsh-dingtalk
{ "binDir": "/data/user/0/com.dshago/files/connectors/bin-dws",
  "skillsDir": "/data/user/0/com.dshago/files/connectors/skills/dingtalk/multi" }
// @deepseek-ai/dsh-tencent-meeting
{ "binDir": "/data/user/0/com.dshago/files/connectors/bin-tmeet",
  "skillsDir": "/data/user/0/com.dshago/files/connectors/skills/tmeet-src" }
```

- 三者均提供 `binDir`/`skillsDir` 覆盖项；设置后跳过官方下载（含 sha256 校验）流程，`skillsDir` 仅要求是已存在的目录。
- skillsDir 布局即 entry skill 索引引用的相对路径：wecom 为 `wecomcli-*/SKILL.md`、钉钉为 `multi/` 本身、tmeet 为 `tmeet-skill/SKILL.md`。
- cortex GUI 运行时也可指向同一路径（目录权限已 `a+rX`）；其 linux-arm64 原生执行时 dws 走同一 wrapper 亦无害。
- bionic 下 `process.platform='android'`：不设 `binDir` 时企微/钉钉会直接抛“无此平台产物”，tmeet 虽在 `linux-arm64` 键有产物但键名不匹配，**必须显式配置 `binDir`**。

## 认证方式（云手机无浏览器，全部走 --no-browser 链接）

- **企微**：`wecom-cli auth init --noninteractive` 输出扫码链接/二维码；凭据写 `$HOME/.wecom`。
- **钉钉**：`dws auth login --no-browser` 输出 `https://login.dingtalk.com/oauth2/auth?...` 授权链接（实测符合插件仅接受 login.dingtalk.com HTTPS 的规则）。设备无系统 keychain：`auth status` 的 `keychain_unavailable` 只使账号读作 `unverified`，不阻断流程。登录态在 `~/.dws`。
- **腾讯会议**：`tmeet auth login --no-browser` 输出 `https://meeting.tencent.com/...` 授权链接；登录态在 `~/.tmeet`。

三个 CLI 的凭据目录都在 `$HOME` 下且不受 `DSH_HOME` 迁移影响，运行 DSH 的进程需对 `$HOME` 可写。

## 已知事项与风险

1. **dws 首跑自举**：dws 官方归档不含运行时 payload（`.dws-runtime-manifest.json` + 随机名 `.so` + `skt.bin`）。fetch 会尽力从 `DWS_PAYLOAD_DIR`（默认设备路径
   `/data/user/0/com.dshago/files/connectors/bin-dws/lib`）复制已有缓存；缺失只告警，首次使用仍可能联网自下载。同步会保留目标已有缓存，binDir 须对运行进程可写。
2. **dws 升级提示**：dws 联网检查新版（当前 1.0.72 可用），插件钉住 1.0.71；不要让 CLI 自升级覆盖 wrapper 目录。
3. **官方支持范围**：三个插件 README 均声明仅 macOS/Windows x64 受支持；本文方案属实测可行的未受支持路径，后续版本变更（依赖库增多、产物改动态链接）需复测。
4. **Telegram IM**：官方包在 npm 不存在；如有内部渠道获取，需另行评估其 native 依赖。
5. 未做端到端登录实测（需真实账号扫码）；CLI 启动、版本输出、授权链接格式均已验证。
6. **build 限制**：`fetch-connectors-android.sh` 的 curl/wget 下载分支未在全新环境实测；本次 prebuilt
   由已有缓存/设备环境产出。fetch 需要可读的 arm64 glibc（cortex proot 的 libc 为 0700 root 所有，
   普通用户跑时须通过 `GLIBC_LIB_DIR` 提供可读副本或由 root 执行）。provision 的权限拒绝失败路径
   未以普通用户验证；已用「目标父路径为普通文件」验证同步失败只告警、不阻断启动。
7. **TMEET 安装脚本**：`skills/tmeet-src/tmeet-skill/` 已排除 `scripts/`；若在 GUI 侧触发 tmeet
   安装脚本，需要先批准对应 `pendingBuilds`。CLI 登录/授权（含扫码）尚未端到端验证。
