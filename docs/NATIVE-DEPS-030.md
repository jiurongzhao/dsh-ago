# DSH 0.3.0-rc.2 原生依赖在 Android arm64 / bionic 的可用性

> 运行时：Android 云手机，bionic node v26.14.0（abi=147, `process.platform="android"`, `arch="arm64"`），路径 `/data/user/0/com.dshago/files/runtime/bin/node`。
> 所有结论均在真机 bionic node 实测或源码坐实。vendor 基线 `/home/444/work/dsh030/vendor-0.3.0-rc.2`。

## 一、启动硬阻塞（唯一）

- `@deepseek-ai/dsh-app-boot` 启动即 `createRequire(...)("node-addon-require-builtin")`，vendor 仅 glibc/musl 绑定 → `Error: No usable native binding found for node-addon-require-builtin-android-arm64`。
- 修复交给 `addon-build` 子代理（NDK 交叉编译 `require_builtin.node`）。
- 产物落位（loader 搜索顺序，见 `node-addon-native-custom-loader/lib/index.js` L464/L556）：`node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node`（或 `build/nodeabi/node-v147-android-arm64/`）。

## 二、其余原生依赖：均非启动阻塞，仅使用期降级

| 包 | 消费功能 | Android 现状 | 结论 |
|---|---|---|---|
| node-addon-system (landlock-run/flock) | Landlock 沙箱、session 持久化并发锁 | 顶层 ESM import 安全（懒加载/兜底） | flock 实际加锁抛 `ERR_FLOCK_UNSUPPORTED_PLATFORM`；Landlock `probe()='unusable'`（bionic 无 Landlock syscall）→ ⚠️ 降级 |
| koffi 3.1.1 | subprocess execve 快路径、Win 进程检查 | vendor 无 android 绑定 | ✅ 升 3.5.0 + `@koromix/koffi-android-arm64@3.5.0` **实测可加载**；3.x API 稳定 |
| node-pty 1.2.0-beta.15 | 终端 PTY | 社区 `@mmmbuto/node-pty-android-arm64@1.1.2` | ❌ **实测 dlopen 失败**（`_Unwind_Resume`，Termux libc++_shared 不匹配）；需 NDK 交叉编译 |
| sharp | 附件缩略图/元数据、spill-policy | 无 android（`@img/sharp*android-arm64` E404） | ❌ 懒加载，仅图片处理降级 |
| sherpa-onnx-node | TTS/STT 语音 | 无 android（optionalDeps 仅 win/linux/darwin） | ❌ worker 懒加载，语音功能不可用 |
| dsh-subprocess-local | spawn/fork | fallback 纯 child_process | ✅ spawn/fork 可用；强进程树清理（koffi）⚠️ 降级 |

## 三、install-scripts（npm 11 白名单）

- `npm install-scripts ls` 4 个 pending：`@deepseek-ai/dsh-subprocess-local`(postinstall chmod)、`koffi`(install cnoke)、`node-pty`(node-gyp rebuild)、`protobufjs`(postinstall)。
- glibc 宿主 4 脚本零损失；DSH bundle 走 pnpm，需放行（pnpm `onlyBuiltDependencies` / `approvedBuilds`；npm `allow-scripts` / `install-scripts approve`）。

## 四、实测记录（真机 bionic node）

```
node v26.14.0 android arm64 abi 147
[OK]   koffi@3.5.0                    -> 加载成功（@koromix/koffi-android-arm64 纯 bionic，NEEDED libc/libdl/libm）
[FAIL] pty.node (node-pty android)    -> dlopen: cannot locate symbol "_Unwind_Resume"（Termux libc++ 不匹配）
```

- koffi 加载逻辑（`src/koffi/index.cjs` L153/175）：`pkg2=${platform}-${arch}` → 解析 `@koromix/koffi-${pkg2}`（android=`android-arm64`），命中即加载 `android_arm64/koffi.node`。
- node-pty 加载逻辑（`lib/utils.js`）：找 `build/Release`、`build/Debug`、`prebuilds/android-arm64/pty.node`；社区包的 pty.node 依赖 Termux `libc++_shared.so`，在 DSH bionic runtime 下无法 dlopen。

## 五、最小落地建议（Android arm64）

1. **require-builtin**：NDK 交叉编译 → 放 `build/napi/napi-v9-android-arm64/require_builtin.node`（解启动阻塞，唯一硬阻塞）。
2. **koffi**：vendor 升 `koffi@3.5.0` 并补 `@koromix/koffi-android-arm64@3.5.0`（execve 快路径可启用）。
3. **node-pty**：NDK 交叉编译 `pty.node`（静态链 libc++，避免 libc++_shared 依赖）→ 放 `prebuilds/android-arm64/pty.node`；否则终端降级为 pipe（`SUBPROCESS_PTY_UNAVAILABLE`）。
4. **sharp / sherpa-onnx**：无 android 预编译，短期降级（附件图片处理、语音不可用），如需需自行交叉编译 libvips / sherpa-onnx C++。
5. **放行 install-scripts**（上表三）。

## 六、功能影响面速查

- ✅ spawn/fork（子进程）—— dsh-subprocess-local fallback 纯 child_process。
- ⚠️ 强进程树清理（koffi killtree 快路径）—— 降级。
- ❌ 终端 PTY—— node-pty 缺 android，降 pipe。
- ❌ Landlock 沙箱—— bionic 无 syscall。
- ⚠️ session 持久化 flock 锁—— 并发锁降级（仍可读写，仅锁不可用）。
- ❌ 图片（sharp）—— 附件缩略图/元数据降级。
- ❌ 语音（sherpa-onnx）—— TTS/STT 不可用。


---

## 实施结果（2026-12-15，已上真机）

- **require-builtin**：CI（`.github/workflows/build-dsh-android-addons.yml`，NDK r27c）成功产出 `require_builtin.node`（250,432 B，AArch64 ELF）→ 放 `vendor-current/.../build/napi/napi-v9-android-arm64/`；真机 bionic node `require()` 与 `requireBuiltin('internal/modules/cjs/loader')` 均成功；DSH 0.3.0 启动通过；应用内 `/apply` 升级 0.2.3→0.3.0 成功。
- **koffi**：`koffi@3.5.0` + `@koromix/koffi-android-arm64@3.5.0` 已打进 runtime（当前 `runtime-20261222`）；真机 `require('koffi').version === '3.5.0'` 且 DSH 0.3.0 启动/工具正常（`dsh-fs-local` 声明 3.1.1，实测 3.5.0 兼容）。
- **node-pty / sharp / sherpa-onnx / node-addon-system**：仍按本报告降级（终端 pipe；图片/本地语音不可用；SQLite 用 jsonl 兜底）。
- **pnpm/插件市场**：bionic 上 `dsh plugin add`（pnpm 9/10/8）安装 `@deepseek-ai/*` workspace 报 `Worker pnpm#N exited with code 1`（未定位）；连接器/IM 改用 npm 安装到 profile + 手写 bundles 列表，已真机激活。
