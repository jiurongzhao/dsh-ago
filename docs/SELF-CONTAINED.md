# SELF-CONTAINED：APK 自带运行时（targetSdk 28 + bionic node）

> 状态：**已真机端到端打通（「装完即用」达成）**。此前的上游阻断点（`node-addon-require-builtin`
> 缺 android/bionic 预编译）已通过把 `require_builtin.node` 补进
> `vendor-current/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/`
> 解决；另修复了首启误判（`pgrep -f 'start.js'` 会匹配到自身 su/sh 包装进程，见文末）。
> 真·首启「解压 → bionic node 启动 → 8080 303 → WebView 首绘」全链路已真实通过。
> 详见文末「真机验证」。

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

## 6. 阻断点（已解决）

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

**解决方式（已真机验证）**：把 `require_builtin.node` 放进
`vendor-current/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/`，
使 `process.platform='android'` 时的 `local-build` 回退路径能命中（见第 8 节）。
`runtime.tar.gz` 条目数由 71429 → 71433（新增该原生模块及 build 目录）。

---

## 7. 结论与建议

1. **bionic node 自包含的「node 层」已通**：targetSdk 28、`bin/lib/etc` 打包、无 root
   ProcessBuilder exec、`node -v`、`start.js` 反代 8080 全部真实可跑。
2. **dsh 0.2.3-alpha.4 已在 bionic node 上启动成功**：`require_builtin.node` 的
   android-arm64 本地构建已随包放置，`host preparation` 不再抛原生扩展缺失（见第 8 节）。
3. 落地自包含已走通「补 android-arm64 原生构建」路线，无需退回 glibc。
4. 本仓库已完成的 targetSdk 28 + bionic 打包 + 无 root exec 代码是上述路径的前置，保留即可。

---

## 8. 最终结果（已真机实测）

- **APK 大小**：317 MB（332,132,976 字节）
- **badging**：`sdkVersion:'28'`（minSdk）、`targetSdkVersion:'28'`、`versionName='0.1.0'`
- **runtime.tar.gz**：316 MB，**71433 条目**（含 android-arm64 `require_builtin.node`）

### 8.1 首启误判修复（根因 + 判据）

> 首启曾出现「无解压日志 + 反复 `[init] start.js 已在运行，跳过启动` + WebView 首绘」。
> 两层根因，已一并修复：

1. **`pgrep -f 'start.js'` 自匹配（代码根因）**：`RootNodeLauncher.isRunning()` 原用
   `su -c "pgrep -f 'start.js'"` 判活。该命令经 `su` 执行时，su/sh 包装进程自身的 cmdline
   里就含字符串 `start.js`，`pgrep` 会匹配到包装进程，于是**无 node 运行时也永远返回非空**
   → 误判「已在运行」→ root 路径永远不启动。真机复现（清掉 node 后）：
   ```
   $ tsu -c "pgrep -f 'start.js'"     # 无 node 运行
   6062 6063                            # ← 匹配到 su/sh 包装进程自身
   ```
2. **遗留孤儿 node + 秒开快路径（环境根因）**：无 root 路径的 node 是 App 子进程，
   `am force-stop` 只杀 App、node 被 init 收养继续服务 8080；`InitActivity` 的 50ms 探测
   发现 8080 已就绪就直接进 WebView，跳过 `FirstRunInitializer`（不解压）。所以「清空
   files/runtime 后仍直接秒开」其实是旧 node 在服务。

**判据修复（`RootNodeLauncher.kt`）**：弃用 `pgrep -f`，改为
**pid 文件 + `/proc/<pid>/cmdline` 校验（须同时含 `node` 与 `start.js`）+ 8080 TCP 回退**：
- root 路径写 `/data/local/tmp/dsh-ago/dsh.pid`（`echo $!`）；
- 无 root 路径写 `filesDir/dsh.pid`（反射 `Process.pid` 字段，API 28 无 `Process.pid()`）；
- `isRunning()` 校验 pid 文件的进程 cmdline，失效回退 8080 探测。

### 8.2 真·首启端到端（清空 runtime + .initialized + kill 旧 node 后冷启）

logcat 真实片段（`am start -W -n com.dshago/.InitActivity`）：

```
[warm] 8080 未就绪（21ms），走完整初始化
[init] FirstRunInitializer 开始，version=0.1.0
[init] 解压 assets/runtime.tar.gz → filesDir/runtime
[init] tar.gz 解压中… 2000 / 4000 / … / 70000 个条目
[init] tar.gz 解压完成，71433 个文件
[init] root 同步：ok=false              ← 无 magisk su 授权，正确回退无 root
[init] 无 root 已 exec node，日志 → /data/user/0/com.dshago/files/dsh.log
[init] 启动尝试：started=true
[init] 已写标记 .initialized=0.1.0
[init] 服务就绪：http://127.0.0.1:8080/
[init] 就绪，进入 WebView
[warm] WebView onPageCommitVisible（328ms）
```

- **解压**：✅ 71433 个文件（gzip inflate 约 5.3s：21:49:05.762 → 21:49:11.037）
- **node 启动**：✅ 无 root `ProcessBuilder` exec bionic `bin/node`；`ps -A` 显示
  `node-MainThread` 父子进程（node parent + dsh 子进程）
- **8080 返回码**：`303`（`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/`）
  —— 反代就绪、`set-cookie: dsh-auth-…` 注入鉴权 token，非 5xx
- **dsh 完整启动**：✅ dsh.log 无 `require_builtin` 报错，出现
  `[start] 已捕获 dsh 鉴权 token` + `dsh web: http://127.0.0.1:7070/?token=…`
- **WebView 首绘**：✅ `[warm] WebView onPageCommitVisible（328ms）`
- **监控自愈**：✅ `kill` 掉 node 后，`DshServerService` 监控线程在下一周期（≤5s）自动
  `无 root 已 exec node` 重新拉起，pid 文件同步更新

### 8.3 结论

- **「装完即用」达成**：真·首启（清空 runtime + 标记后冷启）自动完成解压 → 启动 →
  8080 就绪 → WebView 渲染 DSH，全程无需手动命令。
- 未验证项：root 路径（`/data/local/tmp/dsh-ago` + su nohup）本次无 magisk su 授权
  （`hasRoot()=false`）未实走；但其用同一 bionic `bin/node` + 同一 `start.js`，且判据已
  改为 pid 文件 + `/proc` 校验（root 路径 `launchRoot` 同样修复）。
- 其他 glibc 原生模块（sharp/sherpa-onnx/koffi/node-pty/libreoffice-kit/node-addon-system）
  在 bionic 下触发时的行为（不阻断启动，但对应功能会失败）。
