# 官方连接器在云手机 Android/bionic 的适配结论

> 实测日期 2026-12-15。设备：redroid 云手机（Android 10、arm64、bionic libc、Magisk root、SELinux Disabled）。

## 运行时背景

云手机上同时存在两套 DSH 运行时，连接器二进制对两者均须可用：

1. **APK 内运行时**：bionic node v26（uid 10110，`process.platform === 'android'`），工作文件在 `/data/user/0/com.dshago/files/`。
2. **`:48140` GUI**：由 cortex proot 内的 glibc node v24 运行（`process.platform === 'linux'`），linux-arm64 产物原生可跑。

`/data` 挂载无 `noexec`，SELinux Disabled，故应用私有目录下的 ELF 可直接执行。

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

## 已部署的稳定路径（`/data/user/0/com.dshago/files/connectors/`，属主 10110，全局可读）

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

1. **dws 首跑自举**：dws 会在 binDir 旁自下载 runtime payload（`.dws-runtime-manifest.json` + 随机名 `.so`，当前部署已含）。binDir 须对运行进程可写，或保留预置文件。
2. **dws 升级提示**：dws 联网检查新版（当前 1.0.72 可用），插件钉住 1.0.71；不要让 CLI 自升级覆盖 wrapper 目录。
3. **官方支持范围**：三个插件 README 均声明仅 macOS/Windows x64 受支持；本文方案属实测可行的未受支持路径，后续版本变更（依赖库增多、产物改动态链接）需复测。
4. **Telegram IM**：官方包在 npm 不存在；如有内部渠道获取，需另行评估其 native 依赖。
5. 未做端到端登录实测（需真实账号扫码）；CLI 启动、版本输出、授权链接格式均已验证。
