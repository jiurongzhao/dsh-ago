# Android 原生扩展构建（node-addon-require-builtin）

DSH 在 Android（bionic node v26.14.0，NODE_MODULE_VERSION 147）上加载
`node-addon-require-builtin` 的 N-API 原生扩展 `require_builtin.node`。
本仓库用 GitHub Actions 交叉编译该扩展，产物为 **静态 libc++** 的
bionic/arm64 `.node`（不依赖运行时 `libc++_shared.so`）。

## 用法

手动触发：Actions → **Build DSH Android Addons** → **Run workflow**，输入参数：

| 输入 | 默认值 | 说明 |
|------|--------|------|
| `narb_ref` | `a58d3599a2e5` | NARB 源码提交/标签/分支 |
| `narb_repo` | `https://github.com/deepseek-ai/dsh-node-addon-require-builtin.git` | NARB 仓库 |
| `node_version` | `26.14.0` | 仅取 node 公开头文件 |
| `node_addon_api_version` | `8.9.0` | node-addon-api 版本（须 >= 8.9.0）|
| `android_api` | `28` | Android API 级别 |
| `ndk_url` | dl.google.com 主源 | NDK r27c zip |

构建成功后下载 artifact `dsh-android-addons-require-builtin`。

## 产物布局

```
dist/
├── build-info.txt                     # 版本/链接方式/sha256
├── prebuilt/android-arm64/require_builtin.node
└── node_modules/node-addon-require-builtin/
    └── build/napi/napi-v9-android-arm64/require_builtin.node   # 主接线路径
```

## 正确接线路径（关键）

loader（v0.1.10）在 Android 上依次查找：
1. 可选包 `node-addon-require-builtin-android-arm64` 的 `prebuilt/android-arm64-napi-v9.node`；
2. 本地构建 `node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node`。

报错 `No usable native binding found for node-addon-require-builtin-android-arm64` 通常意味着
以上两处都缺失。**必须**把 artifact 里的 `require_builtin.node` 放到
`<vendor>/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/`，
而不是仅放进 `server/prebuilt/`（该目录是 DSH 的自有约定，loader 不直接读取）。

## 关键决策：静态 libc++

历史产物（`server/prebuilt/android-arm64/require_builtin.node`）动态链接
`libc++_shared.so`，NEEDED 含 `libc++_shared.so`。node-pty 的 android 绑定正是因
Termux 侧 `libc++_shared.so` 版本与编译时不一致而加载失败。为避免同类问题，
本构建用 `-lc++_static -lc++abi -lunwind` + `--exclude-libs` 静态链接 libc++，
最终 NEEDED 仅 `libc.so / libm.so / libdl.so`，无 `libc++_shared.so` 运行时依赖。

## 版本差异注意（0.1.9 vs 0.1.10）

- npm `node-addon-require-builtin` 0.1.9 与 0.1.10 功能基本一致，但 0.1.10 导出的
  是 `getBindingInfo`（不是 `getNativeBindingInfo`）+ `requireBuiltin` / `isAllowedInternalId`。
- 本机（aarch64 glibc）无法运行 x64 glibc prebuilt 做逐字节 parity 验证；
  上线前请在真机对 0.1.10 包 smoke-test `getBindingInfo()`。
- `buildAbiTag`: NAPI → `napi-v9`；nodeabi → `node-v147`。backend `auto` 会先试
  nodeabi 再回退 napi，因此仅构建 **napi-v9** 已足够，nodeabi 可选、未验证。
