# 应用内更新 runtime（App 内升级 node/server/vendor）

> 状态：代码与脚本已落地并做了本机可行的真实验证；**真机端到端尚未跑过**（见文末「未验证项」）。
> 涉及文件：`runtime/manifest.json`、`app/src/main/java/com/dshago/RuntimeUpdater.kt`、
> `scripts/release-runtime.sh`、本文件。

## 1. 这个通道解决什么

首启通道（`FirstRunInitializer` + `TarGzExtractor`）把 APK assets 里的 `runtime.tar.gz` 解出来，
只能在「装新 APK」时更新 node / server / vendor。本通道让**同一个 APK** 也能换 runtime：

1. `RuntimeUpdater.check()` 拉仓库里的 `runtime/manifest.json`，和 `filesDir/runtime.version` 比版本；
2. `RuntimeUpdater.apply()` 下载 tar.gz → 校验 sha256 → 解压到新版本目录 → 关键文件校验 → 原子切换软链 → 重启 node；
3. 任一步失败都回到上一版并重启，App 不会因为更新失败起不来。

两条通道的边界：

| 通道 | 内容来源 | 触发 | 落点 |
| --- | --- | --- | --- |
| 首启/换 APK | APK assets `runtime.tar.gz` | `FirstRunInitializer`（InitActivity） | `filesDir/runtime`（首次是真实目录或软链） |
| **App 内更新** | Gitee release 附件（经 `manifest.json`） | `RuntimeUpdater`（设置页/初始化页按钮） | `filesDir/runtime-<版本>` + `filesDir/runtime` 软链 |
| 容器侧 vendor 更新 | 容器内 `scripts/update-vendor.sh` | 用户在容器里执行 | `/data/local/tmp/dsh-ago/vendor-current` |

⚠ 三者都会动 runtime/vendor，**不要同时跑**。App 内更新和首启在代码层用同一把进程内锁 + 同一个
`filesDir/.runtime.lock` 文件锁互斥（见 §7）。

## 2. 端到端流程

```
 check()                                     apply()
   │                                            │
   │ GET manifest.json（5s 超时，URL 可配）      │ ① 磁盘预检：需要 size + unpackedBytes + 10%（≈1.49GB）
   ├─ schema/minSdk/url/size/sha256 合法性      │ ② 下载（支持 Range 断点续传）→ runtime-download/<name>.part
   ├─ 和本地 runtime.version 比版本             │ ③ 校验 size + sha256（不一致 → 删除 part、报错，不动现有 runtime）
   └─ 返回「有新版本/已是最新/清单不合法」       │ ④ 解压到 runtime-<ver>/（先清理同名残留目录）
                                                │ ⑤ verifyLayout：node 可执行 + server/start.js +
                                                │    vendor-current/.../dsh/lib/bin.js 存在，
                                                │    且包内 `dsh version` == 清单 version
                                                │ ⑥ 原子切换 filesDir/runtime 软链（见 §6）
                                                │ ⑦ 同步 /data/local/tmp/dsh-ago（无 root 时的兜底路径）
                                                │ ⑧ 停 node → 起 node（7070/8080；自研 8081 PTY 已删除）
                                                │ ⑨ 10s 健康检查 GET http://127.0.0.1:8080/
                                                │      ├─ 通过 → pruneOldVersions(保留当前 + 上一版) → 完成
                                                │      └─ 失败 → 切回上一版 + 重启 → 返回失败原因
```

## 3. 清单格式（`runtime/manifest.json`）

由 `scripts/release-runtime.sh` 生成，**不要手改**（手改会和 tar.gz 的 sha256 对不上）。

| 字段 | 类型 | 用途 |
| --- | --- | --- |
| `schema` | int | 清单格式版本，当前必须为 1 |
| `channel` | string | 渠道标记（`stable`），App 侧只展示不参与判定 |
| `version` | string | runtime 版本，与包内 `dsh version` 必须一致；决定目录名 `runtime-<version>` |
| `minSdk` | int | 低于此 API 的设备拒绝应用（当前 29） |
| `url` | string | tar.gz 下载地址（Gitee release 附件），App 侧也允许用 SharedPreferences `runtime.manifest.url` 覆盖 |
| `size` | long | 字节数，下载完先比它 |
| `sha256` | string | 64 位十六进制；**必须校验通过才解压/切换** |
| `filename` | string | 落盘文件名（`runtime-<version>.tar.gz`） |
| `unpackedBytes` | long | 解压后体积，用于进度显示与磁盘预检 |
| `requiredFreeBytes` | long | 更新期需要的空闲空间 = `size + unpackedBytes + 10%` |
| `nodeVersion` | string | 发布时打包进包的 node 版本，便于排查 |
| `contents` | string[] | 包内关键路径清单（人读） |
| `generatedAt` | string | UTC 时间戳 |
| `distributed` | bool | 产物是否已上传到公开托管 |
| `manifestUrl` | string | 清单自身地址（人读/文档用） |
| `notes` | string[] | 人读说明，App 侧在更新对话框里余量显示 |

真实清单（2026-12-09 实测，节选）：

```json
{
  "schema": 1, "channel": "stable", "version": "0.2.3-alpha.4", "minSdk": 29,
  "url": "https://gitee.com/REPLACE_ME/dsh-ago/releases/download/runtime-0.2.3-alpha.4/runtime-0.2.3-alpha.4.tar.gz",
  "size": 345675170,
  "sha256": "2e639250e8a23afa8c5036d50db4875c667531085f094207067ee06ef779aee0",
  "filename": "runtime-0.2.3-alpha.4.tar.gz",
  "unpackedBytes": 1143122314,
  "requiredFreeBytes": 1603109715,
  "nodeVersion": "v26.14.0"
}
```

App 侧实际读取的键：`schema/version/minSdk/url/size/sha256/filename/unpackedBytes/requiredFreeBytes/notes`
（已用脚本核对：清单没有少给任何一个键）。

## 4. 发布流程

```bash
# 默认：打包 + 写清单 + 反查校验（约 70s，产物 ~330MB）
scripts/release-runtime.sh

# 复用已有 tar.gz，只重算 size/sha256 并刷新清单（不重新打包，几秒）
scripts/release-runtime.sh --reuse

# 单独校验一份产物与清单是否一致（发布/下载后自检都用它）
scripts/release-runtime.sh --verify runtime/dist/runtime-0.2.3-alpha.4.tar.gz

# 上传到 Gitee release（需要 GITEE_TOKEN；没有 token 会打印手动上传步骤并以 0 退出）
GITEE_TOKEN=<私人令牌> scripts/release-runtime.sh --upload

# 指定下载地址 / 仓库前缀 / 输出路径 / 不打包 node / 只看打包计划
scripts/release-runtime.sh --url <附件直链> --base-url https://gitee.com/<你>/dsh-ago
scripts/release-runtime.sh --out /tmp/rt.tar.gz --no-node --no-manifest --dry-run
```

脚本做什么：

1. 解析版本号（`vendor-current/.../dsh/package.json` 找不到时回退 `--version`）；
2. 打 staging：`node` + `server/{start.js,package.json,node_modules}` +
   `vendor-current`（软链解析成真实内容，保证 wait 后可用）+ `container-bootstrap.sh` + `scripts/container-run.sh`；
3. `tar -czf` 成 `runtime/dist/runtime-<ver>.tar.gz`；
4. 算 `size`/`sha256`/解压体积/node 版本，原子写 `runtime/manifest.json`（tmp + mv，python3 校验 JSON）；
5. **写完立刻反查**：重新读清单和 tar.gz 比对 size/sha256，不一致直接 exit 1；
6. 可选上传；没有 `GITEE_TOKEN` 或上传失败 → 打印手动上传步骤，exit 0（产物仍可用）。

Gitee 手动上传（无 token 时的正常路径）：

1. 打开 `https://gitee.com/<你>/dsh-ago/releases/new`，标签用 `runtime-<版本>`；
2. 把 `runtime/dist/runtime-<版本>.tar.gz` 作为附件上传；
3. 把附件直链写进清单的 `url`（或重跑 `--url <直链>`）；
4. 清单 `runtime/manifest.json` 与产物一起提交。

`tar` 内保留文件 mtime，所以**同样内容重建出来的 sha256 会变**（实测两次构建：
345,675,453/`f249a6f4…` 与 345,675,170/`2e6392…`，差异来自构建期间仓库被再次改动）。
因此发布流程的铁律是：**先跑脚本、后提交清单**，绝不手改 sha256。

## 5. App 侧接口

```kotlin
typealias RuntimeProgress = (stage: String, percent: Int) -> Unit

// 清单地址（默认取自常量，可被 SharedPreferences runtime.manifest.url 覆盖：灰度/内网镜像）
RuntimeUpdater.manifestUrl(ctx): String
RuntimeUpdater.setManifestUrl(ctx, url: String)

// 查询
RuntimeUpdater.check(ctx, url = manifestUrl(ctx)): CheckResult
//   CheckResult(ok, currentVersion, updateAvailable, manifest: RemoteManifest?, error: String?)
RuntimeUpdater.fetchManifest(url): RemoteManifest      // 抛异常表示清单不可用
RuntimeUpdater.parseManifest(text): RemoteManifest     // 纯解析（有断言覆盖）
RuntimeUpdater.localVersion(ctx): String               // 读 filesDir/runtime.version
RuntimeUpdater.describeUpdate(ctx, r): String          // 现成的一句话描述，可直接塞给 UI
RuntimeUpdater.freeBytes(ctx): Long
RuntimeUpdater.diskPrecheck(ctx, compressedBytes, unpackedBytes = 0, requiredFreeBytes = 0): DiskPrecheck

// 更新（阻塞，必须放后台线程；带进度回调）
RuntimeUpdater.apply(
    ctx,
    onProgress: RuntimeProgress = { _, _ -> },
    remote: RemoteManifest? = null,      // 传 null 时自己 check 一次
): ApplyResult
//   ApplyResult(ok, version: String?, rolledBack: Boolean, restartNeeded: Boolean, error: String?)

// 运行状态 / 与首启互斥
RuntimeUpdater.isServiceUp(): Boolean     // GET http://127.0.0.1:8080/ 返回 2xx/3xx
RuntimeUpdater.probe(): Int
RuntimeUpdater.withSharedLock(ctx) { ... }   // 拿不到锁返回 null（见 §7）
```

`InitActivity` / 设置页的接入片段（**未应用**：`InitActivity.kt` 不在本任务写入范围，留给你合入）：

```kotlin
// 1) 检查更新（例如「关于」页按钮，或首启完成后弹一次）
Thread {
    val r = RuntimeUpdater.check(this)
    runOnUiThread {
        when {
            !r.ok -> toast("检查更新失败：${r.error}")
            !r.updateAvailable -> toast(RuntimeUpdater.describeUpdate(this, r))
            else -> {
                val m = r.manifest!!
                AlertDialog.Builder(this)
                    .setTitle("发现新 runtime ${m.version}")
                    .setMessage(
                        "下载 ${RuntimeUpdater.humanSize(m.size)}，解压后约 " +
                            "${RuntimeUpdater.humanSize(m.unpackedBytes)}；\n" +
                            "更新期间需预留 ${RuntimeUpdater.humanSize(m.requiredFreeBytes)} 空间。"
                    )
                    .setPositiveButton("更新") { _, _ ->
                        Thread {
                            val res = RuntimeUpdater.apply(this) { stage, pct ->
                                runOnUiThread { progressBar.progress = pct; statusText.text = stage }
                            }
                            runOnUiThread {
                                toast(
                                    if (res.ok) {
                                        "已更新到 ${res.version}" + if (res.restartNeeded) "，请重启 App" else ""
                                    } else {
                                        "更新失败：${res.error}" + if (res.rolledBack) "（已回滚到上一版）" else ""
                                    }
                                )
                            }
                        }.start()
                    }
                    .setNegativeButton("以后", null)
                    .show()
            }
        }
    }
}.start()

// 2) 首启初始化前，让两条通道互斥（一行：把 init 包进共享锁）
RuntimeUpdater.withSharedLock(this) {
    FirstRunInitializer(this).run(this) { stage, pct -> /* 原回调 */ }
} ?: toast("另一个任务正在进行，请稍后再试")
```

注意 `apply()` 是**阻塞**调用（下载 + 解压 1GB，可能几分钟），必须在后台线程跑；
`apply()` 自己带进程内锁 + 文件锁，重复点击只会拿到「已有任务在进行」的失败结果，不会并发写。

更新完成后若 App 里的 WebView/前台服务还持有旧 runtime 的文件句柄，**建议直接
`restartActivity` 或提示用户重启 App**：node 已换新，但 Chromium/WebView 侧缓存可能仍指向旧目录。

## 6. 切换与回滚（原子性怎么保证的）

- 新版本解压到 `filesDir/runtime-<ver>`（和现有版本并存，`runtime` 不受影响）；
- 切换 `filesDir/runtime`：
  1. `runtime` 是软链 → 建 `runtime.switch.<rand>` 指向新版，再 `Files.move(ATOMIC_MOVE, REPLACE_EXISTING)` 覆盖；
  2. `runtime` 是真实目录（首次安装没走软链）→ 先改名为 `runtime-<旧版本>`，再建软链；
  3. 文件系统不支持原子 move → 两次 rename，期间写 `.runtime.switch` journal，
     下次启动 `recoverInterruptedSwitch()` 按 journal 把目录/软链补回一致状态；
- 启动新 node → 10s 内 `GET http://127.0.0.1:8080/` 有响应才算成功；
- 失败 → 把 `runtime` 切回上一版（`filesDir/runtime.previous`）并重启 node，返回失败原因；
- 成功后 `pruneOldVersions(ctx, keepPrevious = false)` 删掉**所有**非当前版本目录（含上一版，
  省下约 1GB；**绝不删** `runtime-download`、软链目标、非 `runtime-` 前缀目录）；
  想保留「更新后仍能回退」的保险，把 `apply()` 里三处 `keepPrevious = false` 改成 `true`
  （代价：常驻多占约 1GB）。当前回滚窗口 = 健康检查的 10s；更长期的回退手段是
  §7 的「重试初始化 / 换 APK 重新解压 assets」；
- 下载用的 `runtime-download/<name>.tar.gz` 约 330MB **不会被自动清理**（便于重试解压），
  空间紧张时可在设置页加一个「清理下载缓存」按钮调 `deleteTree(File(filesDir, "runtime-download"))`；
- 服务本来就没在跑（例如用户没开过）→ 跳过停/起/健康检查/回滚，只换目录并返回 `restartNeeded=true`。

## 7. 与首启的互斥（需要一行改动）

`RuntimeUpdater` 侧已经就绪：进程内 `ReentrantLock` + `filesDir/.runtime.lock` 文件锁（跨进程）。
但 `FirstRunInitializer` 的内部状态 `running` 是私有的、且本任务不允许改它的文件，所以
**首启侧目前还没有参与这把锁**。合入方式（一行）：

```kotlin
// InitActivity / FirstRunInitializer 调用点
RuntimeUpdater.withSharedLock(this) {
    FirstRunInitializer(this).run(this) { stage, pct -> /* 原回调 */ }
}
```

不做这行改动也不会立刻出问题（首次启动时 App 内更新按钮本来也不可用），但两个流程并发时
可能同时改 `filesDir/runtime`，**上线前建议合入**。

另外两条通道的状态标记是**两个不同的文件**，不会互相覆盖：

| 文件 | 谁写 | 含义 |
| --- | --- | --- |
| `filesDir/.initialized` | `FirstRunInitializer`（`MARKER_NAME`） | 内容 = **APK versionName**，表示「这个 APK 的首启流程跑过了」 |
| `filesDir/runtime.version` | `RuntimeUpdater`（`VERSION_FILE`） | 内容 = **runtime 版本**（清单里的 `version`），表示「当前 App 内更新的运行时版本」 |

由此带来一个**需要留意的优先级问题**（在 `FirstRunInitializer` 的写入范围内，本任务没改它）：

- `FirstRunInitializer.isInitialized()` 用「`.initialized` 内容 == 当前 APK versionName」判断，
  所以**每次换 APK（versionName 变化）都会重跑首启解压**，把内置 assets 的 runtime 重新解到
  `filesDir/runtime` —— 如果用户之前用 App 内更新升到了更新的 runtime，这一步会把它**覆盖回内置版本**（等于静默降级）。
- 建议改法（留给 `FirstRunInitializer` 的维护者）：解压前先取 `RuntimeUpdater.localVersion(ctx)`，
  若它非空且「本地 runtime 版本 != 内置版本」，就只校验/补缺（`RuntimeUpdater.verifyLayout`）而不是整包重建；
  或在 UI 上明确提示「换 APK 会回到内置运行环境」。
- 反过来，App 内更新**不会**碰 `.initialized`，所以不会让首启误判。

## 8. 磁盘与流量代价（真实数字）

| 项目 | 实测 |
| --- | --- |
| 下载量 | 345,675,170 B = 329.66 MB |
| 解压后 | 1,143,122,314 B = 1.06 GB |
| 更新期需要空闲 | 1,603,109,715 B = 1.49 GB（压缩包 + 解压产物 + 10%） |
| tar 条目数 | 71,366（普通文件 63,684 / 目录 7,670 / 软链 13） |
| 包内 node | v26.14.0（可执行位已恢复） |
| 同步到 `/data/local/tmp/dsh-ago` | **已停用**（2026-12-09：node 直接从私有 runtime exec，不再复制 1GB；见 KNOWN-LIMITS 12.3） |

所以：**设备剩余空间 < 1.5GB 时 `diskPrecheck` 会直接拒绝更新**（比解压到一半失败要好）。
下载流量按 330MB/次计。**更新只由用户点击触发**（见文末「触发方式」）；代码里没做网络类型限制，由用户在点击前自行判断 Wi-Fi/流量。

## 9. 与 `TarGzExtractor` 的接口

现状（2026-12-09 实读源码）：它的公开入口是

```kotlin
TarGzExtractor.extract(ctx: Context, assetPath: String, targetDir: String,
                       onProgress: ((Int, Long) -> Unit)? = null): Stats
```

**只能解 assets 里的 tar.gz**；App 内更新的 tar.gz 是磁盘文件（`filesDir/runtime-download/…`），
assets 只读塞不进去。所以 `RuntimeUpdater` 的做法是：

1. 先反射找 `com.dshago.TarGzExtractor` 里有没有「第一参数是 `File`/`InputStream`」的 `extract` 重载；
   有就直接复用（用真实类验证过：当前只有 Context 版，判定为「无可用重载」，67ms 返回 null，无副作用）；
2. 没有就用**内置解压器** `extractTarGzFile()`：普通文件/目录/软链/硬链、GNU 长名（`L`/`K`）、
   pax 扩展头（`x`/`g`，取 `path`/`linkpath`/`size`）、可执行位、zip-slip 防护、软链父目录穿透防护；
3. 两条路径的产物都用同一个 `verifyLayout()` 校验，所以「用谁解压」不影响后续判定。

如果 tar-packer 以后加上 `fun extract(input: InputStream, targetDir: File, onProgress: ...)`（或 `File` 版），
本文件**不用改**就会自动优先复用它。反之，现在这种「只接受 assets 路径」的签名不会被误用。

内置解压器是必须的，不是冗余：没有它，`apply()` 第一步就会失败。
（同类逻辑两份实现是有意的取舍：一份服务首启 assets，一份服务磁盘文件，接口不匹配时不会静默出错。）

## 10. 验证记录（本机真实跑过的东西）

| 验证 | 命令 / 方式 | 结果 |
| --- | --- | --- |
| 脚本语法 | `bash -n scripts/release-runtime.sh` | 通过 |
| 真实打包 | `scripts/release-runtime.sh`（后台 job，exit=0） | 产出 345,675,170 B / `2e639250…` |
| 清单反查 | 脚本内置 + `sha256sum`/`stat`/`python3 -c json.load` 独立复核 | size/sha256 三者一致 ✅ |
| 篡改检测 | 复制产物改 1 字节后 `--verify` | exit=1，提示「sha256 不一致 ❌」 |
| 正品校验 | `--verify runtime/dist/…tar.gz` | exit=0「校验通过 ✅」 |
| 清单键一致性 | 对比 Kotlin 读取的键 vs 清单实际键 | 无缺失 ✅ |
| Kotlin 编译 | `kotlinc -classpath android.jar RuntimeUpdater.kt RootBootstrap.kt TarGzExtractor.kt` | exit=0（无 error） |
| JVM 单元测试 | 5 种 TarGzExtractor 变体（File+回调 / InputStream+String / BiConsumer / 只有 Context 版 / 类不存在） | 24/22/22/24/26 全通过，0 失败 |
| 真实解压（直连） | JVM 解 330MB 真产物 → 71,366 条目 / 1,143,122,314 B，8.2s | 与系统 `tar -xzf` **0 diff**（内容 + 权限 + 软链） |
| 真实解压（App 私有入口 `extractTarball`） | 同一产物，真实 `TarGzExtractor` 在 classpath 上 | 71,366 条目，与 `tar -xzf` 0 diff |
| 重复解压（崩溃重试场景） | 不清目录连解两次 | 与 `tar -xzf` 0 diff（曾发现并修掉一个软链自指 bug，见下） |
| 软链穿透防护 | 造软链目录后再解压含该路径的 tar.gz | 抛 `IOException：父目录是软链，拒绝穿透写入`，目标目录没有落文件 |
| Gitee API 可达 | `curl -o /dev/null -w %{http_code}` | `https://gitee.com/api/v5/repos/...` → 404（占位仓库，路由可达）；`https://gitee.com/` → 200 |

解压器修过的一个真 bug（被这轮测试抓到）：
`resolveUnder()` 原来用 `canonicalFile` 判越界，它会**解析已存在的软链**；于是往一个已经解过一半的
目录里重试解压时，`.bin/semver` 会顺着旧软链落到 `semver/bin/semver.js`，把真文件删掉、
写成一个指向自己的软链（`semver.js -> ../semver/bin/semver.js`）。现已改成
「纯词法归一并拒绝 `..`」+「父目录若是软链则拒绝写入」，重复解压与 `tar -xzf` 完全一致。

## 11. 未验证项（合入前请知悉）

1. **真机端到端没跑过**：没有 Android 设备/模拟器，`apply()` 的下载→切换→停/起 node→健康检查
   只在单元层面验证了文件系统逻辑（切换/迁移/回滚/journal 恢复/prune 都有 JVM 断言），
   `Runtime` 进程操作、`su` 相关分支、`/data/local/tmp` 权限**未在设备上实跑**。
2. **无 root 路径未在设备验证**：`/data/local/tmp/dsh-ago` 直写与 `/sdcard/dsh-ago` 兜底只是按
   权限模型推断（`restartNeeded=true` 让 UI 提示重启）。
3. **Gitee 上传没实测**：环境里没有 `GITEE_TOKEN`，只验证了「无 token → 打印手动步骤并 exit 0」
   和 API 路由可达；带 token 的真实上传、附件直链回填未验证。
4. **`FirstRunInitializer` 共用锁未应用**（§7 的一行补丁），需要改它的文件才能落地。
5. **`InitActivity` UI 接入未应用**（§5 片段），同上。
6. **pax 全局头（`g`）** 当前按「只对下一条目生效」处理（GNU tar 的长路径用 `x`，实测产物无 `g`）；
   若以后出现真正的全局 pax 归档需再补。
7. **产物体积**：`runtime/dist/runtime-0.2.3-alpha.4.tar.gz`（329.57 MB，即 345,579,669 字节）
   留在工作区里供复核，已用 `runtime/dist/.gitignore` 排除在版本库外（不会误提交）。要回收空间
   直接 `rm -rf runtime/dist`；重跑脚本可再生成，但 sha256 会变，需同步刷新 `runtime/manifest.json`。
8. **产物已于 2026-12-09 收尾时重建**（原「现存产物已过期」问题已解决）：移除
   `server/panel.js` / `server/static/` 之后重跑了 `scripts/release-runtime.sh`，
   新产物与清单如下（脚本自身反查 + 独立 `sha256sum` 双向核对一致）：

   | 项 | 值 |
   |----|----|
   | 产物 | `runtime/dist/runtime-0.2.3-alpha.4.tar.gz` |
   | size | **345,579,669 字节（329.57 MB）** |
   | sha256 | **`542f01fd95ea1f940b37d03480dee1aac4813d7f761e38779053db1e11d91ead`** |
   | tar 条目数 | **71,359**（`tar -tzf | wc -l`） |
   | unpackedBytes | **1,142,713,671**（约 1.06 GB） |
   | requiredFreeBytes | **1,602,564,707**（约 1.49 GB） |
   | generatedAt | 2026-12-09T11:20:36Z |

   包内 `server/` 只有 `start.js`、`package.json`、`node_modules/`，**不含** `panel.js` /
   `static/`；旧注入路径与 8081 PTY 的残留检查见 [FIRST-RUN](FIRST-RUN.md) §九。

---

## 真机端到端记录（2026-12-09，首次跑通）

> 设备：云手机 SM-S711U1 / Android 10 / API 29 / arm64；APK：`/home/sfghhb/apkbuild-final/com.dshago.apk`
> （**261,710,741 B**，sha256 `53b4f52ec6edf26e72749d39f71f5f7560275a1ce835ad694d994a20ae6eb105`，apksigner v3；
> 资产已切到 `runtime.tar.zst`，见 `docs/STARTUP-LEVERS.md` §9.7）。
> 本轮 e2e 在该最终包上**从 pm clear 的全新状态**又跑了一遍：apply **25,900 ms**、`runtime.version=0.2.3-alpha.5`、
> 8080=200（下面第 3 节的 28,474ms 是同日稍早 gzip 资产包的第一次成功）。
> 随后又加了 App 内内核更新页（`KernelActivity`），APK 变为 **261,723,029 B**（sha256
> `622ce3a5b6b55ef1869e47250a41e09c815f75add6888f83192ab8bd297a5381`）；runtime 更新逻辑未变。
> 上级背景：**上游没有比 0.2.3-alpha.4 更新的版本**（`npm view @deepseek-ai/dsh dist-tags` → `alpha=0.2.3-alpha.4`，`latest=0.2.2-rc.5`），所以测试载荷用 scripts/make-test-runtime.sh 造的**合成版本 0.2.3-alpha.5**（内容 = 本机 runtime，唯一差别是 `vendor-current/node_modules/@deepseek-ai/dsh/package.json` 的 version；文档与日志都按「合成版本」标注）。

### 0. 测试环境怎么搭（可复现）

```bash
# 1) 载荷 + 清单 + 支持 Range 的本地源（127.0.0.1:18080，App 与容器同一 loopback）
bash scripts/make-test-runtime.sh --build --manifest --serve
#    产物：/tmp/dsh-serve/runtime-0.2.3-alpha.5.tar.gz
#          size=331,467,451  sha256=66b998ef843ce68792d568d191d9b0fcbba90b708a3658742b6ef0a81b259489
#          manifest.json：version=0.2.3-alpha.5，url=http://127.0.0.1:18080/...

# 2) 安装待测 APK（pm 读不到容器路径，必须先 cp 到 /data/local/tmp）
bash scripts/e2e-runtime-update.sh install

# 3) 触发（本云手机**不接受合成输入**：input tap/swipe/keyevent 退出码 0 但界面不变，
#    所以 UpdateActivity 支持 intent 直接跑，见 app/src/main/java/com/dshago/UpdateActivity.kt）
bash scripts/e2e-runtime-update.sh check
bash scripts/e2e-runtime-update.sh apply
```

### 1. 更新前状态

```text
8080                     HTTP 303（旧反代：补 token → 303 下发 cookie）
files/runtime            真实目录（首启解压产物，0.2.3-alpha.4）
files/runtime.version    缺失
node                     pid 7822，App uid，cmdline: .../files/runtime/bin/node server/start.js --port 7070 --proxy-port 8080
.dsh/.anonymous-user-id  31303f57…（sha256）
.dsh/.credentials.yaml   3e90c2ea…（sha256）
```

### 2. check

```text
[update] intent action=check manifest_url=http://127.0.0.1:18080/manifest.json
[update] manifest_url overridden=http://127.0.0.1:18080/manifest.json
[update] check current=0.2.3-alpha.4 remote=0.2.3-alpha.5 available=true error=null
```

### 3. apply（成功路径，真实数字）

```text
[update] apply ok=true version=0.2.3-alpha.5 rolledBack=false restartNeeded=false error=null
[update] apply cost=28474ms        # 下载 331MB（本机回环）+ sha256 + 解压 71,433 条 / 1.01GB + 切换 + 重启 + 健康检查
```

更新后：

```text
8080                     HTTP 200（新反代：服务端持有 cookie，浏览器无需 cookie）
files/runtime.version    0.2.3-alpha.5
files/runtime            -> runtime-0.2.3-alpha.5（软链）
node                     pid 51900，cmdline: .../files/runtime-0.2.3-alpha.5/bin/node server/start.js --port 7070 --proxy-port 8080
dsh package.json         "version": "0.2.3-alpha.5"
.dsh/.anonymous-user-id  31303f57…（与更新前一致 → 用户状态已迁移）
.dsh/.credentials.yaml   3e90c2ea…（一致）
```

`.dsh` 迁移是 apply 新增的一步（`carryOverDshState`）：首启产物 `files/runtime/.dsh` 在切换前复制到
`files/runtime-<ver>/.dsh`；失败只记日志，**不会让更新失败**。

### 4. 「已是最新」路径

同一份清单再 apply（版本相同）：

```text
[update] apply ok=true version=0.2.3-alpha.5 rolledBack=false restartNeeded=false error=null
```

不重新下载（清单 version == runtime.version 且 active runtime 存在 → 直接返回）。

### 5. 失败路径（清单 sha256 全 0，version 故意写成 0.2.3-alpha.6）

```text
[update] apply ok=false version=null rolledBack=false restartNeeded=false
  error=完整性校验失败：sha256 不一致：实际 66b998ef843ce68792d568d191d9b0fcbba90b708a3658742b6ef0a81b259489
        / 清单 0000000000000000000000000000000000000000000000000000000000000000（已删除损坏分片）
```

耗时 2.1s；**runtime 未切换**（`runtime.version` 仍是 0.2.3-alpha.5、软链不变）、**8080 仍 200**、node 未重启。

### 6. 这次 e2e 修掉的 4 个真 bug（旧实现跑不到成功）

| # | 症状 | 根因 | 修法 |
|---|---|---|---|
| 1 | `syncToRoot` 必失败 → apply 直接报「同步失败」 | `cp -a vendor-current`（1.1GB）**实测 64.8s**，`RootBootstrap.su` 硬超时 15s | 不再复制到 /data/local/tmp；改用 `RootNodeLauncher.restartFromRuntimeDir` 从私有 runtime 直接 ProcessBuilder 起 node |
| 2 | 健康检查失败 → 误回滚 | `pkill` 只杀 `start.js` 父进程；它 spawn 的 `node lib/bin.js web --port 7070` 被 init 收养、继续占 7070 → 新 node `EADDRINUSE` 退出 | 停进程后按「runtime 路径 + `bin[.]js`」正则（方括号防 su 包装进程自匹配）杀掉 dsh 子进程，并等 7070/8080 真正释放 |
| 3 | 有 root 时监控线程把 1.6GB 又解压到 /data/local/tmp | `RootNodeLauncher.launch()` 优先 root 路径 | 优先私有 `files/runtime`（存在 node/start.js 时），root 路径仅作兜底 |
| 4 | 更新后 DSH 登录/配置丢失 | 新 runtime 目录没有 `.dsh` | 切换前 `carryOverDshState` 复制 |

另外发现但**不属于本通道**：内核（Cromite）曾被 `ChromiumProvisioner` 写死的包名判定为「未安装」，
详见 `docs/KERNEL-UPDATE.md` 的实测记录（已修：按已装包动态解析 + 预置首次运行状态）。

### 7. 仍未验证 / 限制

- 载荷是**合成版本**（上游没有 0.2.3-alpha.5），只验证了通道与文件系统行为，不代表真实上游升级的兼容性。
- 断点续传（下载中断后 `Range` 续传）没有在真机上做「中途 kill」实验；本地源已实测 `Range: bytes=1000-` → 206。
- 下载源只测了本机回环（≈100MB/s 级）；真实 Gitee 附件的速度取决于现场网络。
- 设备上 App 的 root 是事先用 `magisk --sqlite` 给 uid 10102 放行的（`tsu -c 'magisk --sqlite "INSERT OR REPLACE INTO policies ..."'`）；普通手机上需要用户点一次 Magisk 授权。


### 8. 更新通道的载荷格式（重要）

`RuntimeUpdater.extractTarball` 仍用**内置 gzip 解压器**（`GZIPInputStream`），所以
**App 内更新的载荷必须是 `tar.gz`**；只有「首启解压」支持 `runtime.tar.zst`（zstd 原生解码）。
两者目前不统一：`scripts/make-test-runtime.sh` 与 `scripts/release-runtime.sh` 产出的都是 tar.gz，
所以更新通道可用；若以后想统一成 zstd，需要把 `RuntimeUpdater` 的解压入口也换成
`TarGzExtractor.extractAuto`（磁盘 File → InputStream 版），本轮未做，属于明确未验证项。

### 9. 触发方式：只有用户点一下才更新（明确约束，2026-12-09）

这是**产品约束**，不是实现细节：

- **App 没有任何自动/定时更新路径**。代码里 `RuntimeUpdater.apply(...)` 的唯一调用方是
  `UpdateActivity`（`app/src/main/java/com/dshago/UpdateActivity.kt:343`）；
  `BootReceiver`、`DshServerService`（5s 监控）、`InitActivity`、`MainActivity` 都**不调用**它
  （`grep -rn "RuntimeUpdater" app/src/main/java` 可核对）。
- 用户入口：长按图标 →「检查运行环境更新」快捷方式，或打开 `UpdateActivity`，
  先「检查更新」，再**点「开始更新」**才下载/解压/切换/重启。
- `server/start.js` 启动时的 `checkUpdates()` **只查询版本并写 `update-check.json`**，
  不下载、不安装、不切换；`DSH_UPDATE_CHECK=off` 可完全关掉这个检查。
- `UpdateActivity` 的 `--es action check|apply` intent 是**自动化验收入口**（本机无法注入触摸，
  端到端只能这样触发），需要显式 `am start`，不属于用户常规路径；它也不会被任何后台组件调用。
- 维护侧的「跟随官方上游」也是手动命令：`bash scripts/follow-upstream.sh --apply`
  （`--check` 只读版本，`--apply` 才更新 vendor + 重建资产 + 刷新 App 内更新清单）。

---

## 10. 官方设置页更新入口（2026-12-10 实测，插件 + 控制服务）

**形态**：官方「设置 → 通用设置 → **版本与更新**」区块里多一行「DSH AGO（Android）」，
一个按钮：`检查更新 → 更新 → 更新中… → 已是最新`；外观与官方行一致（官方行 CSS + 官方 Button + 主题变量），
下方官方「当前版本」行不变。**只有用户点一下才检查/更新，插件挂载只读状态、绝不自动 POST。**

**实现链路**（本轮新增）：

```
plugin/dshago-updates/            DSH client 插件（注册 settings.general.group.updates.item，order 50）
  └─ 随 runtime 打包（pack-runtime / release-runtime），start.js 用 --patch 加载
页面 fetch /__dshago/bridge.json  → 8080 反代读 App 写的 {port,token}
页面 fetch 127.0.0.1:<port>/{status,check,apply} + X-DSHAGO-TOKEN（CORS 允许 8080）
  └─ App 内 UpdateControlServer（ServerSocket，token，复用 RuntimeUpdater/KernelUpdater）
```

**验收结果（真机 + 容器 headless Chromium 点真实设置页）**：

| 项 | 实测 |
|---|---|
| 新 APK | **261,710,741 B**，sha256 `817751da…958d5e1`（修复 7070 残留后的构建，见 §11）；assets `runtime.tar.zst` 260,888,400 B（含插件 9 条 plugin/ 条目） |
| 首启（pm clear 后） | 解压 **6015 ms（zstd，71,452 条目）**；8080=200；boot roster 含 `@dshago/dshago-updates` |
| bridge | `GET /__dshago/bridge.json` → 200 `{"port":18091,...}`；控制服务 `/status` 200；无 token → **401**；OPTIONS → 200 + CORS；`POST /check` → **202** |
| 设置页行（初始） | `DSH AGO（Android）｜运行环境 0.2.3-alpha.4 · 内核 153.0.8010.37｜[检查更新]` |
| 点「检查更新」 | 行内 `检查完成 · 100%`；控制服务 `runtimeUpdateAvailable=true`、`kernelUpdateAvailable=false`；按钮变 `更新` |
| 点「更新」 | 行内进度：下载 316.17 MB（本机源）→ 解压 71,453 条目 → 原子切换 → 重启 node → 健康检查通过；控制服务最终 `{"runtime":"0.2.3-alpha.5","stage":"更新完成","busy":false,"error":null}`；设备 `runtime.version=0.2.3-alpha.5`、软链切换、8080=200 |
| 更新后 | 新 runtime 里插件仍在（`[start] 更新入口插件已启用（--patch …runtime-0.2.3-alpha.5/plugin/…）`）；页面需刷新（node 重启会断开 WS） |
| 刷新后检查 | 无新版本时按钮回到 `检查更新`（**不再显示自定义「已是最新」**，与官方空闲态一致）；版本显示 `运行环境 0.2.3-alpha.5` |
| 内核 | `kernelUpdateAvailable=false`（已装 153.0.8010.37 = 清单），行内不安装；内核安装成功/失败链路此前用 KernelActivity 同逻辑实测（**5,711 ms / 3,277 ms**） |

截图（已入库）：`docs/images/official-updates-row-initial.png`（初始）、`docs/images/official-updates-row-progress.png`（更新中）、`docs/images/official-updates-row-idle.png`（检查完无更新，按钮仍是「检查更新」）。

**限制**：bridge 文件经 8080 对任何本机进程可见（与 8080 已认证通道同信任级，见 KNOWN-LIMITS 12.8）；
插件必须随 runtime 一起发布，手写 runtime 漏掉 `plugin/` 会让入口消失；官方 updater 那个 desktop 按钮本身仍不可用（web profile 没有 desktop carrier）。


---

## 11. 降级 → 再升级回测（2026-12-10，官方设置页入口）

按用户要求做了一次「降版本，再升级回去」：全程走官方「设置 → 版本与更新」里的那一行，不碰命令。

### 11.1 降级（alpha.5 → alpha.4）

- 清单切到本地 `manifest-alpha.4.json`（载荷 = 当前 APK assets 里的 runtime，version 0.2.3-alpha.4，含插件）；
- 设置页行：`运行环境 0.2.3-alpha.5 … [检查更新]` → 检查完成 → `[更新]` →
  下载 **316.17 MB**（本机源）→ 解压 71,453 条目 → 原子切换 `runtime-0.2.3-alpha.4` → 重启 node → 健康检查；
- 结果：`runtime.version=0.2.3-alpha.4`、软链切换、**8080=200**、控制服务 `{"runtime":"0.2.3-alpha.4","stage":"更新完成","error":null}`；
- 截图 `docs/images/official-updates-row-downgraded.png`（降级后行内版本变 alpha.4）。

### 11.2 第一次降级失败与真 bug（已修）

首测降级时，新版本健康检查失败并回滚，且回滚后服务也起不来（8080=000）。`dsh.log` 真实报错：

```
dsh: startup failed: ... listen EADDRINUSE: address already in use 127.0.0.1:7070
```

根因：`RuntimeUpdater` 用 **canonical** 版本目录 `<files>/runtime-2.3-alpha.5` 起 node，它 spawn 的 dsh 子进程
cmdline 是 `.../files/runtime-2.3-alpha.5/bin/node .../vendor-current/.../lib/bin.js ...`；而
`RootNodeLauncher.killDshChildren()` 的 pgrep 正则只匹配软链路径 `.../files/runtime/vendor-current/...`，
**匹配不到 `runtime-<ver>` 形态** → 旧 dsh 子进程存活、占着 7070 → 新 node 起不来 → 误回滚（回滚也抢不到 7070）。
修复：正则改为 `<prefix>/files/runtime[^/]*/vendor-current/node_modules/@deepseek-ai/dsh/lib/bin[.]js`，
覆盖 `runtime` 与 `runtime-<ver>`、`/data/data` 与 `/data/user/0` 两种前缀（2026-12-10 修复并重测通过）。

### 11.3 升级回 alpha.5

- 清单切回 `manifest-alpha.5.json`；行内 `[检查更新]` → `[更新]` → 下载/解压/切换 `runtime-0.2.3-alpha.5` → 重启 → 健康检查通过；
- `logcat`：`健康检查通过；清理旧版本：runtime-2.3-alpha.4`；设备上只余 `runtime-2.3-alpha.5`；
- 结果：`runtime.version=0.2.3-alpha.5`、8080=200、插件仍在（`[start] 更新入口插件已启用 …runtime-0.2.3-alpha.5/plugin/…`）；
- 刷新后检查：无更新，按钮回到 `检查更新`（2026-12-10 用户定调：无新版本界面用官方空闲态，不显示「已是最新」）；截图 `docs/images/official-updates-row-idle.png`。

### 11.4 行为说明

- 更新通道**不比较版本顺序**：`manifest.version != runtime.version` 就会应用，所以「降级」是被允许的
  （测试、回退都靠它）；想禁止降级需要在 `RuntimeUpdater` 加版本序判断（未做）。
- 每次更新后 **页面需要刷新**（node 重启会断开页面 WebSocket）；bridge 文件会写到新 runtime 目录，
  `/__dshago/bridge.json` 仍 200。
- 修复后的最终 APK：**261,710,741 B，sha256 `817751da9bf98cb7fdd69d54b1e0d00b2acc35e548733c0a3175ab5e3958d5e1`**。

### 11.5 为什么官方「当前版本」和我们的「运行环境」差一版（2026-12-10）

真机上看到：我们的行写 `运行环境 0.2.3-alpha.5`，官方行写 `当前版本：0.2.3-alpha.4`。**这不是更新失败**：

- 官方那行是**前端 bundle 的构建期常量**：`dsh-client-ui-settings-general/lib/client.js` 里
  `const version=\`0.2.3-alpha.4\``（由构建时注入），它代表「构建这版 Web UI 时的版本」，不是运行时实时值；
- 我们的行读的是 `RuntimeUpdater.localVersion()`（`files/runtime.version` / 包内 `@deepseek-ai/dsh/package.json`），
  更新后确实是 `0.2.3-alpha.5`；
- 本轮的 alpha.5 是**合成测试载荷**：只把 `@deepseek-ai/dsh/package.json` 的 version 改成 alpha.5，
  **没有重建前端 bundle**，所以 bundle 里的常量仍是 alpha.4 → 两边差一版；
- 真实上游发版会用新版本重新构建整套 bundle，两个数字会一致；若手工拼 runtime 不重建 bundle，
  这个差值会一直存在（只影响显示，不影响 node/vendor 实际版本与功能）。

复现证据：

```bash
grep -o 'const version=`[^`]*`' <runtime>/vendor-current/node_modules/@deepseek-ai/dsh-client-ui-settings-general/lib/client.js
# → const version=`0.2.3-alpha.4`

cat /data/user/0/com.dshago/files/runtime.version
# → 0.2.3-alpha.5
```
