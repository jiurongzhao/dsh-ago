# 桌面包报告（desktop packaging, v0.2.3-alpha.4）

> 配套实现：`scripts/pack-desktop.sh`。把「完整 runtime」打成**独立运行的桌面三平台发行包**
> （无 Android APK），与本仓库 `scripts/pack-runtime.sh`（APK 内置 runtime，bionic node）互补。
> 本次已构建 **全部 5 个目标** 并完成 linux-arm64 本机运行时验证 + 交叉包静态验证。
> 不 commit `dist/desktop` 大文件、不装真机、不碰 3080/8080。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 版本 | `0.2.3-alpha.4` |
| 目标平台/架构 | `linux-x64 / linux-arm64 / darwin-x64 / darwin-arm64 / win-x64`（5 目标 / 3 平台） |
| node 发行包 | nodejs.org 官方 **glibc/mac/win** 包，`v26.15.0` LTS（engines 要求 ^24.22.3 \|\| >=26.13.1） |
| node 校验 | 下载后按官方 `SHASUMS256.txt` 逐包 sha256 校验（全部 OK） |
| 平台 addon | `@deepseek-ai/node-addon-system@0.1.2`：linux-arm64 随 vendor 装好；linux-x64/darwin-x64/darwin-arm64 从 npm 拉（integrity sha512 OK）；win-x64 官方无 win32 包 → 跳过 |
| 构建机 | `linux-arm64`（aarch64） |
| 启动入口 | `server/start.js`（反代 + dsh 子进程管理器）+ `start.sh` / `start.cmd` |
| 产物 | `dist/desktop/0.2.3-alpha.4/dsh-ago-<os>-<arch>.tar.gz` + `SHA256SUMS.txt` |

## 1. 产物清单（大小 / sha256）

全部 5 个包已产出，`SHA256SUMS.txt` 已归一为标准 `sha256sum` 格式，`sha256sum -c SHA256SUMS.txt` 全绿：

| 包 | 字节 | 大小 | sha256 |
| --- | --- | --- | --- |
| `dsh-ago-linux-x64.tar.gz` | 345,116,241 | 329.13 MB | `175ced4382461ce0e182121ae5a8d9969f4e7f88ba3a79d8a9c1cd2164722330` |
| `dsh-ago-linux-arm64.tar.gz` | 344,275,387 | 328.33 MB | `8de180a988388473ea0fafaf30c8c77e4da9352a153d9c44feff2f7a537bb720` |
| `dsh-ago-darwin-x64.tar.gz` | 340,956,308 | 325.16 MB | `f96c777af625f31b6ddbc992aa6aaf457be548fc3c168412b15e2c5788886a25` |
| `dsh-ago-darwin-arm64.tar.gz` | 339,412,676 | 323.69 MB | `ab6cfa6580011149746de5bd8f67a3afe130f64c065e230e1fe45bd77ed8342d` |
| `dsh-ago-win-x64.tar.gz` | 322,720,495 | 307.77 MB | `c0fae58ec3e001421ae179861a4ae5b54c7b5d9dac9aac50d1ef515460be556d` |

## 2. 本机验证（linux-arm64，运行时）

`scripts/pack-desktop.sh` 对同构平台自动跑「解包 → 启动 → curl 200 → 停止」，结果：

```
==> 本机验证（linux-arm64）
v26.15.0                                    # node --version
==> 启动：./start.sh --port 18081 --proxy-port 18080 --no-browser
  GET / -> HTTP 200                         # 根路径（token 握手 + 反代转发）
  GET /__dshago/tier -> 200                 # tier 探活
==> 停止
  已停止（端口 18080 不再响应）             # 无残留进程
```

启动日志要点（`verify.log` 尾部）：dsh 子进程成功拉起并捕获鉴权 token、
`dsh web: http://127.0.0.1:18081/?token=…`、反代已持有 dsh 会话 cookie；控制膜
`[membrane]` 对 `cordis / dsh-llm / dsh-tool-* / dsh-compaction-*` 等完成 wrapping/binding。

## 3. 交叉平台静态验证

非本机平台（linux-x64 / darwin-x64 / darwin-arm64 / win-x64）只能静态验证：
`node` 可执行文件平台/架构、`vendor` dsh 入口、平台 addon 二进制、启动脚本。

| 包 | node 二进制 | vendor `dsh/lib/bin.js` | 平台 addon | start.sh / start.cmd |
| --- | --- | --- | --- | --- |
| linux-x64 | `ELF x86-64` ✅ | ✅ | `node-addon-system-linux-x64`（`system.node` ELF x86-64，nm+da 两处）✅ | ✅ / ✅ |
| linux-arm64 | `ELF ARM aarch64` ✅ | ✅ | `node-addon-system-linux-arm64`（glibc/musl `system.node` ELF aarch64）✅ | ✅ / ✅ |
| darwin-x64 | `Mach-O x86_64` ✅ | ✅ | `node-addon-system-darwin-x64`（`system.node` Mach-O x86_64 bundle）✅ | ✅ / ✅ |
| darwin-arm64 | `Mach-O arm64` ✅ | ✅ | `node-addon-system-darwin-arm64`（`system.node` Mach-O arm64 bundle）✅ | ✅ / ✅ |
| win-x64 | `PE32+ x86-64` ✅ | ✅ | **skip**（官方无 win32 包，已按脚本记录跳过） | ✅（指向 `node/node.exe`）/ ✅（`node\node.exe`） |

> 校验方法：`tar -tzf` 列包 + 按需抽出 `node` 二进制与 addon `system.node` 用 `file` 判定
> 平台/架构；addon 同时确认 `vendor-current/node_modules/@deepseek-ai/` 与
> `vendor-current/deepseek-ai/` 两处布局一致。win-x64 无 win32 addon（预期内）。

## 4. 平台差异

- **node 不同**：桌面包用 nodejs.org 官方发行包（linux/darwin: `bin/node` + `lib/`；win: `node.exe`），
  APK 内用 Android bionic node。
- **不含 Android 专属产物**：`native/seccomp-shim`、`ptrace-supervisor`、`fuse-guard`、bionic node、
  container 兜底脚本均不打进桌面包；桌面深控（seccomp/cgroup/ptrace/FUSE）由 `server/start.js`
  按 platform guard **静默降级**，不影响启动。
- **addon 布局**：linux addon 带 `bin/glibc` + `bin/musl` 双变体与 `bin/landlock-run`（Landlock 仅 Linux）；
  darwin addon 为单 `bin/system.node` Mach-O bundle（无 landlock）；win 无 addon。

## 5. 限制与已知问题

1. **交叉平台包「原生闭包不完整」**：vendor 内其它原生可选依赖（`@img/sharp`、`@koromix/koffi`、
   `sherpa-onnx`、`node-addon-require-builtin` 等）仍是本机 linux-arm64 构建；真正的 x64/darwin/win
   原生闭包需在对应平台重跑本脚本（或对应平台 `npm install`）。脚本对非本机平台会打印警告并在本报告记录。
2. **深控在桌面静默降级**：seccomp/cgroup/ptrace/FUSE 是 Android 专属，桌面端降级；
   `server/start.js` 的控制膜（hook/policy/算子/AIOS/反馈/闭环）照常生效。
3. **`SHA256SUMS.txt` 格式**：`pack-desktop.sh` 内置写的是「文件名在前」的非标准格式（`sha256sum -c`
   无法解析）；本报告交付时已将其**归一为标准 `sha256sum` 输出格式**并 `-c` 校验通过。若重跑脚本会再次
   覆盖成旧格式，建议后续把脚本里 `printf '%-34s %s\n' "$name.tar.gz" "$sha"` 改为
   `printf '%s  %s\n' "$sha" "$name.tar.gz"`（未在本任务改脚本，避免与并行任务冲突）。
4. **`dist/desktop` 未在 `.gitignore`**：当前 5 包 + `.cache` 合计约 1.9 GB，`git status` 显示为
   未跟踪（`?? dist/desktop/`）。按要求**不 commit 大文件**；如需保留 `.cache` 加速重建，建议将
   `dist/desktop/`（或至少 `*.tar.gz` 与 `.cache/`）加入 `.gitignore`。

## 6. macOS 公证 / Windows 签名说明

- **darwin-x64 / darwin-arm64**：产物是**未签名、未公证**的 tar.gz。Apple Silicon macOS 上首次运行
  未签名 arm64 二进制会触发 Gatekeeper 隔离；终端用户需 `xattr -dr com.apple.quarantine <解包目录>`
  或「系统设置 → 隐私与安全性」放行。正式公证需 Apple Developer ID + `codesign`（`--options runtime`）
  + `notarytool submit --wait` + `staple`，本环境无 Apple 证书，未执行。
- **win-x64**：官方 node.exe 为 Node.js 发行方签名的 PE32+ 可执行文件；但 `start.cmd`、`server/start.js`
  及 vendor JS 未做 Authenticode 代码签名，首次运行可能触发 SmartScreen 警告。正式签名需 EV/OV
  代码签名证书 + `signtool`，本环境无 Windows 证书，未执行。
- 两者均**不影响功能**，仅影响首次运行的 OS 信任提示。

## 7. 复现命令

```bash
scripts/pack-desktop.sh                          # 构建全部 5 个目标（含 linux-arm64 本机验证）
scripts/pack-desktop.sh --only linux-arm64       # 只构建本机平台（本地验证）
scripts/pack-desktop.sh --only linux-x64,darwin-arm64
scripts/pack-desktop.sh --node-version v24.24.0  # 指定 node 版本
scripts/pack-desktop.sh --no-verify              # 只打包，不跑本地解包启动验证
```

环境变量：`REPO` / `VERSION` / `OUT_DIR` / `CACHE_DIR` / `NODE_VERSION`。
node 官方发行包与 npm addon 的下载缓存位于 `dist/desktop/<ver>/.cache/`，重复构建幂等命中。
