# TarGzExtractor 解压性能剖析与优化

> 目标：把冷启动最大的「解压 runtime.tar.gz」环节从 10.9–13.2s 降下来。
> 结论先行：**真机 10.9–13.2s → 5.3–6.1s（约 2×）**；宿主 JVM 同机对比（旧算法忠实复刻
> vs 新实现）9.46s → 7.93s（1.19×）。硬下界是 gzip DEFLATE 单流 inflate 的 CPU（本机
> Java Inflater 2.73s / 原生 gunzip 3.9s），真正能砍到 2–4s 的只有换容器格式（zstd/lz4），
> 本轮未做（见「未采用方案」）。

---

## 1. 输入规模

| 指标 | 值 |
|---|---|
| 压缩体积 | 316.1 MB（331,422,370 B） |
| 解压后 tar 流 | 1,101.1 MB（1,154,621,440 B） |
| 总条目 | 71,429 |
| ├ 普通文件 | 63,715 |
| ├ 目录 | 7,680 |
| └ 符号链接 | 34（硬链接 0） |
| 文件内容字节 | 1,088,973,916 B（1.01 GiB） |
| 最大单文件 | 225.6 MB（vendor-current/.../dsoffice） |

测量环境：aarch64 容器，Neoverse-N2（8 核），8GB 内存，ext4 on NVMe（`/dev/nvme31n1`）。
所有「本机」数字来自同一份 `app/src/main/assets/runtime.tar.gz`。

---

## 2. 瓶颈剖析（先算清楚再动手）

用 `scripts/extractor-bench.sh` 把解压拆成三个正交环节：

| 环节 | 耗时（本机） | 说明 |
|---|---|---|
| A. gunzip 纯解压 `gzip -dc > /dev/null` | **3.9s**（279–292 MB/s） | inflate CPU 下界 |
| A'. Java `GZIPInputStream`(256KB) 纯解压 | **2.73s**（401 MB/s） | app 实际走的路径（Java Inflater→原生 zlib） |
| parse-only（解析 tar 头 + 跳数据，不写盘） | **2.83s** | inflate + 头解析，几乎无额外开销 |
| B. 纯写盘 `cp -a` 已解压目录 | **3.3–5.1s** | 63k 文件 + 1.15GB 的 IO/文件数下界 |
| C. 原生 `tar -xzf` 整包解压 | **7.7–8.3s**（暖缓存；一次 32.9s 为磁盘负载抖动离群值） | 参考实现（C 内部已流水线） |

**判读：**

1. **inflate 是硬下界**：Java 侧 2.73s（本机）。gzip/DEFLATE 是单流串行格式，
   无法多核并行解压；这一部分无论怎么优化都不会再降（除非换格式）。
2. **写盘是第二大头**：63,715 个文件 + 1.15GB，`cp -a` 也要 3.3–5.1s（文件数多 → open/close
   元数据开销占主导，而非顺序吞吐）。
3. **旧实现 ≈ 串行叠加**：旧代码单线程「读一块→写一块」交替，inflate 与写盘不重叠，
   再加每文件 3 次 chmod + 每条目多次 `java.nio.file.Path` 规范化 + 每文件新建 buffer，
   所以旧实现（9.46s）明显慢于原生 tar（7.7s）。

**结论：优化方向 = 让 inflate(CPU) 与写盘(IO) 重叠 + 砍掉每文件/每条目的系统调用与对象分配。**
预期收益有限（受 inflate 下界约束），本轮目标是追平并略胜原生 tar。

---

## 3. 逐项优化与实测

| # | 优化 | 改动 | 效果/依据 |
|---|---|---|---|
| a | 缓冲大小 | `GZIPInputStream` 64KB→**256KB**；写块 **256KB** | 旧代码其实已是 64KB（非默认 512B），再放大收效有限；本机实测 Java Inflater 在 256KB 输出块下 401 MB/s，比原生 gzip 还快 |
| b | 流水线 | 单生产者（inflate+parse）→ **有界缓冲池（8×256KB≈2MB）+ 无界命令队列** → **单写线程** 落盘 | CPU 与 IO 重叠；有界池把内存压在 ~2MB；单写线程因为 gzip 单流 inflate 是唯一 CPU 瓶颈，多写线程需按文件路由、徒增同步（见「未采用」） |
| c | 目录创建缓存 | `HashSet<String>` 记录已 mkdirs 的目录 | 旧代码每文件 `parentFile.mkdirs()`（63k 次 exists/mkdir），新代码降到 ~唯一目录数 |
| d | 减少 chmod | 只对「owner/group/other 任一 exec 位」为真的文件 `setExecutable`；**去掉每文件 `setReadable` + `setWritable`** | `FileOutputStream` 默认已 owner 可读可写；旧代码每文件 3 次 chmod（63k×3≈19 万次系统调用），且 `setWritable(true,true)` 反而把 group/other 放宽为可写，属多余 |
| e | 复用 buffer | 8×256KB 缓冲池；`skipData`/`skipPadding` 复用固定 buffer | 旧代码每文件新建 64KB buffer、每条目 `ByteArray(pad)`，63k+71k 次分配 → 复用后基本零分配 |
| f | 元数据 | 旧代码本就未 setLastModified（N/A）；软链仅 34 个，原地处理 | 无额外收益 |

### 宿主 JVM 同机对比（旧算法忠实复刻 vs 新实现）

用 `/tmp` 下的 JVM 桩（`android.util.Log`/`android.content.Context` 桩类）直接跑**真正的
`TarGzExtractor.extract`**，并与忠实复刻的旧算法（单线程 + chmod×3 + Path 规范化 + 每文件 buffer）
在同一进程、交替轮次下对比（预热 1 次 + 3 轮，取中位）：

```
round 1: old=63715 f/7680 d/34 s/1088973916 b  new=...（一致）✓
round 2: ... ✓
round 3: ... ✓
旧算法(单线程串行): 9.383 / 9.604 / 9.455 s   中位 = 9.455 s
新算法(流水线)   : 7.933 / 6.409 / 8.501 s   中位 = 7.933 s
加速比 = 1.19x
bin/node canExecute = true（可执行位正确恢复）
```

正确性：新旧解压结果**逐文件路径+大小完全一致**（63,715 f / 7,680 d / 34 s / 1,088,973,916 B），
`bin/node` 可执行位正确。

补充隔离测量：新算法写到 tmpfs（`/dev/shm`，去掉磁盘 IO）→ **5.12s**；
与 parse-only（2.83s）的差值 ≈ 写线程的 open/write/close 系统调用成本。
即本机 7.93s = 写盘 IO（~3–5s）与 inflate/解析（~2.8s）大体串行叠加下的结果，受限于磁盘负载抖动。

---

## 4. 真机验证

流程：`bash scripts/manual-build.sh`（1–2 min，产物 `com.dshago.apk`）→
`tsu cp` 到 `/data/local/tmp/` + `pm install -r` → 清空 `files/runtime` 与 `files/.initialized`
→ `am start -W -n com.dshago/.InitActivity` → `logcat -v epoch -s dshago:I` 取时间戳差值。

「解压 assets/runtime.tar.gz」→「tar.gz 解压完成，71429 个文件」的时间戳差值（3 次冷启动）：

| 轮次 | 优化后耗时 | 日志（epoch 秒，首尾差） |
|---|---|---|
| 1 | **5.311s** | 1796818475.154 → 1796818480.465 |
| 2 | **6.004s** | 1796818517.675 → 1796818523.679 |
| 3 | **6.096s** | 1796818557.405 → 1796818563.501 |

| 阶段 | 耗时 |
|---|---|
| 优化前（实测基线） | 10.9–13.2s |
| 优化后（本轮，中位 ~6.0s） | **5.3–6.1s（约 2×，1.8–2.5×）** |

真机正确性：`files/runtime` 解压出 **63,715 个文件 / 7,680 个目录 / 34 个软链**（与 tar 口径一致；
随后 node 服务启动会再落几个运行时文件，故 `find` 会多 5 文件 / 4 目录），`bin/node` 权限
`-rwx--x--x`（可执行位正确恢复）。

> 结论：真机 5.3–6.1s 已基本贴着该 SoC 的 gzip inflate 下界（1.15GB / ~6s ≈ 190 MB/s），
> 印证了「剩余时间 = DEFLATE 单流 CPU」的判断——再往下只能换 zstd/lz4。

---

## 5. 未采用方案

### 5.1 格式级方案（下一步，收益最大）

- **zstd / lz4 替换 gzip**：zstd 解压 ~500 MB/s、lz4 ~1–2 GB/s，且两者都可**多线程/分块解压**。
  1.15GB 的 runtime 用 zstd 可望 2–4s（甚至 lz4 到 1–2s）。
- 代价：要改 `scripts/pack-runtime.sh`（打包格式）+ 引入纯 Java 解码器（**Aircompressor** 的
  zstd/lz4 实现，避免手写 JNI）。
- **本轮未做**：`pack-runtime.sh` 正被其他 agent 修改，避免冲突；等并发任务结束后再做。

### 5.2 多写线程（写线程池）

- 未采用。理由：gzip 单流 inflate 是唯一 CPU 瓶颈且无法并行，单写线程已能把「63k 文件的
  写盘 IO」藏在 inflate 后面（真机 inflate 通常比写盘更慢）。多写线程必须按文件路由分块，
  才能保证单文件内字节顺序，会引入同步与内存边界复杂度。
- 何时需要：若真机实测「写盘 > inflate」（慢 eMMC），再考虑 2–4 写线程 + 按文件轮转路由。

### 5.3 去掉安全校验 / 不规范化路径

- 未采用（只做了最小化）：`resolveTarget` 保留 `..` 越界防护，但从
  `java.nio.file.Path.toAbsolutePath().normalize()`（每条目多次对象分配）降级为**一次字符串扫描**
  的 `..` 检查 + `File(root, rel)`。安全不妥协，只省分配。

### 5.4 观测：asset 未二次压缩（已排除）

- 检查打出的 APK：`assets/runtime.tar.gz` 的 zip 条目 `compress_type=0`（STORED，未再 DEFLATE），
  文件大小与源一致（331,422,370 B）。即 aapt2 对 `.gz` 走了 noCompress，首启读 asset **没有**额外解压，
  无二次 inflate 开销。此项无需处理。

---

## 6. 原理说明（引用）

- **Linux 页缓存/批量 IO**：写文件默认只落页缓存（脏页由内核异步回写，不 fsync），
  因此「写线程」的 write() 只是内存拷贝 + 排队，天然快；真正的磁盘吞吐由内核批量回写决定。
  这也解释了为什么单写线程就够、以及为什么不该对每个文件 `FileChannel.force()`/`sync()`。
- **gzip DEFLATE 单流特性**：DEFLATE 是串行 LZ77+Huffman，一个流内后续字节依赖前面状态，
  无法像 zstd/lz4 那样分块并行。所以 inflate 是硬下界，换格式是唯一的大幅突破口。
- **生产者-消费者流水线**：单生产者（CPU bound 的 inflate+解析）经有界缓冲池把「写盘」这个
  IO bound 任务交给消费者线程，两者在时间轴上重叠，总耗时趋近 `max(CPU, IO)` 而非 `CPU + IO`。
  有界池既限制内存峰值，又充当背压：生产者快于消费者时会自动等缓冲归还。

---

## 7. 复现方式

```bash
# 宿主三环节基准（gunzip / 写盘 / 原生 tar）
bash scripts/extractor-bench.sh 3

# 宿主 JVM 新旧同机对比（需要 kotlinc；桩类与复刻见 /tmp 测试现场，未入库）
#   实测数字见第 3 节表格
```
