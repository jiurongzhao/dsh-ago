# Android 原生扩展构建（node-addon-require-builtin）

DSH 0.3.0-rc.2 启动时 `@deepseek-ai/dsh-app-boot` 的 `internalModules()` 强制
`require("node-addon-require-builtin")`；npm 只发布 darwin / linux-gnu / linux-musl /
win32 预编译，**没有 Android arm64/bionic**。本仓库用 GitHub Actions + Android NDK
交叉编译该 N-API 扩展，供云手机 runtime 启动 0.3.0。

## 为什么必须自己编

- bionic node v26.14.0：`process.platform=android`、`arch=arm64`、`modules=147`、`napi=10`；
- 加载器 `node-addon-native-custom-loader` 依次找：
  1. optional 包 `node-addon-require-builtin-android-arm64`（npm 不存在）；
  2. 本地 `node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node`。
- 缺这个 `.node` → `Error: dsh: host preparation failed: No usable native binding found for node-addon-require-builtin-android-arm64`，启动失败（应用内更新会自动回滚）。

## 构建（workflow：`.github/workflows/build-dsh-android-addons.yml`）

- 触发：push 该 workflow 文件，或手动 `workflow_dispatch`；
- 环境：ubuntu-latest + Node 24 + Android NDK r27c（`nttld/setup-ndk`）；
- 源码：`deepseek-ai/dsh-node-addon-require-builtin`；
- 产物：`require-builtin-android-arm64` artifact，含
  `build/napi/napi-v9-android-arm64/require_builtin.node` + `build.log` + `readelf.txt`；
- 落位：把 `.node` 放进 runtime 的
  `vendor-current/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/`。

## 验证（真机 bionic node）

```sh
tsu -c "cd /data/user/0/com.dshago/files/runtime/vendor-current && \
  /data/user/0/com.dshago/files/runtime/bin/node -e \
  \"const m=require('node-addon-require-builtin'); \
    console.log(typeof m.requireBuiltin('internal/modules/cjs/loader'))\""
# → object
```

实测：`requireBuiltin('internal/modules/cjs/loader')` 返回 object；DSH 0.3.0 在云手机
健康启动、6 插件加载、控制膜 wrap 正常（记录见 `docs/DSH-030-UPGRADE.md`、`docs/NATIVE-DEPS-030.md`）。

## 其它原生依赖（详见 `docs/NATIVE-DEPS-030.md`）

| 包 | 状态 |
|---|---|
| `koffi` | vendor 升 **3.5.0** + `@koromix/koffi-android-arm64@3.5.0`，真机加载成功 |
| `node-pty` | 已用 NDK r27c 交叉编译 `pty.node`（静态 libc++，无 `libc++_shared`/`_Unwind_Resume` 依赖），见 `docs/NODE-PTY-ANDROID.md`；未放入前仍降级 pipe |
| `@deepseek-ai/node-addon-system` | SQLite 用；可降级 jsonl |
| `sharp` / `sherpa-onnx` | 无 Android 预编译 → 图片/本地语音降级 |
| 连接器 CLI | 飞书/Notion/腾讯文档/Linear 可用；企微/钉钉/腾讯会议缺 Android CLI 二进制 |

## 已知限制

- CI 产出的 `.node` 已验证可加载/可启动；后续 DSH 升级需按新 `node-addon-require-builtin` 版本重编。
- 工作流输入保持最小（无参数）；如需指定源码 ref/静态 libc++，可在 workflow 中扩展（未验证）。
