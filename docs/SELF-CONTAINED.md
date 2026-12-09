# SELF-CONTAINED：APK 自带运行时（targetSdk 28 + bionic node）

> 状态：**代码集成已完成，但真机验证发现一个上游阻断点** —— dsh 0.2.3-alpha.4 的插件加载器
> 依赖原生 N-API 扩展 `node-addon-require-builtin`，它只发布了 glibc/musl/darwin/win32 预编译，
> **没有 android/bionic 版本**，因此 bionic node 能 `node -v`、能跑 `server/start.js`、反代也能
> 绑定 8080，但 dsh 子进程在 `host preparation` 阶段必然抛
> `No usable native binding found for node-addon-require-builtin-android-arm64` 并退出。
> 详见文末「真机验证」与「未验证项 / 阻断点」。

---

## 1. 目标与架构

不再依赖 Cortex Terminal 的 glibc node（`/opt/node26`）。APK 内只带一套 **bionic node 运行时**：

```
runtime.tar.gz（app/src/main/assets/runtime.tar.gz，单文件零损失）
├── bin/node            ← Termux node 26.14.0（aarch64，/system/bin/linker64）
│                         RUNPATH 已重定位为 $ORIGIN/../lib
├── lib/*.so            ← node 依赖全部 .so（libicu/libz/libcares/libssl/libcrypto/…）
│                         RUNPATH=$ORIGIN；符号链接保留
├── etc/tls/cert.pem    ← CA 证书（SSL_CERT_FILE）
├── etc/resolv.conf     ← c-ares 的 dns.resolve*() 用
├── etc/hosts
├── server/             ← start.js + node_modules（http-proxy/ws/…，纯 JS）
├── vendor-current/     ← dsh 0.2.3-alpha.4 + 全量 node_modules
├── container-bootstrap.sh / scripts/container-run.sh  ← 遗留容器兜底（已弃用）
```

启动两条路径（`RootNodeLauncher.launch`）：

| 路径 | 条件 | 机制 | 目录 | node |
|---|---|---|---|---|
| root | `su -c id` 成功 | `su + nohup ./bin/node server/start.js` | `/data/local/tmp/dsh-ago` | bionic `bin/node` |
| 无 root | 无 su | `ProcessBuilder(filesDir/runtime/bin/node, server/start.js, …)` | `filesDir/runtime` | bionic `bin/node` |

无 root 路径的 env（`RootNodeLauncher.launchNoRoot`）：

```
DSH_VENDOR    = filesDir/runtime/vendor-current/node_modules/@deepseek-ai/dsh
DSH_ROOT      = filesDir/runtime
DSH_STATE     = filesDir/runtime
DSH_HOME      = filesDir/runtime/.dsh
HOME          = filesDir/runtime
TMPDIR        = filesDir/runtime/tmp
SSL_CERT_FILE = filesDir/runtime/etc/tls/cert.pem   （若存在）
```

输出统一重定向到 `filesDir/dsh.log`（无 root）或 `$DIR/dsh.log`（root）。

---

## 2. 为什么 targetSdk 必须 ≤ 28

Android 10+ 的 W^X 策略禁止 `untrusted_app`（targetSdk ≥ 29）从 App 数据目录
（`/data/data/<pkg>/`）exec；targetSdk ≤ 28 的 App 落入 `untrusted_app_27` SELinux 域，
保留对 `app_data_file` 的 `execute` 权限。这是 bionic node 能从 `filesDir` 直接 exec 的前提。

**代价**：
- 放弃 targetSdk 34 的新行为（分区存储默认强制、QUERY_ALL_PACKAGES 过滤收紧、FGS 类型强制等）。
- `ActivityView`（API 29+）在 API 28 设备不可用；`MainActivity` 已有 `SDK_INT >= Q` 分支自动降级系统 WebView。
- `minSdk` 同步降到 28（声明层面；本机为 API 29，不受影响）。

改动点：
- `app/build.gradle.kts`：`minSdk 29 → 28`、`targetSdk 34 → 28`
- `scripts/manual-build.sh`：aapt2 link `--min-sdk-version 28 --target-sdk-version 28`
- `AndroidManifest.xml` 本就不声明 targetSdk（由 aapt2 link 参数决定），无需改

---

## 3. bionic node 依赖清单（lib/）

`scripts/fetch-bionic-node.sh` 从 Termux 官方源拉取 node 26.14.0 及依赖，重定位 RUNPATH：

| 包 | 版本 | 产物 |
|---|---|---|
| nodejs | 26.14.0 | `bin/node`（sha256 `b2446407…`）|
| libc++ | 30 | `lib/libc++_shared.so`（无 RUNPATH）|
| openssl | 1:3.6.5 | `lib/libssl.so.3`、`lib/libcrypto.so.3`、`engines-3/`、`ossl-modules/` |
| c-ares | 1.34.9 | `lib/libcares.so` |
| libicu | 79.1 | `lib/libicui18n.so.79`、`libicuuc.so.79`、`libicudata.so.79` 等 |
| libsqlite | 3.54.1-2 | `lib/libsqlite3.so` |
| zlib | 1.4 | `lib/libz.so.1` |
| libffi | 3.8.3 | `lib/libffi.so` |
| ca-certificates | 1:2026.12.03 | `etc/tls/cert.pem` |
| resolv-conf | 1.3-1 | `etc/resolv.conf`、`etc/hosts` |

关键点：本机 bionic 链接器**不采纳 `LD_LIBRARY_PATH`**，只采纳 ELF 内 `DT_RUNPATH`。因此
不能「node 放顶层 + LD_LIBRARY_PATH 指 lib」，必须保持 `bin/node`（`$ORIGIN/../lib`）+ `lib/`
的相对布局，这也是 `pack-runtime.sh` 把 `bin/ lib/ etc/` 整目录打进 tar 的原因。

---

## 4. 代码改动

| 文件 | 改动 |
|---|---|
| `app/build.gradle.kts` | minSdk/targetSdk → 28 |
| `scripts/manual-build.sh` | aapt2 link min/target → 28 |
| `scripts/pack-runtime.sh` | 默认 `--with-node` 指向 bionic；自动识别 bionic 布局，把 `bin/lib/etc` 一起打包；保留 glibc 裸二进制兼容路径 |
| `app/.../RootNodeLauncher.kt` | 新增 `launch()`（root + no-root）、`launchNoRoot()`（ProcessBuilder + env）、node 路径优先 `bin/node` 回退 `node` |
| `app/.../FirstRunInitializer.kt` | `RUNTIME_ENTRIES` 改为 `bin,lib,etc,server,vendor-current,…`；`startService()` 委托 `RootNodeLauncher.launch()`（无 root 不再走「复制命令/容器兜底」）|
| `app/.../RuntimeUpdater.kt` | `ENTRIES`、`verifyLayout`、`startNode`、`syncToRoot` 同步到 `bin/node` |

---

## 5. 真机验证（Android 10 / arm64，SELinux=Disabled，magisk + cortex 容器）

> 以下数字见文末，构建/安装/清空重跑/抓 logcat 全流程均真实执行。

### 5.1 打包
- `runtime.tar.gz`：**316.07 MB**（原始 1.01 GB，71429 条目，软链 34，零损失）
- bionic 体积：node 48.07 MB + lib 46.52 MB + etc 185 KB

### 5.2 构建与 badging
- APK：`/home/sfghhb/apkbuild/com.dshago.apk`，**317 MB**（332,079,728 字节）
- `aapt2 dump badging`：`sdkVersion:'28'`、`targetSdkVersion:'28'`、`versionName='0.1.0'`

### 5.3 bionic node 单独验证（真实输出）

把 bionic node 复制到真实设备路径（**不能**放 cortex proot 的 `/home/sfghhb`，否则 proot 的
glibc hook 会把 bionic 解释器解析成 glibc `libc.so` 报 `invalid ELF header`）：

```
$ tsu -c "/data/local/tmp/bn-test/bin/node -v"
v26.14.0
```

bionic node 直接跑 `server/start.js`（真实路径）：
- 反代成功 `反向代理已监听 http://127.0.0.1:8080`
- 随后 dsh 子进程 `host preparation failed`（阻断点，见下）

---

## 6. 阻断点（如实记录）

```
dsh: fatal uncaught exception: Error: dsh: host preparation failed:
  No usable native binding found for node-addon-require-builtin-android-arm64 (auto)
    at boot (.../@deepseek-ai/dsh-app-boot/lib/index.js:12485:9)
    at async runProfile (.../@deepseek-ai/dsh/lib/profile-boot-CNviJeja.js:315:15)
  [cause]: Error: No usable native binding found for node-addon-require-builtin-android-arm64 (auto)
    at loadEntry (.../node-addon-native-custom-loader/lib/index.js:554:11)
    at createEntryApi (.../node-addon-native-custom-loader/lib/index.js:567:20)
    at Object.<anonymous> (.../node-addon-require-builtin/lib/index.js:11:13)
    ... → @deepseek-ai/cordis-plugin-loader/lib/index.js
```

根因：
- dsh 的 `cordis-plugin-loader` → `node-addon-require-builtin` 是 **N-API 原生扩展**，在
  `dsh-app-boot` 的 `host preparation` 阶段**必被 require**（无纯 JS 回退，`createEntryApi`
  直接 `loadEntry()` 无 try/catch）。
- 该扩展的 optionalDependencies 只有 `-linux-arm64-gnu` / `-linux-*-musl` / `-darwin-*` /
  `-win32-*`，**没有 `-android-arm64`**。bionic node 下 `process.platform='android'`，
  于是找不到可选包、也找不到 `build/*-android-arm64/*.node` 本地构建。
- 即便把 glibc 版 `require_builtin.node` 塞给它，glibc 二进制在 bionic node 下也无法加载
  （NEEDED `libc.so.6`/`ld-linux-aarch64.so.1`）。

连带：vendor 里还有 `@img/sharp`、`sherpa-onnx`、`@koromix/koffi`、`node-addon-system`、
`libreoffice-kit`、`node-pty` 等 glibc 原生模块（供图像/STT/office/native 命令等可选功能），
同样无 bionic 版。它们不影响启动，但一旦对应插件被触发会在 bionic 下失败。

---

## 7. 结论与建议

1. **bionic node 自包含的「node 层」已通**：targetSdk 28、`bin/lib/etc` 打包、无 root
   ProcessBuilder exec、`node -v`、`start.js` 反代 8080 全部真实可跑。
2. **dsh 0.2.3-alpha.4 无法在 bionic node 上启动**：缺 `node-addon-require-builtin` 的
   android-arm64 构建，这是上游依赖缺口，不是本仓库能绕过的。
3. 落地自包含有两条路（二选一）：
   - **补 android-arm64 原生构建**：给 `node-addon-require-builtin`（可能还要 `node-addon-system`
     等）出 `android-arm64` N-API 预编译（需 NDK 构建机）。
   - **退回 glibc + root + /data/local/tmp**（现状可用路径，仍依赖 Cortex 容器里的 glibc node）。
4. 本仓库已完成的 targetSdk 28 + bionic 打包 + 无 root exec 代码是上述任一路径的前置，保留即可。

---

## 8. 最终结果（已真机实测）

- **APK 大小**：317 MB（332,079,728 字节）
- **badging**：`sdkVersion:'28'`（minSdk）、`targetSdkVersion:'28'`、`versionName='0.1.0'`
- **首启自动 exec**：✅ 成功（无 root 路径）。logcat 关键片段：
  ```
  [init] tar.gz 解压完成，71429 个文件
  [init] root 同步：ok=false              ← 本次安装无 magisk su 授权，正确回退无 root
  [init] 无 root 已 exec node，日志 → /data/user/0/com.dshago/files/dsh.log
  [init] 启动尝试：root=false ok=true
  [init] 已写标记 .initialized=0.1.0
  ```
  这证明 **targetSdk 28 豁免了 exec-from-data 限制**：bionic `bin/node` 从
  `filesDir/runtime` 直接被 ProcessBuilder exec（app uid 10102），且 `bin/node` 权限 755。
- **node 是否起来**：✅ 起来过。`ps -A` 显示 `28211 node-MainThread`；dsh.log 开头
  `反向代理已监听 http://127.0.0.1:8080`、`[update-check] node v26.14.0`。
- **8080 返回码**：`000`（connection refused）——反代绑定 8080 后，dsh 子进程因原生扩展
  缺失崩溃（`DSH 子进程退出：code=1`），反代随即不再服务；父 node 进程残留（`node-MainThread`）。
- **dsh.log 阻断点**（与第 6 节一致）：
  ```
  dsh: fatal uncaught exception: Error: dsh: host preparation failed:
    No usable native binding found for node-addon-require-builtin-android-arm64 (auto)
    attempts:
      optional-package: node-addon-require-builtin-android-arm64 → MODULE_NOT_FOUND
      local-build: build/nodeabi/node-v147-android-arm64/require_builtin.node → MODULE_NOT_FOUND
      local-build: build/napi/napi-v9-android-arm64/require_builtin.node → MODULE_NOT_FOUND
  DSH 子进程退出：code=1 signal=null
  ```
- **未验证项**：
  - root 路径（`/data/local/tmp/dsh-ago` + su nohup）：本次安装无 magisk su 授权
    （`RootBootstrap.su("id")` 失败），未实际走通；但其用同一 bionic `bin/node` + 同一
    start.js，结果必与无 root 路径相同（同样卡在原生扩展）。
  - dsh 完整启动（受上游 `node-addon-require-builtin` android-arm64 缺失阻断，见第 6 节）。
  - 其他 glibc 原生模块（sharp/sherpa-onnx/koffi/node-pty/libreoffice-kit/node-addon-system）
    在 bionic 下触发时的行为（不阻断启动，但对应功能会失败）。
