# native/zstd-android —— Android/arm64 (bionic) zstd 解码库

为 App 侧 `.tar.zst` runtime 准备的**自编 zstd 原生解码库**（zstd-jni 的 Maven 产物没有
Android 原生库，`/system/lib64/libzstd.so` 也不存在，只能自己交叉编译）。

只做原生库：`libzstddsh.so`（JNI）+ 两个独立验证程序。**不改 App 源码**；App 侧接入
（`app/src/main/jniLibs/arm64-v8a/libzstddsh.so` + `ZstdNative.kt` + `TarGzExtractor`
识别 zstd magic）是后续任务。

## 1. 产物

| 文件 | 大小 | 说明 |
|---|---|---|
| `out/android-arm64/libzstddsh.so` | 115,392 B | JNI 库，`System.loadLibrary("zstddsh")`；导出 10 个 `Java_com_dshago_ZstdNative_*` |
| `out/android-arm64/zstd-dec` | 103,232 B | 独立可执行解码器（同一 `libzstd` 解码对象静态链入），不装 App 即可在真机验证 |
| `out/android-arm64/zstd-session-test` | 9,936 B | dlopen `.so` + 检查 JNI 符号 + 用 C 核心流式解码 |
| `out/android-arm64/zstd-jni-test` | 11,976 B | 假 `JNIEnv` 直接调用 `Java_com_dshago_ZstdNative_*`（走真实 byte[] 搬运逻辑） |

中间产物在 `build/`（zstd 源码、`libzstd-decode.a`、obj），可随时删除/重建。

构建脚本：`scripts/build-zstd-android.sh`（约 11 s，依赖主机 clang/lld + NDK r27c sysroot）。

## 2. 构建

```bash
bash scripts/build-zstd-android.sh                 # 编 4 个产物 + 静态校验
bash scripts/build-zstd-android.sh --clean         # 清 build/ 与 out/ 重编
bash scripts/build-zstd-android.sh --device /tmp/runtime-test.tar.zst   # 追加真机验证
```

环境变量（可选）：`SYSROOT=/tmp/android-sysroot`、`NDK_ZIP=/tmp/android-ndk-r27c-linux.zip`、
`ZSTD_TGZ=<tarball>`、`BUILTINS=<libclang_rt.builtins-aarch64-android.a>`、`API=28`、`OUT=<dir>`。

脚本会复用已解包的 sysroot / 已下载的 NDK zip / zstd 源码；缺失时自动下载
（zstd 源码经 `ghfast.top` 镜像，NDK 走 dl.google.com，备用腾讯镜像）。

### 为什么必须交叉编译（与 docs/ANDROID-ADDON-BUILD.md 一致）

主机 clang 默认目标 `aarch64-unknown-linux-gnu`（glibc），产物 NEEDED 是
`libc.so.6`/`libstdc++.so.6`，bionic 进程加载不了。必须：

```
clang --target=aarch64-linux-android28 --sysroot=<NDK r27c sysroot> -fuse-ld=lld ...
```

主机 clang 对 android 三元组默认仍加 `-lgcc`（NDK sysroot 没有），链接要
`-nostdlib` + 手动列 crt 对象 + `-lc -lm -ldl` + NDK `libclang_rt.builtins-aarch64-android.a`。
共享库用 `crtbegin_so.o/crtend_so.o`；可执行用 `crtbegin_dynamic.o/crtend_android.o`
（NDK r27 的 `_start` 在 `crtbegin_dynamic.o` 里）。

解码器只编 `lib/common/*.c` + `lib/decompress/*.c`（`ZSTD_LEGACY_SUPPORT=0`、
`ZSTD_DISABLE_ASM`），不需要 compressor/dictBuilder。产物 NEEDED 只有
`libc.so / libm.so / libdl.so`，无 `PT_INTERP`（共享库）。

## 3. JNI API（`com.dshago.ZstdNative`）

Kotlin 侧（静态方法或实例方法都行——JNI 函数名/描述符相同）：

```kotlin
class ZstdNative {
    companion object {
        init { System.loadLibrary("zstddsh") }
        external fun create(): Long
        external fun destroy(h: Long)
        external fun decompress(h: Long, src: ByteArray, srcLen: Int, dst: ByteArray): Int
        external fun frameDone(h: Long): Int
        external fun lastReturnCode(h: Long): Int
        external fun lastZstdError(h: Long): Int
        external fun frameContentSize(src: ByteArray, len: Int): Long
        external fun decompressAll(src: ByteArray, len: Int): ByteArray?
        external fun version(): String
    }
}
```

语义：

- `create()` → 会话句柄（0 = 失败，通常是 OOM）；`destroy(h)` 释放。
- `decompress(h, src, srcLen, dst)` → 本次写入 `dst` 的字节数；负数为错误：
  `-1` 参数/句柄错误、`-2` 内存不足、`-3` zstd 解码错误（用 `lastZstdError()`
  取 `ZSTD_ErrorCode` 枚举，20 = `corruption_detected`，70 = `dstSize_tooSmall`）。
  **传入的 `src[0..srcLen)` 一定被完整消费或缓存进会话**，不会丢数据；`dst` 可以
  用任意大小（建议 256 KB–4 MB），一次调用写满后剩余压缩字节留在会话里等下次调用。
- `frameDone(h)` → 1 表示一帧已完整解完（可继续喂下一帧，多帧拼接无需 reset）。
- `lastReturnCode(h)` → `ZSTD_decompressStream` 最近返回值；**0 = 帧结束**，非 0
  表示还需要更多输入（读完全部输入后仍非 0 ⇒ 包被截断）。
- `frameContentSize(src,len)` → 帧头里的解压后大小；`-1` = 未知，`-2` = 错误。
- `decompressAll(src,len)` → 一次性解压（内容大小已知时直接分配；未知时流式增长）。
  会 `malloc` 全量解压结果，**仅适合小数据**；249 MB 大包必须用 stream API。
- `version()` → `"1.5.7"`。

### 调用模板（流式解压 .tar.zst）

```kotlin
val h = ZstdNative.create()
try {
    val inBuf = ByteArray(1 shl 20)   // 1 MiB 压缩输入
    val outBuf = ByteArray(4 shl 20)  // 4 MiB 解压输出
    var n: Int
    while (input.read(inBuf).also { n = it } > 0) {
        var w = ZstdNative.decompress(h, inBuf, n, outBuf)
        check(w >= 0) { "zstd error ${ZstdNative.lastZstdError(h)}" }
        if (w > 0) out.write(outBuf, 0, w)
    }
    // 输入读完后必须排空：carry 里可能还有未消费的压缩字节
    while (ZstdNative.frameDone(h) == 0) {
        val w = ZstdNative.decompress(h, ByteArray(0), 0, outBuf)
        check(w >= 0)
        if (w == 0) break
        out.write(outBuf, 0, w)
    }
    check(ZstdNative.frameDone(h) == 1) { "truncated .zst" }
} finally {
    ZstdNative.destroy(h)
}
```

> 注意 `decompress(h, src, 0, dst)`：`src` 传空数组、`srcLen=0` 用于排空。

## 4. 独立验证（不装 APK，真机 bionic）

```bash
# 造真实测试包（约 249 MB；容器有 zstd CLI）
bash scripts/pack-runtime.sh --zstd --zstd-level 9 --out /tmp/runtime-test.tar.zst
# 一键：编译 + 推送 /data/local/tmp + 设备侧解码 + 与容器 zstd 解码对照 sha256
bash scripts/build-zstd-android.sh --device /tmp/runtime-test.tar.zst
```

脚本做 4 层验证（全部在设备 Android 10/API29/arm64 上，`tsu -c`，清掉 glibc 的
`LD_LIBRARY_PATH/LD_PRELOAD`）。**以下是 2026-12-09 真实运行输出**：

测试包：`/tmp/runtime-test.tar.zst` = 260,884,503 B（`scripts/pack-runtime.sh --zstd --zstd-level 9`），
解压后 1,154,723,840 B。容器参考：

```
$ zstd -q -d -c /tmp/runtime-test.tar.zst | sha256sum
9baa2e9ebadd7ada80bd47e7c01175b2a2730b894dba4d09fff4885059d79791  -
```

1. `zstd-dec` 独立可执行解码器：

```
zstd-dec: in=260884503 out=1154723840 last_ret=0
zstd-dec 耗时 4.215 s（同包多次实测 1.8–4.2 s，随设备负载浮动）
sha256 = 9baa2e9ebadd7ada80bd47e7c01175b2a2730b894dba4d09fff4885059d79791  ✓ 与容器一致
```

2. `zstd-session-test`（`dlopen` `.so` + 全部 JNI 符号检查 + C 核心流式解码）：

```
lib loaded: /data/local/tmp/zstddsh-verify/libzstddsh.so (zstd 1.5.7), JNI symbols: OK
zstd-session-test: in=260884503 out=1154723840 frame_done=1 last_ret=0
sha256 = 9baa2e9ebadd7ada80bd47e7c01175b2a2730b894dba4d09fff4885059d79791  ✓
```

3. `zstd-jni-test stream`（假 `JNIEnv`，直接调用 `Java_com_dshago_ZstdNative_*`，
   App 真正会走的 byte[] 路径）：

```
zstd=1.5.7
jni-stream: in=260884503 out=1154723840 frame_done=1 last_ret=0
jni stream 耗时 2.227 s
sha256 = 9baa2e9ebadd7ada80bd47e7c01175b2a2730b894dba4d09fff4885059d79791  ✓
```

4. `zstd-jni-test all`（`decompressAll` + `frameContentSize`，262,144 B 随机小帧）：

```
jni-all: compressed=262163 frameContentSize=262144
jni-all: decompressed=262144
sha256 = 599993e59dbf3046a272e232bc71d501d881713e80bfb15efb8b35159d060fc5  ✓ 与原文一致（输入是 /dev/urandom，逐次不同）
```

产物静态信息（同样真实输出）：

```
$ readelf -h out/android-arm64/libzstddsh.so | grep Machine
  Machine:                           AArch64
$ readelf -h out/android-arm64/zstd-dec | grep Machine
  Machine:                           AArch64
$ readelf -d out/android-arm64/libzstddsh.so | grep -E 'NEEDED|SONAME'
 (NEEDED)  Shared library: [libc.so]
 (NEEDED)  Shared library: [libm.so]
 (NEEDED)  Shared library: [libdl.so]
 (SONAME)  Library soname: [libzstddsh.so]
$ ls -l out/android-arm64   # 115,392 / 103,232 / 9,936 / 11,976 B
$ sha256sum out/android-arm64/*
de7ccd5a935694b8cf4d012bcc53044a062e0e268768bc6ea4d1c35b4fb28ade  libzstddsh.so
53b1944720434ff2252cae370c35374b675d3022f0dcdaa693cd2be08ca3131a  zstd-dec
4f13d20ccbb4e69c0d675e6a85b45e5174b089846bc135cdb938c9099fe5dba0  zstd-session-test
f228ceb93cfa7066792421df5e8162f26a376b3fd0d68bf826ab61f99b0fa19c  zstd-jni-test
```

（同一脚本多次构建，zstd-dec / zstd-session-test / zstd-jni-test 的 sha256 完全一致；
libzstddsh.so 在加入「排空时不清空 src 数组」的健壮性修复前后各构建过多次，同版本源码构建结果一致。）

## 5. 已知限制

- **JNI 层未在真实 JVM/App 内验证**（本环境无法不装 APK 起 ART）。第 3 项用假
  `JNIEnv` 覆盖了 JNI 导出函数与 byte[] 搬运逻辑，剩余风险只在 App 侧
  `System.loadLibrary` 放置路径与 Kotlin 声明签名（对照本文 §3 即可）。
- 只编了解码器；App 侧打包仍用容器 `zstd` CLI（不需要设备端压缩）。
- 设备端验证产物会推到 `/data/local/tmp/zstddsh-verify/`，脚本结束自动清理（`KEEP=1` 保留）。
- 未改 App 源码/manual-build.sh/pack-runtime.sh/docs；App 接入需另行把
  `libzstddsh.so` 放进 `app/src/main/jniLibs/arm64-v8a/`（APK 里自动打包，无需
  `android:extractNativeLibs` 特殊处理），并写 `ZstdNative.kt`。
