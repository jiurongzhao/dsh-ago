# 启动性能实测与取舍（2026-12-12）

> 设备：云手机 Android 10 / arm64，App uid 运行，targetSdk 28，无 root。

## 实测数据

| 场景 | 耗时 | 说明 |
|---|---|---|
| 冷启解压 runtime（182 MB → ~600 MB，20938 条目） | **1570–1601 ms** | zstd 原生解码 |
| 冷启解压 linux payload（4.6 MB） | 与 runtime 并发时刷屏 EACCES | 已修：串行 + 原子换入 |
| 热启 | **~0 ms** | `.initialized` 版本标记一致，跳过解压 |
| 首次安装 APK | 180 MB（bundled）/ **5.6 MB**（download 模式） | download 模式 APK 只含清单 |

## 已修的问题（都在真机上复现过）

1. **三处并发 `LinuxEnvironment.ensure()`**（onCreate / onResume / MainActivity），
   每处都 `deleteRecursively()` 再解压 → 互删、满屏 `EACCES`、marker 写不上 →
   每次启动都重解压。现在锁内双检 + 解压到 `linux.next` 再原子换入，且延后到启动完成之后。
2. **8080 探测只看端口通不通** → 被别的 App 占用时误判「start.js 已在运行」，
   跳过启动后干等 20 s 健康检查。现在要求响应带 `__DSH_BOOT__`。
3. **首次安装健康检查失败会把唯一 runtime 改名 `runtime.bad`** → App 变成无 runtime，
   下次又重解压。现在没有 prev 时跳过回滚。
4. **健康检查固定等 20 s** → 改成 node 子进程一退出就立刻判失败。

## runtime 下载模式（OBB 思路的侧载版）

CI 新增 `runtime_mode=download`：APK 5.6 MB，assets 只有 `runtime-source.json`
（url + sha256），首启下载、校验后解压。

**实测问题**：本机到 GitHub 的下载约 20 KB/s（90 s 只下了 1.8 MB），182 MB 要两小时。
所以这个模式只适合「有国内 CDN / 镜像」的场景；默认仍是 bundled（本地解压 1.6 s 更快）。

## node 放进 jniLibs：可用（按官方建议改 soname）

第一版失败：`PackageManager` 只解压 `lib*.so`，`libz.so.1` / `libcrypto.so.3` 被丢弃；
只做 `patchelf --replace-needed` 还会被 linker 拒绝
（`cannot find "libcrypto.so" from verneed[1] in DT_NEEDED list`）。

按 DSH 官方网页版给出的做法改完即通过：

1. 版本号并进主名：`libcrypto.so.3` → `libcrypto_3.so`（符合 `lib*.so`，AGP/安装器不会丢）；
2. 对被改名的库执行 `patchelf --set-soname 新名`；
3. 对 node 与所有依赖库执行 `patchelf --replace-needed 旧名 新名`；
4. 统一 `patchelf --set-rpath '$ORIGIN'`。

真机验证：安装后 `nativeLibraryDir` 有 11 个库，直接执行
`libnode.so --version` → **v26.14.0**。`readelf -V` 确认 `.gnu.version_r`
的 File 名也同步成了新名。

代价：APK 从 5.6 MB（纯下载模式）涨到 113 MB，因为 node(48 MB)+icudata(32 MB)
等库改为 STORED 放进 `lib/`。想两头兼顾只能后续把 runtime 里的 node/lib 去掉。


## 首启下载的实测链路（2026-12-12）

各来源从这台云手机实测的速度：

| 来源 | 速度 | 182 MB 耗时 |
|---|---|---|
| github.com 直连 | ~20 KB/s | 2.5 小时 |
| ghfast.top 代理 | ~67 KB/s | 45 分钟 |
| **自建 SWAS 镜像（39.106.131.12:80）** | **~3.0 MB/s** | **约 60 秒** |

做法：让云服务器（同一台 frps，cn-beijing）去 GitHub 拉（服务器侧 3.77 MB/s），
再用 `python3 -m http.server 80` 静态托管（80 端口本来就在防火墙白名单里）；
CI 用 `runtime_url` 输入把地址写进 `runtime-source.json`。

首启实测（download 模式 + jniLibs）：

- 下载 182 MB：60 s（sha256 校验通过）
- 解压：~10 s，且**跳过 `bin/node` 与 `lib/`**（已在 jniLibs）——解压后 runtime 594 MB，
  比不跳过少写 ~96 MB
- node 启动失败：`EADDRINUSE 127.0.0.1:8080`（本机 8080 被 Cortex 终端占用，环境冲突）
- 快速失败生效：node 退出后 **1 s** 判定失败，不再等 20 s

> 注意：服务器上现在是临时的 `python3 -m http.server`（无 TLS、单线程）。
> 长期应换 nginx 或对象存储 + CDN；`runtime_url` 已经是可配置项，换地址不用改代码。

## 端口不再写死（2026-12-12 真机跑通）

真机上 8080 与 7070 都被主实例（Cortex 里的 dsh）占着，App 原来直接 EADDRINUSE 起不来。
现在两层端口都能交给系统分配：

- 反代：`--proxy-port 0`，或 `DSHAGO_PORT_AUTO=1` 时 8080 占用自动改绑；
- 上游 dsh：`--port 0`，dsh 会把实际端口打印在 `dsh web: http://127.0.0.1:<port>/?token=…`，
  `start.js` 解析回填（握手 / HTTP 转发 / WS / metrics 全部跟随）。
- 实际端口写入 `<DSH_STATE>/proxy-port.json`，App 的 `ProxyPort` 读它拼 URL 与健康检查。

真机实测（同一台机器，主实例仍占着 7070/8080）：

```
[start] 端口 8080 被占用，改为系统分配端口重试
反向代理已监听 http://127.0.0.1:43261
[start] 上游 dsh 实际端口：36593
[init] 新 runtime 健康检查通过（20000ms 内 43261 端口就绪）
[init] 就绪，进入 WebView
```

APK 三处联动改动：`RootNodeLauncher` 传 `--port 0`、`ProxyPort` 发现端口、
`RuntimeUpdater.bind(ctx)` 让更新健康检查也用发现端口。

## 实测：官方建议的「bundle 化」对 DSH 不成立（2026-12-12）

按官方网页版方案 C 试了一遍（esbuild 单文件 bundle）：

```
esbuild @deepseek-ai/dsh/lib/bin.js --bundle --platform=node --format=esm \
  --target=node22 --external:'*.node'
→ 产物 2.9 MB 单文件（原来 370 个包）
```

产物能启动，但立刻失败在两处：

1. **运行时按包名解析 profile bundle**：
   `dsh: cannot resolve profile bundle "@deepseek-ai/dsh-base" from the dsh installation`。
   DSH 不是「一个入口 import 完」，而是启动时按名字去 `node_modules` 找
   `@deepseek-ai/dsh-base` / `dsh-web-app` 等包再加载。
2. **包里有非 JS 资产**：`cordis.patch.yml`、`presets/*.patch.yml`、`locale/*.json`、
   `src/*` 这些是通过包路径直接读文件的，bundle 无法替代。

结论：只要 DSH 仍走「按包名解析 + 读包内资产」，单文件 bundle 就需要同时提供
桩包/资产目录，收益接近为零。这与仓库里 `BORROW-100-STATUS.md` #3 的 ⛔ 一致，
现在多了一条可复现的证据。

真正的瓶颈也不在解压：zstd 解压 1.4 s，而下载 184 MB 用了 61 s。
所以优化方向是「更小的下载」或「更好的镜像」，而不是 bundle。

### 这个结论在 CI 里可复现

新增 `.github/workflows/bundle-probe.yml`（workflow_dispatch，只产诊断）：
下载 runtime → esbuild 打单文件 → 真跑一次 → 上传日志。实测输出：

```
-rw-r--r-- 2.9M bin.mjs
dsh: skipping profile bundle "@deepseek-ai/dsh-base": cannot resolve … from the dsh installation
dsh: skipping profile bundle "@deepseek-ai/dsh-web-app": cannot resolve …
dsh: fatal uncaught exception: Cannot find module 'node-addon-require-builtin'
```

即：官方的 esbuild 配置（`.node` loader + `external: ['*.node']`）是必要条件，
但不是充分条件——DSH 的插件/profile 是**运行时按包名解析并读包内 yml/json 资产**的，
单文件 bundle 必须额外提供桩包与资产目录，收益接近为零。

## slim runtime（去掉 bin/node 与 lib/）真机结果

打包方式：从完整 runtime 里剔除 `bin/node`、`lib/`（APK 的 `lib/<abi>/` 已由 jniLibs 提供），
重新 zstd 压缩后托管到自建镜像。

| 指标 | 完整包 | slim 包 |
|---|---|---|
| 下载体积 | 184.0 MB | **152.4 MB** |
| 下载耗时（3 MB/s） | 61 s | **51 s** |
| 解压 | 1.4 s | 1.3 s |
| 解压后磁盘 | 594 MB（已跳过 node/lib） | 594 MB |
| 首启到 WebView | ~63 s | **~60 s** |

CI 现在固定用「完整 runtime」给 jniLibs 提供 node/依赖库，再按 `runtime_url`
单独下载目标文件算 sha256 写清单——这样 slim 包和 bundled 模式可以混用。

真机链路（2026-12-12 20:59）：

```
[init] runtime 下载完成：152381715 字节（sha256=dc0c0ca0…）
[init] 解压完成：…/runtime.next
[init] 新 runtime 健康检查通过（20000ms 内 33955 端口就绪）
[init] 服务就绪
[init] 就绪，进入 WebView
```

## 关于「镜像不能长期维护」

自建镜像（SWAS 上 `39.106.131.12:80`）只是**分发热点，不是服务依赖**，处理方式：

1. **清单支持多来源 + 各自 sha256 回退**：
   ```json
   {"sources":[
     {"url":"http://39.106.131.12/runtime-slim.tar.zst","sha256":"<slim>"},
     {"url":"https://github.com/.../runtime.tar.zst","sha256":"<full>"}
   ]}
   ```
   App 按顺序尝试，任一成功即用；镜像下线只会退化成 GitHub 直连（慢但可用）。
2. **装卸脚本化**：`scripts/mirror-setup.sh` / `scripts/mirror-teardown.sh`，
   一条命令装、一条命令拆（会恢复原 nginx 配置、删掉 /var/www/dshago）。
3. **默认仍是 bundled**：CI 不传 `runtime_url` 时 APK 自带 runtime，完全不依赖任何服务器。
   镜像只在「想压小安装包且网络好」的场景下用。

长期更合适的宿主是对象存储 + CDN（OSS/CDN），成本按流量计、无需运维；
`runtime_url` 是普通输入，换宿主不用改代码。


## nginx 镜像 + 多来源回退 真机验证（2026-12-12 21:14）

- 服务器：`dnf install nginx`，配置 `/var/www/dshago` 静态托管（80 端口，已备份原配置）
- 手机侧实测：~3 MB/s，与之前的 `python -m http.server` 持平（瓶颈在带宽）
- 清单已带双来源（镜像 slim + GitHub 完整，各带自己的 sha256）
- 首启：下载 152 MB / 52 s → 解压 1.3 s → 健康检查通过 → WebView（系统分配端口 46573）


## 更新页链路与 token 轮换（2026-12-12 真机，API 等价驱动）

用 root 读控制面 token 后直接驱动 App 的更新接口（与页面点击同一条代码路径）：

| 步骤 | 结果 |
|---|---|
| 页面取 bridge（无票据） | 401 |
| 页面取 bridge（带 `X-Dshago-Ctrl`） | 200，返回 `{port,token,unix}` |
| `/__dshago/ctl/status`（经抽象 socket） | 200 |
| `POST /check` | 202 |
| 后续 `/status` | `stage=检查失败`，`运行环境检查失败：清单拉取失败 HTTP 404（gitee.com/REPLACE_ME/...）` |
| `POST /v1/token/rotate` | 200；旧 token 401、新 token 200 |

结论：更新链路本身是通的，`/check` 失败是 P0-2 的清单地址仍是占位符
（`REPLACE_ME`），不是链路问题。


## 发布链可信化（P0-2 第一刀，2026-12-12）

- `runtime/manifest.json` 换成真实清单（指向镜像的 slim 包 + sha256 + size），
  同目录提交 `manifest.json.sig`；镜像上同样一份。
- 签名：ECDSA P-256 / SHA-256，签名对象是**清单原始字节**（避免 canonical JSON 差异）。
  发布侧用 `scripts/sign-runtime-manifest.sh`，私钥不入库。
- App：`ManifestVerifier` 内置公钥（SPKI base64），`fetchManifest` 先验签再解析，失败即拒；
  默认来源列表「镜像 → GitHub raw」，逐个尝试。
- 真机结果：`POST /check` → 202 → `stage=检查完成`、`runtimeUpdateAvailable=true`、`error=null`；
  内核清单未配置时降级为 `检查完成（内核清单未配置）`，不再整体失败。
- 负向验证（JVM 同算法）：`genuine=true / tampered=false / no-sig=false / bad-sig=false`。
