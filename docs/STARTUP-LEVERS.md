# STARTUP-LEVERS：启动优化方案落地与实测（task-33）

> 目标：把调研过的三条启动优化方案**真正落地**并量化，能测就测，测不出来如实写。
> 三条方案：① ART AOT 预编译 ② zstd 替代 gzip 容器 ③ Node 用户快照。
>
> **结论速览**
>
> | # | 方案 | 实测收益 | 是否采用 |
> |---|---|---|---|
> | 1 | ART AOT（`cmd package compile -m speed -f`） | 首帧 TotalTime 117→116 ms / 138→131 ms（噪声内） | **不采用**（无可测收益；命令保留在 `scripts/startup-bench.sh art`） |
> | 2 | zstd 替代 gzip | 打包侧：体积 −10.1%（-3）/ −21.3%（-9）/ −33.7%（-19），打包快 4–29×；解码侧（native）2.2–3.2× | **打包侧采用**（已落地）；**App 侧待依赖**（见 §3.4） |
> | 2b | lz4（对照） | 解码 0.53 s（≈2.0 GB/s，7× 真机 gzip），体积 +15.7% | 不采用（体积代价高、Java 侧要自己写帧解码） |
> | 3 | Node 用户快照 | 不可行（真实报错见 §5.2）；即便可行收益上界 ≈0.11 s <2% | **不采用** |
>
> 所有数字都可用 `scripts/startup-bench.sh` 复现（`art` / `zstd` / `node-snapshot` / `all`）。

---

## 1. 测量环境（为什么「容器数字」等于「真机数字」）

| 事实 | 值 |
|---|---|
| 设备 | SM-S711U1 / Android 10 / API 29 / arm64 |
| root | `tsu -c "id"` → `uid=0(root)` |
| 内核 | 容器与 `tsu -c` 下 `uname -a` **完全一致**：`Linux localhost 5.10.134-260116-c46a46c2d aarch64` |
| CPU | 两侧 `/proc/cpuinfo` 均 `CPU part: 0xd49`；容器 `nproc=16` |
| 内存 | 两侧 `free -m` 均 8192 MB |
| 容器文件系统 | 就在该设备的 `/data` 上（`/dev/nvme31n1`），因此 IO 走同一套存储 |
| 工具 | `zstd 1.5.7`、`gzip 1.14`、`tar 1.35`（GNU，支持 `--zstd`）、`lz4 1.10.0`、`node v26.14.0` |
| 真机 App 基线（gzip 解压） | **5.311 / 6.004 / 6.096 s**（3 次，中位 6.004 s）——来自 `docs/EXTRACTOR-PERF.md`（task-30 实测） |

> 结论：容器与真机**同内核、同 CPU、同内存、同存储**，因此本文「同机」栏的 native 数字可直接当作该设备的 native 数字；
> 差异只可能来自 cgroup/调度与 ART vs HotSpot 的运行时开销，凡涉及后者的地方本文都单独标注。

单位约定：1 MB = 1 MiB = 1,048,576 B。被测原始 tar 流 = **1,154,621,440 B（1101.2 MiB）**，71,429 个条目。

复现：

```bash
# 三项全跑（art 用真机 5 次采样）
bash scripts/startup-bench.sh all 5
# 单独跑；KEEP=1 保留中间产物（约 3GB）
RAW_TAR=/tmp/runtime.tar bash scripts/startup-bench.sh zstd 3
bash scripts/startup-bench.sh node-snapshot 3
```

---

## 2. 方案 1：ART AOT 预编译（dexopt `speed`）

### 2.1 出处与命令

- Android 官方启动指标（Time to initial display / `am start -W`）：<https://developer.android.com/topic/performance/vitals/launch-time>
- Baseline Profiles（profile-guided 编译，`status=speed-profile` 等 dexopt 状态含义）：<https://developer.android.com/topic/performance/baselineprofiles/debug-baseline-profiles>
- 本机 APK 是 `targetSdk 28`，没有 Baseline Profile；但 root 可直接用 ART 的 dexopt 接口做**全量 AOT**：

```bash
tsu -c "cmd package compile -m speed -f com.dshago"   # 全量 AOT
tsu -c "cmd package compile --reset com.dshago"        # 回到无 profile 的 speed-profile（基线）
tsu -c "dumpsys package com.dshago | grep -A3 'Dexopt state'"
```

### 2.2 编译确实生效了（不是空操作）

| 指标 | `--reset`（基线） | `-m speed -f` |
|---|---|---|
| dexopt 状态 | `arm64: [status=speed-profile]` | `arm64: [status=speed]` |
| `base.odex` | **41,872 B**（无 AOT 机器码） | **5,101,064 B** |
| `base.vdex` | 2,066,768 B | 2,025,720 B |
| 编译耗时 | — | 1–3 s |

即：确实多出 **5.06 MB 的 AOT 机器码**。对照 APK 总大小 316 MB（其中 `assets/runtime.tar.gz` 占 316.07 MB），
App 自身 dex 极小——这已经预示了收益量级。

### 2.3 `am start -W -n com.dshago/.InitActivity` TotalTime A/B（每档 n=5，取中位）

| 轮次 | 无 AOT（speed-profile） | 全量 AOT（speed） | 差 |
|---|---|---|---|
| 交替 A/B 第 1 轮（旧构建） | 117 ms | 116 ms | −1 ms |
| 交替 A/B 第 2 轮（旧构建） | 116 ms | 116 ms | 0 ms |
| `startup-bench.sh art 5`（**新构建**，安装时间 2026-12-09 21:02:09） | 138 ms | 131 ms | −7 ms（−5.1%） |

原始样本（末轮）：

```
无 AOT: 144 138 121 142 124  → 中位 138
   AOT: 131 133 124 351 121  → 中位 131        （351 ms 为离群值）
```

历史全部样本（旧构建、前两轮，n=15/20）：无 AOT 中位 **117 ms**，AOT 中位 **116 ms**（−0.9%）。

### 2.4 判读与采用情况

- **不采用**：三组 A/B 的差值（−1 / 0 / −7 ms）都落在 run-to-run 波动内（同档内极差 20–230 ms，离群到 351 ms）。
  冷启动 ~130 ms 里框架侧（`app_process`、Activity 实例化、assets 打开）占绝对多数，App 自身 Kotlin 代码量太小，AOT 没有可观测空间。
- 代价/风险：编译要 1–3 s、odex 多占 5.06 MB 系统存储；重装 APK 后失效（本会话中另一次 `pm install -r` 就把状态打回 speed-profile，可复现）。
- **未验证**：AOT 对**首启解压阶段**（`TarGzExtractor` 的 Kotlin 循环）的收益。
  没有做这一项的原因：该 A/B 需要清空 `files/runtime` 重新解压，会打断共用同一安装的 task-32（秒开）真机测试；
  机制上该阶段由 native inflate + 写盘 IO 主导，预期同样接近噪声。
  命令已固化在 `scripts/startup-bench.sh art`，后续可在独占设备时补测。

---

## 3. 方案 2：zstd 替代 gzip（**打包侧已落地**）

### 3.1 出处

- zstd 官方仓库/基准（桌面 i7-9700K、Silesia 语料：`zstd -1` 解压 1580 MB/s，zlib 400 MB/s）：<https://github.com/facebook/zstd#benchmarks>
- Aircompressor（Snappy/LZO/LZ4/Zstandard 的**纯 Java** 移植，Apache-2.0，无 JNI）：<https://github.com/airlift/aircompressor>
- zstd-jni（JNI 绑定，Apache-2.0）：<https://github.com/luben/zstd-jni>
- lz4（对照）：<https://github.com/lz4/lz4>
- Android 侧现实约束：**本机 `/system/lib64/libzstd.so` 不存在**（实测 `ls` 报 No such file），
  Android 10 也不提供 Java 侧 zstd API ⇒ 解码器必须自己带（native `.so` 或纯 Java）。

### 3.2 打包侧（已落地，实测表）

`scripts/pack-runtime.sh` 新增：`--zstd`、`--zstd-level N`、`--out PATH`（默认行为不变，仍是 `runtime.tar.gz`；
`--zstd` 产出 `assets/runtime.tar.zst`，两者可共存，App 侧可回退）。

压缩 1.08 GiB 原始 tar（同机，`-T0` = 全部核）：

| 格式 | 体积 | Δ vs gzip -6 | 打包耗时 | 吞吐 |
|---|---|---|---|---|
| **gzip -6（现状，`tar -czf`）** | 316.07 MB（331,422,382 B） | — | 32.78 s | 33.6 MB/s |
| gzip -9 | 314.26 MB（329,523,168 B） | −0.6% | 76.77 s | 14.3 MB/s |
| **zstd -3** | 284.24 MB（298,048,056 B） | **−10.1%** | **1.14 s**（-T0）/ 7.97 s（-T1） | 966 / 138 MB/s |
| **zstd -9** | 248.77 MB（260,850,542 B） | **−21.3%** | **5.31 s**（-T0）/ 30.35 s（-T1） | 207 / 36 MB/s |
| **zstd -19** | 209.62 MB（219,807,091 B） | **−33.7%** | **100.33 s**（-T0） | 11.0 MB/s |
| lz4 -1（对照） | 468.9 MB（491,634,723 B） | +48.3% | 0.65 s | 1698 MB/s |
| lz4 -9（对照） | 365.8 MB（383,552,080 B） | +15.7% | 6.33 s | 174 MB/s |

- `zstd -19 -T1` 未测完：实测速率仅 ~0.27–0.33 MB/s（4 分钟只出 65 MB），外推全量 **≈55–68 分钟**，不值得等。
  打包用 `-T0` 即可（这也是脚本默认）。
- **帧兼容性（关键）**：`-T0` 多线程产出的仍是**单个 zstd 帧**，window 2–8 MiB
  （实测 `zstd -l -v`：`-3` 2 MiB、`-9` 4 MiB、`-19` 8 MiB，`# Zstandard Frames: 1`），
  因此普通流式解码器（zstd-jni `ZstdInputStream`、node `zlib.createZstdDecompress`）无需 `setContinuous(true)` 即可整包解码。

### 3.2.1 零损失校验（真实执行）

1. **同一份输入（1.15 GB 原始 tar）分别打 gzip -6 与 zstd -19**，两包条目清单逐条比对：
   `tar -tzf` vs `tar --zstd -tf` → **71,429 / 71,429 条，`diff` 完全一致**；
   再比对元数据（权限/属主/大小/mtime）→ **完全一致**（`diff` 无输出）。
2. **`zstd -t` 通过**，且 `zstd -l -v` 显示 `Check: XXH64`（内容校验和存在）⇒ 解出的 1.15 GB 与压缩前逐字节一致。
   gzip 侧本身带 CRC32，同理。
3. **真机真仓库打包实测**：`bash scripts/pack-runtime.sh --zstd --out /tmp/runtime.tar.zst`
   在本仓库当前树上成功产出 **219,835,445 B（209.65 MB）**、条目 71,433（文件 63,716 / 目录 7,683 / 软链 34）、
   `zstd -t` 通过、`tar --zstd -tf` 可列出、体积对比 `runtime.tar.gz` **−33.7%**。
   说明：该树的条目数比 11:46 打出的 `assets/runtime.tar.gz` 多 4 条
   （`vendor-current/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node`，
   是另一条任务线新增的文件），即 **zstd 包内容更多却仍小 33.7%**，这个降幅是保守的。

### 3.3 解压侧实测（同一份 1.15 GB tar 流，解压到 /dev/null）

**A. native（C 实现）——容器与真机同机**

| 解码器 | 中位耗时 | 吞吐 | vs gzip |
|---|---|---|---|
| `gzip -dc`（现状 gzip -6） | 4.034 s | 273.0 MB/s | 1.00× |
| `gzip -dc`（gzip -9） | 3.777 s | 291.5 MB/s | 1.07× |
| `zstd -d`（**-3** 产物，-T1） | **1.272 s** | **865.9 MB/s** | **3.17×** |
| `zstd -d`（-9 产物，-T1） | 1.457 s | 755.8 MB/s | 2.77× |
| `zstd -d`（-19 产物，-T1） | 1.808 s | 609.1 MB/s | 2.23× |
| `lz4 -d`（-9 产物） | 0.556 s | 1980 MB/s | 7.3× |

**真机（`tsu` root shell，用设备自带 zstd/gzip）：**

| 解码器 | 中位耗时 | 吞吐 |
|---|---|---|
| 真机 `gzip -dc` | 3.751 s | 293.5 MB/s |
| 真机 `zstd -d -T1`（-3 产物） | **1.290 s** | **853.6 MB/s** |
| 真机 bionic node `zlib.createGunzip()` | 6.85 s | 158.9 MB/s |
| 真机 bionic node `zlib.createZstdDecompress()` | 4.86 s | 226.3 MB/s |

> node 两个数字明显偏低，是 JS 流/GC 造成的（不代表 C/Java 解码能力），列出仅作真机对照。

**B. Java 侧（HotSpot 17，同机，256 KB 缓冲）——决定 App 侧可行性**

| 解码器 | 中位耗时 | 吞吐 | vs Java gzip |
|---|---|---|---|
| `java.util.zip.GZIPInputStream`（App 现状路径） | 2.717 s | 405.2 MB/s | 1.00× |
| **Aircompressor 纯 Java zstd**（-3 产物，2 MiB window） | 2.621 s | 420.2 MB/s | **1.04×** |
| Aircompressor 纯 Java zstd（-9 产物，4 MiB window） | ~2.70–3.14 s | ~380–408 MB/s | ~1.0× |
| **Aircompressor 纯 Java zstd（-19 产物，8 MiB window）** | **11.374 s** | **96.8 MB/s** | **0.24×（慢 4.2×）** |
| **zstd-jni（native libzstd）**（-3 产物） | **1.464 s** | **752.0 MB/s** | **1.86×** |
| zstd-jni（native libzstd）（-19 产物） | 1.938 s | 568.2 MB/s | 1.40× |

**判读（这条最容易踩坑）：**

1. **只有 native 解码器能把解压吞吐做上去**：zstd-jni 在 level 3 上是 Java gzip 的 **1.86×**，与 C 侧 3.17× 的差距来自 JVM 拷贝/JNI 开销。
2. **纯 Java 解码器（Aircompressor）在 level 3/9 上只与 gzip 持平**（420 vs 405 MB/s），**在 level 19 上崩溃到 96.8 MB/s（慢 4.2×）**——
   8 MiB window 打中了它纯 Java 实现的慢路径。若走纯 Java 路线，必须选 **zstd -3**，绝不能选 -19。
3. 端到端（`tar` 解包 + 写 63,715 个文件，同机 3 次中位）：
   `tar -xzf` 3.746 s → `tar --zstd -xf`（-3）**2.714 s**（1.38×）/（-19）3.285 s（1.14×）。
   —— 一旦进入「写盘 + 6.3 万文件元数据」阶段，解码优势被 IO 吃掉大半，这也解释了为什么收益必须用真机 App A/B 才能定论。

### 3.4 App 侧落地状态（代码已就位，依赖未引入）

已落地（`app/src/main/java/com/dshago/TarGzExtractor.kt`，**纯新增方法，未改任何现有路径**）：

| 新增 API | 作用 |
|---|---|
| `extractZstd(ctx, assetPath, targetDir, onProgress)` | 解 zstd 容器，复用原有 tar 解析 + 写盘流水线 |
| `extractZstd(raw: InputStream, targetDir, onProgress)` | 流式重载（便于测试/直接喂 `FileInputStream`） |
| `extractAuto(ctx, assetPath, targetDir, onProgress)` | 按 magic（`1F 8B` / `28 B5 2F FD`）自动选 gzip/zstd，**保留 gzip 回退** |
| `detectZstdDecoder()` / `isZstdDecoderAvailable()` | 反射探测可用解码器（供首启决策） |

设计取舍：解码器用**反射探测**，所以当前 APK **不引入新依赖也能照常编译**，缺依赖时抛带候选类名的明确异常；
候选顺序 `com.github.luben.zstd.ZstdInputStream` → `org.apache.commons.compress...ZstdCompressorInputStream` → `io.airlift.compress...ZstdInputStream`。
真正切换容器只需调用方把 `extract(...)` 换成 `extractAuto(...)`（该调用点在 `InitActivity`/`FirstRunInitializer`，属 task-32 的写入范围，本任务**未改**）。

**依赖现实（实测，重要）**：Maven Central 上 `com.github.luben:zstd-jni:1.5.7-7` 的 **20 个 jar**（不含 javadoc/sources）里
**没有任何 android 分类器**，jar 内 native 只有 `linux/`(含 aarch64)、`darwin/`、`win/`、`aix/`——
即「文档声称支持 Android，但 1.5.7-7 的 Maven 产物没带 Android 原生库」。
要在本 App 用 native zstd，需要：①自行交叉编译 libzstd-jni（或极小的 libzstd+JNI 封装）为 android arm64；
②或换纯 Java 方案（性能见 §3.3B）。仓库已有 android-arm64 交叉编译链（见 `docs/ANDROID-ADDON-BUILD.md`、`server/prebuilt/android-arm64/`），
①是可行但有工作量的路径。

**APK 体积换算**：`assets/runtime.tar.gz` 在 APK 内是 STORED（aapt2 未二次压缩，见 `docs/EXTRACTOR-PERF.md` §5.4），
所以 **APK 体积变化 = 资产体积变化**：zstd -3 **−33.4 MB（−10.1%）**、zstd -9 **−70.6 MB（−21.3%）**、
zstd -19 **−111.6 MB（−33.7%）**、lz4 -9 **+52.1 MB（+15.7%）**。

### 3.5 采用情况与收益估算

- **打包侧：采用。** 建议 `bash scripts/pack-runtime.sh --zstd --zstd-level 9`（体积 −21.3%、打包 5.31 s、单帧、可回退）。
- **App 侧：待依赖，暂不切换**（默认仍走 `runtime.tar.gz`）。
- **收益估算（明确标注为估算，非真机 A/B）**：Java 同机实测解码比为 **1.86×**（zstd-jni -3 vs Java gzip）。
  真机当前首启解压 6.004 s（中位）中，inflate 与写盘是流水线重叠的；
  若解码部分按比例下降，预计首启省 **0.5–1.3 s（8–22%）→ 约 4.7–5.5 s**。真实数值需在 App 内做 A/B。
- 若不愿引入 `.so`：纯 Java（Aircompressor）在 **zstd -3** 下解码与 gzip 持平、体积 −10.1%，属于「只赚体积」的保守选择。

### 3.6 未验证项（zstd）

1. **App 内真机 A/B**（需要 `app/build.gradle.kts` 依赖 + 调用方改动，超出 task-33 写入范围）。
2. **ART 上 zstd-jni 的实际吞吐**：§3.3B 是 HotSpot 数字，ART 的 JNI/内存访问特征不同（可能偏差 ±20%）。
3. **zstd-jni 在 Android 上的可用原生库来源**（Maven 无 android 产物，需自建，未实际构建验证）。
4. **zstd 多线程分块解码**：zstd 帧可并行解，App 侧理论上能再快 2–4×，本轮未测。
5. `zstd -19 -T1` 全量打包耗时（只测到 65 MB 的部分样本 + 外推）。

---

## 4. 方案 2b：lz4（对照，**未采用**）

| 指标 | lz4 -1 | lz4 -9 |
|---|---|---|
| 体积 | 468.9 MB（+48.3%） | 365.8 MB（+15.7%） |
| 打包 | 0.65 s（1698 MB/s） | 6.33 s（174 MB/s） |
| 解码 | 0.530 s（2079 MB/s） | 0.556 s（1980 MB/s） |

- 解码确实最快（**7.3× 真机 gzip**，1.15 GB 只要 0.55 s），但体积代价是 **+52 MB（-9）/ +160 MB（-1）**。
- **Java 侧落地成本更高**：Aircompressor 的 LZ4 只有**块式** API（`Lz4Decompressor` / `Lz4RawDecompressor`），
  流式封装是 Hadoop 类（`Lz4HadoopInputStream`，依赖 Hadoop 配置类），不能直接包成 tar 流；
  走 `org.lz4:lz4-java` 需要另测（本轮未测）。
- 结论：不采用。若后续更看重「首启再快 ~1 s」而非「APK +52 MB」，可回头评估（需要自写 lz4 帧解析）。

---

## 5. 方案 3：Node 用户快照（**不可行，不采用**）

### 5.1 出处

- `--build-snapshot` / `--snapshot-blob`：<https://nodejs.org/api/cli.html#--build-snapshot>
- V8 startup snapshot API（`v8.startupSnapshot`）：<https://nodejs.org/api/v8.html#startup-snapshot-api>
- `NODE_COMPILE_CACHE` / `module.enableCompileCache()`：<https://nodejs.org/api/module.html#moduleenablecompilecachecachedir>

### 5.2 实测（三条真实报错，`node v26.14.0`）

被测入口 = `vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js`（ESM，`package.json` `"type": "module"`）。

```
# A) 直接对 ESM 入口 --build-snapshot
$ node --build-snapshot --snapshot-blob=/tmp/a.blob .../dsh/lib/bin.js
.../lib/bin.js:2
import { realpathSync } from "node:fs";
^^^^^^
SyntaxError: Cannot use import statement outside a module
    at minimalRunCjs (node:internal/main/mksnapshot:201:16)
→ 不生成 blob

# B) CJS 包装器 require() 该 ESM 入口
$ echo 'require(".../dsh/lib/bin.js");' > /tmp/wrap.cjs
$ node --build-snapshot --snapshot-blob=/tmp/b.blob /tmp/wrap.cjs
Error: Cannot find module '.../dsh/lib/bin.js'.
    at requireForUserSnapshot (node:internal/main/mksnapshot:107:17)
    at /tmp/wrap.cjs:1:1
→ 不生成 blob
```

对照试验（证明限制来自 mksnapshot 的最小 CJS 加载器）：

- `require("v8")` ✅（`v8.startupSnapshot.setDeserializeMainFunction` 可用，blob 7.4 MB 正常生成）
- `require("node:fs")` ✅（内建模块可用）
- `require("/tmp/b.cjs")` ❌ `Cannot find module '/tmp/b.cjs'`（**文件系统模块一律不可用**）

> 结论：`--build-snapshot` 的入口被强制按 CJS 处理，且其 `requireForUserSnapshot` 只允许内建模块，
> **无法把 DSH 的 ESM 依赖树（更别说 cordis 运行时动态 import 的插件图）预初始化进快照**。
> 另：DSH 的插件是运行时 `import()` 加载的，本身也不受启动快照覆盖。

### 5.3 就算可行，收益上界也很小（实测）

| 项目 | 耗时（3–5 次中位） |
|---|---|
| `node -e ""`（纯 V8 启动到退出） | **0.037 s** |
| `import` dsh CLI 入口 `lib/bin.js` 全静态图 | 74–85 ms（对照 `NODE_COMPILE_CACHE`：55–96 ms，噪声内） |
| `import` `lib/profile-boot.js` | 68–75 ms |
| `import` `@deepseek-ai/cordis-plugin-loader` | 12–13 ms |
| 合计（node 裸启动 + CLI 图，可被快照覆盖的部分） | **≈ 0.11 s** |

对照真机首启解压 **6.004 s**：即使快照 100% 生效，收益上界也 **<2%**。
（`NODE_COMPILE_CACHE` 作为官方可行的替代：实测 74→55–96 ms，落在噪声内，**不采用**。）

### 5.4 未验证项（快照）

- vendor 里 **cordis 插件动态图**的加载耗时未单独测量：测它需要在容器里真正跑一次 profile boot，
  而当前会话本身就运行在同一台设备的 DSH 上，为避免干扰运行中的会话，本轮未测。
  设备侧 `dsh.log` 也没有毫秒时间戳可用于回算。
- Node SEA（single executable application）+ `useSnapshot` 路线未评估（需要 CJS 主入口 + 单文件发行物，与本工程「vendor 目录树」结构不兼容）。

---

## 6. 与 task-32（秒开 / 常驻服务）的关系

- **正交、可叠加**：`docs/WARM-START.md` 解决的是「**再次打开** App → 直接进 WebView」（常驻 `DshServerService` + 50 ms TCP 探测 + WebView 预建）；
  本文解决的是「**首次启动**的解压与进程级启动开销」。两者不快照同一段时间。
- `docs/WARM-START.md` §4 也确认：首启解压 5.3–6.1 s 属于 gzip inflate 物理下界，不在秒开目标内
  （该文档的耗时表格在本文写作时尚未填入实测数字，故本文未引用其具体数值）。
- 若 zstd 落地，首启解压的收益可与其叠加到同一个「首次启动」指标上；秒开路径不受影响（它不解压）。

---

## 7. 复现命令

```bash
# 1) ART AOT A/B（需要 root/tsu；会切换设备的 dexopt 状态，结束后停在 speed）
bash scripts/startup-bench.sh art 5

# 2) 容器格式：打包 + 解码 + 端到端（真机 CLI 与 bionic node 需 --device）
RAW_TAR=/tmp/runtime.tar KEEP=1 bash scripts/startup-bench.sh zstd 3
RAW_TAR=/tmp/runtime.tar DEVICE=1 bash scripts/startup-bench.sh zstd 3

# 3) node 快照可行性与启动对比
bash scripts/startup-bench.sh node-snapshot 3

# 4) 真的用 zstd 打包一份（不覆盖 assets 里的 runtime.tar.gz）
bash scripts/pack-runtime.sh --zstd --zstd-level 9 --out /tmp/runtime.tar.zst
#    正式切换：bash scripts/pack-runtime.sh --zstd --zstd-level 9   # 产物 assets/runtime.tar.zst

# 5) Java 侧解码能力对比（zstd-jni / Aircompressor）需要手工取依赖，见 §3.3B
```

## 8. 未验证项汇总

| # | 项目 | 为什么没测 |
|---|---|---|
| 1 | AOT 对首启解压阶段的收益 | 需要清 `files/runtime` 重解压，会打断共用同一安装的 task-32 真机测试 |
| 2 | App 内 zstd 真机 A/B | 需要改 `app/build.gradle.kts`（依赖）+ 调用方，超出 task-33 写入范围 |
| 3 | ART 上 zstd-jni 的真实吞吐 | 只测了 HotSpot；ART 无真机依赖可用 |
| 4 | zstd-jni Android 原生库 | Maven 无 android 产物，需自行交叉编译，未构建 |
| 5 | zstd 帧多线程并行解码 | 未实现 |
| 6 | `zstd -19 -T1` 全量打包耗时 | 实测 ~0.27–0.33 MB/s，外推 ≈55–68 min，未跑完 |
| 7 | cordis 插件动态图加载耗时 | 会干扰正在运行的 DSH 会话 |
| 8 | lz4 的 Java 帧解码（org.lz4:lz4-java） | 未测（结论已足够：体积代价高） |

---

## 9. App 侧落地：自编 zstd 原生库接入（2026-12-09）

> 本文 §3.4 留的坑（「App 侧需要 native zstd 解码器；zstd-jni Maven 无 android 产物」）本轮已填：
> 自行交叉编译 `libzstddsh.so`（arm64-v8a，仅解码器），经 JNI 接进 `TarGzExtractor` 的
> tar 解析流水线，首启支持 `assets/runtime.tar.zst`（保留 `runtime.tar.gz` 回退）。
> **A/B 已在真机跑完**（2026-12-09）：zstd 解压中位 **3959.5 ms** vs gzip **6055.5 ms**（−34.6%，1.53×），
> APK 体积 261,710,669 B vs 332,268,436 B（−21.24%）。见 §9.5/§9.6。

### 9.1 原生库（已真机验证）

| 项 | 值 |
|---|---|
| 路径 | `app/src/main/jniLibs/arm64-v8a/libzstddsh.so`（来源 `native/zstd-android/out/android-arm64/`） |
| 大小 | **115,392 B** |
| sha256 | `de7ccd5a935694b8cf4d012bcc53044a062e0e268768bc6ea4d1c35b4fb28ade` |
| 架构 | `readelf -h`: `Machine: AArch64`；NEEDED 仅 `libc.so / libm.so / libdl.so`（bionic），无 PT_INTERP |
| zstd 版本 | 1.5.7（仅 `lib/common` + `lib/decompress`，`ZSTD_LEGACY_SUPPORT=0`） |
| JNI 符号 | 10 个 `Java_com_dshago_ZstdNative_*`（create/destroy/decompress/frameDone/lastReturnCode/lastZstdError/frameContentSize/decompressAll/reset/version） |
| 构建 | `bash scripts/build-zstd-android.sh`（apt clang + NDK r27c sysroot，`-nostdlib`） |
| 真机解码 | 260,884,503 B `.zst` → 1,154,723,840 B，sha256 `9baa2e9e…d79791` 与容器 `zstd -d -c \| sha256sum` 一致；`zstd-dec` 1.8–4.2 s、JNI 假 env 直调 2.227 s（详见 `native/zstd-android/README.md` §4） |

### 9.2 APK 打包（manual-build.sh 第 6 步）

`scripts/manual-build.sh` 的 python zipfile 组包新增：把 `app/src/main/jniLibs/<abi>/*.so`
以 **`lib/<abi>/<name>.so`、STORED** 写进 APK（`System.loadLibrary("zstddsh")` 依赖该路径）；
同时新增 `ASSETS_DIR` / `JNI_LIBS_DIR` 环境变量覆盖（A/B 用 `ASSETS_DIR=/tmp/assets-zstd`）。

真实输出（`BUILD_DIR=/home/sfghhb/apkbuild-zstd`，构建 exit 0）：

```
==> [6/8] 组包：classes.dex + jniLibs -> base.apk
    assets: /home/sfghhb/work/dsh-ago/app/src/main/assets
added classes.dex -> /home/sfghhb/apkbuild-zstd/unsigned.apk
added lib/arm64-v8a/libzstddsh.so (115392 B, STORED)
==> 完成: /home/sfghhb/apkbuild-zstd/com.dshago.apk
-rw------- 1 cortex cortex 332260244 Dec  9 15:25 /home/sfghhb/apkbuild-zstd/com.dshago.apk
```

APK 内条目（python zipfile 列）：

```
assets/runtime.tar.gz                    size=331464850  stored=True
classes.dex                              size=2172656    stored=False
lib/arm64-v8a/libzstddsh.so              size=115392     stored=True   sha256=de7ccd5a…28ade
```

`classes.dex` 内含 `Lcom/dshago/ZstdNative;`、`Lcom/dshago/ZstdInputStreamNative;` 与
`assets/runtime.tar.zst` / `libzstddsh.so` 字符串（`strings classes.dex | grep ZstdNative` 可见）。

### 9.3 App 侧代码（不改 tar 解析逻辑）

- `app/src/main/java/com/dshago/ZstdNative.kt`（新）
  - `object ZstdNative`：`System.loadLibrary("zstddsh")` + 与 native 符号一一对应的 external 方法；
    加载失败不抛到类初始化（`isAvailable()/loadError()` 可查询），解压路径再给明确异常。
  - `class ZstdInputStreamNative(raw: InputStream)`：**拉式** `java.io.InputStream`，内部 1 MiB
    压缩输入块 + 4 MiB 输出块，`read(byte[],int,int)`/`read()` 按需解码，输入 EOF 后用空 src
    排空到 `lastReturnCode==0`（契约见 `native/zstd-android/README.md` §3），截断抛 `IOException`。
- `app/src/main/java/com/dshago/TarGzExtractor.kt`（改）
  - 删除 zstd-jni / commons-compress 反射探测；`openZstdStream(raw)` 直接用
    `ZstdInputStreamNative(raw)`；缺 `.so` 时 `IllegalStateException` 消息写明修复方式；
    `extractZstd()`/`extractAuto()` 签名与 gzip 回退路径不变（`extract()` 不受影响）。
- `app/src/main/java/com/dshago/FirstRunInitializer.kt`（改）
  - 资产优先级：`runtime.tar.zst`（且 `TarGzExtractor.isZstdDecoderAvailable()`）→
    `runtime.tar.gz` → 旧多文件 `assets/runtime/`；zst 存在但原生库不可用时打日志并回退 gz。
  - 每次解压打一行**可 grep 的计时日志**（logcat tag `dshago`）：
    `[init] 解压完成 <N>ms（<format>，<entries> 条目）`（format = `zstd`/`gzip`，entries 取自 `Stats.totalEntries`）。
  - `.initialized` 标记语义不变（仍写 versionName，升级重跑）。

### 9.4 JVM 级验证（同源码 InputStream 逻辑，非 ART/A/B）

容器 JDK17 + 用**同一份** `zstd_jni.c` 编的 glibc 版 `.so`，直接跑 App 里那份
`ZstdNative.kt`（kotlinc 编译）解码真实包，验证 Java 侧流式契约与 byte[] 搬运：

```
isAvailable=true version=1.5.7
stream: bytes=1154723840 time=2.548s speed=432.2 MB/s   # 256 KiB read() 缓冲
sha256 = 9baa2e9ebadd7ada80bd47e7c01175b2a2730b894dba4d09fff4885059d79791  # 与 zstd -d -c 一致
bytewise: bytes=512000 time=0.395s                      # read() 单字节路径，sha 与原文一致
```

> 这只证明 **Java/Kotlin 侧逻辑与 JNI 契约正确**（含 EOF 排空、截断检测、read 两条路径）；
> 真机 ART 上的耗时和端到端收益仍需 §9.6 的 A/B 实测。

### 9.5 A/B 两个 APK（实测）

| 变体 | 构建命令要点 | APK | 资产 |
|---|---|---|---|
| A：gzip | 默认 `ASSETS_DIR` | **332,268,436 B** | `assets/runtime.tar.gz`（331,468,194 B） |
| B：zstd（采用） | `ASSETS_DIR=/tmp/assets-zstd`（只含 `runtime.tar.zst`） | **261,710,669 B** | `assets/runtime.tar.zst`（260,910,708 B） |

- B 相对 A：**−70,557,767 B（−21.24%）**；两者都含同一 `lib/arm64-v8a/libzstddsh.so`（115,392 B）。
- 两包资产内容一致（同一份 runtime 打 tar，只有压缩容器不同）；`runtime.tar.zst` 为 `zstd -9 -T0`
  **单帧**，流式解码器可直接整包解。
- B 的 APK 里没有 `runtime.tar.gz`；A 的 APK 里没有 `runtime.tar.zst`。

```bash
bash scripts/pack-runtime.sh --zstd --zstd-level 9 --out /tmp/assets-zstd/runtime.tar.zst
ASSETS_DIR=/tmp/assets-zstd BUILD_DIR=/home/sfghhb/apkbuild-ab-b \
  OUT_APK=/home/sfghhb/apkbuild-ab-b/com.dshago.apk bash scripts/manual-build.sh
```

### 9.6 真机 A/B 实测（2026-12-09，首次跑通）

测量口径：`FirstRunInitializer` 的 `[init] 解压完成 <N>ms` **只含解压阶段**（不含同步/启动/等 8080；
同步步骤已停用，见 `docs/KNOWN-LIMITS.md` 12.3）。每轮 `am force-stop` + 删 `files/runtime` 与
`.initialized` + `logcat -c` 后冷启；每次安装后跑 3 轮，共各 6 轮。

```bash
# 设备槽内执行（脚本会自动清状态、抓日志、取中位）
LABEL=gzip bash scripts/zstd-ab.sh 3
LABEL=zstd bash scripts/zstd-ab.sh 3
```

| 变体 | 6 轮原始值（ms） | 中位 | 相对 A |
|---|---|---|---|
| A：gzip | 13453, 5851, 6364, 6260, 5682, 5668 | **6055.5 ms** | — |
| B：zstd | 4258, 3979, 3869, 6024, 3940, 3835 | **3959.5 ms** | **−2096 ms（−34.6%，1.53×）** |

判读：
- 每批第一轮都偏慢（zstd 6024 / gzip 13453），是安装后首次冷启 + dexopt/IO 抖动；**中位数**已把影响压低。
- zstd 的解压优势（−34.6%）与 §3.3 native 解码 2.77× 同向，但端到端只拿到 1.53× —— 因为写 6.3 万个文件
  的 IO/元数据开销吃掉了部分收益（与 §3.3「端到端 1.14–1.38×」的结论一致）。
- 结论：**采用 zstd**（体积 −21.2% + 首启解压 −34.6%），保留 gzip 回退路径（资产不存在时自动回退）。

### 9.7 最终打包（已切换）

`app/src/main/assets/` 现只保留 `runtime.tar.zst`（gzip 资产已移到 `/tmp/assets-backup/`），
默认 `bash scripts/manual-build.sh` 即产出 zstd 版 APK（≈262 MB）。若现场需要 gzip 兼容包：

```bash
bash scripts/pack-runtime.sh                 # 重新生成 assets/runtime.tar.gz（与 .zst 可共存）
# 注意：两者共存时 FirstRunInitializer 优先 .zst；APK 体积会多 316 MB，不建议一起打
```
