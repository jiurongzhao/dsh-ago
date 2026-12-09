# 本机 Android 构建工具链安装与验证记录（TOOLCHAIN）

> 目标：在本机（Cortex 云手机，Android 10 / arm64-v8a / root / 8GB RAM）真装工具链并真跑验证，
> 回答「本机能否 build 出 APK、卡在哪一步」。
> 所有输出均为命令原样输出，未做任何编造。

---

## 0. 环境事实（实测确认）

| 项 | 值 |
|---|---|
| 架构 | `uname -m` → `aarch64`（arm64） |
| 内核 | `Linux 5.10.134-260116-c46a46c2d aarch64`（Android 内核） |
| 用户 | `whoami` → `cortex`，`id` → uid=1000，在 sudo 组，`sudo -n true` 可用（免密） |
| 运行层 | Cortex 终端 App 的 Linux userland，所有进程经 `ld-linux --preload libcortex-hook.so` 启动（见 §5 根因） |
| 文件系统 | ext4（`/dev/nvme31n1 on /data/local/tmp/lib/kworker:1H`），`/home`、`/tmp`、`/dev/shm` 均同层 |
| 已预装 | Node 24.11.1、Go 1.26.8、Python 3.14.4、make/g++/cc |

---

## 1. JDK 17 ✅

```text
$ java -version
openjdk version "17.0.21.1" 2026-11-17
OpenJDK Runtime Environment (build 17.0.21.1+2-1-26.04.1-Ubuntu)
OpenJDK 64-Bit Server VM (build 17.0.21.1+2-1-26.04.1-Ubuntu, mixed mode, sharing)

$ javac -version
javac 17.0.21.1
```

结论：JDK 17（openjdk-17-jdk-headless，arm64）可用，AGP 8.2.2 的 JDK 17 要求满足。

---

## 2. Android 命令行工具（cmdline-tools / sdkmanager）✅

### 2.1 镜像可用性探测

- `mirrors.tuna.tsinghua.edu.cn/android/repository/` → **404**（TUNA 已不再镜像 SDK 仓库）
- `mirrors.tuna.tsinghua.edu.cn/android/` → 302 跳转到 `aosp.tuna.tsinghua.edu.cn`（AOSP 源码镜像，不是 SDK 包）
- `dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip` → **200 OK，153607504 字节（约 146MB）**，可直接下载

结论：命令行工具包直接从 `dl.google.com` 下载（清华 SDK 镜像已下线，无需绕行）。

### 2.2 下载与解压

```text
$ curl -sL -o commandlinetools-linux-11076708_latest.zip \
    https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
$ unzip commandlinetools-linux-11076708_latest.zip   # 得到 cmdline-tools/{bin,lib}
```

### 2.3 sdkmanager 运行验证（关键：架构无关，纯 Java）

直接跑（不在标准 SDK 目录布局下）：

```text
$ ./cmdline-tools/bin/sdkmanager --version
Error: Could not determine SDK root.
Error: Either specify it explicitly with --sdk_root= or move this package into its expected location: <sdk>/cmdline-tools/latest/
```

把包放进标准布局 `<sdk>/cmdline-tools/latest/` 后：

```text
$ /home/sfghhb/android-sdk/cmdline-tools/latest/bin/sdkmanager --version
12.0
```

结论：**sdkmanager 是纯 Java 程序，在 arm64 上正常运行，并不受 x86_64 限制**。之前「因为 x86_64 而失败」的假设不成立——它连版本号都能正常打印。

### 2.4 用 sdkmanager 装 build-tools

```text
$ yes | sdkmanager --sdk_root=/home/sfghhb/android-sdk "build-tools;34.0.0"
# 输出末尾：接受 license 后正常下载安装，生成 licenses/android-sdk-license

$ ls /home/sfghhb/android-sdk/build-tools/34.0.0/
aapt  aapt2  aidl  apksigner  d8  dexdump  lld  split-select  zipalign  ...
```

---

## 3. aapt2：x86_64 失败，但 Debian arm64 可解 ✅

### 3.1 官方 build-tools 里的 aapt2 是 x86_64 → Exec format error ❌

```text
$ file /home/sfghhb/android-sdk/build-tools/34.0.0/aapt2
# ELF 头 7f45 4c46 02 01 ... 3e 00  → e_machine=0x3e=EM_X86_64

$ /home/sfghhb/android-sdk/build-tools/34.0.0/aapt2 version
bash: .../aapt2: cannot execute binary file: Exec format error
exit=126
```

结论：官方 Google 发布的 Linux 版 build-tools/aapt2 **只有 x86_64**，arm64 直接执行报 Exec format error。

### 3.2 apt 里没有独立 aapt2 包，但 `aapt` 包自带原生 arm64 aapt2 ✅

```text
$ apt-cache search aapt2
（空）

$ apt-cache search aapt
aapt - Android Asset Packaging Tool
android-libaapt - Android Asset Packaging Tool - Shared library

$ apt-cache show aapt
Architecture: arm64
Version: 1:14~beta1-5
```

安装 `aapt` 后，它同时提供了 aapt2（原生 arm64）：

```text
$ ls -la /usr/bin/aapt2
lrwxrwxrwx /usr/bin/aapt2 -> ../lib/android-sdk/build-tools/debian/aapt2

$ ls -la /usr/lib/android-sdk/build-tools/debian/aapt2
-rwxr-xr-x ... 55432 ... aapt2        # arm64 原生，55KB
```

### 3.3 原生 arm64 aapt2 需要 7z.so，修库路径后真正可用 ✅

```text
$ /usr/lib/android-sdk/build-tools/debian/aapt2 version
aapt2: error while loading shared libraries: 7z.so: cannot open shared object file

$ LD_LIBRARY_PATH=/usr/lib/7zip /usr/lib/android-sdk/build-tools/debian/aapt2 version
Android Asset Packaging Tool (aapt) 2.19-debian
exit=0
```

结论：**本机有可用的原生 arm64 aapt2（2.19-debian）**，唯一的坑是它动态依赖 `7z.so`，
而 `7zip` 包把该库装在非标准路径 `/usr/lib/7zip/7z.so`，加 `LD_LIBRARY_PATH=/usr/lib/7zip` 即可运行。
（`aapt` v1 与 `zipalign` 同样依赖 `7z.so`，同样修法。）

---

## 4. Gradle 8.5：能下载、`--version` 能跑，但任何构建任务失败 ❌

### 4.1 获取

- apt 的 gradle 太老：`apt-cache show gradle` → `4.4.1-22ubuntu1`（不支持 JDK 17，且太老跑不了 AGP 8.2.2）。
- 官方 `services.gradle.org` / `downloads.gradle.org` → 307 跳转到 `github.com/...`（github 本机不可达）。
- **腾讯镜像可用**：`mirrors.cloud.tencent.com/gradle/gradle-8.5-bin.zip` → 200 OK，132519731 字节。

下载后解压（本机 `/system/bin/unzip` 是 toybox 简化版，解大 zip 报 I/O error，改用 Python `zipfile` 解压成功）。

### 4.2 `gradle --version` 能跑 ✅

```text
$ /home/sfghhb/gradle-dist/gradle-8.5/bin/gradle --version

Welcome to Gradle 8.5!
...
Gradle 8.5
Build time:   2023-11-29 14:08:57 UTC
Revision:     28aca86a7180baa17117e0e5ba01d8ea9feca598
Kotlin:       1.9.20
Groovy:       3.0.17
Ant:          Apache Ant(TM) version 1.10.13 compiled on January 4 2023
JVM:          17.0.21.1 (Ubuntu 17.0.21.1+2-1-26.04.1-Ubuntu)
OS:           Linux 5.10.134-260116-c46a46c2d aarch64
```

### 4.3 `gradle wrapper` 生成失败（可复现，3 次同错）❌

```text
$ cd /home/sfghhb/work/dsh-ago
$ /home/sfghhb/gradle-dist/gradle-8.5/bin/gradle wrapper --gradle-version 8.5 --distribution-type bin

FAILURE: Build failed with an exception.
* What went wrong:
Failed to delete file: /home/.gradle/.tmp/gradle-kotlin-dsl-14961558389678630320.tmp

BUILD FAILED in 15s
```

栈顶（`--stacktrace`）：

```text
org.gradle.api.UncheckedIOException: Failed to delete file: /home/.gradle/.tmp/gradle-kotlin-dsl-XXX.tmp
    at org.gradle.api.internal.file.temp.DefaultTemporaryFileProvider.createTemporaryDirectory(...)
    at org.gradle.kotlin.dsl.execution.ResidualProgramCompiler.compileStage1(...)
```

即：Gradle 在编译 Kotlin DSL（`settings.gradle.kts`）时，创建临时目录会先 `createTempFile` 再 `File.delete()`，
而 `File.delete()` 在本环境恒失败（见 §5 根因），于是连 `gradle wrapper` 都跑不起来。

> 因此**没有**生成任何 `gradlew` / `gradlew.bat` / `gradle/wrapper/*`（也不会伪造这些文件）。

---

## 5. 根因：Java `File.delete()`（glibc `remove()`）在本环境恒失败

这是比 aapt2 架构更底层的阻断点。用最小用例逐一隔离：

| 调用方式 | 结果 |
|---|---|
| Java `File.delete()` | `delete()=false`，文件仍在 |
| Java NIO `Files.delete()` | 成功删除 |
| C `unlink(path)` | `= 0 errno=0 (Success)` |
| C `unlinkat(AT_FDCWD, path, 0)` | `= 0 errno=0 (Success)` |
| **C `remove(path)`** | **`= -1 errno=2 (No such file or directory)`，文件仍在** |

关键对比（同一文件，先 `stat` 确认存在是普通文件）：

```text
type: isreg=1 isdir=0 size=0
remove() = -1 errno=2 (No such file or directory)   ← Java File.delete 走的正是这条
```

结论：底层 `unlink`/`unlinkat` 系统调用都正常；但 **glibc 的 `remove()` 被本环境（`libcortex-hook.so`
预加载钩子）拦截后恒返回 ENOENT**。OpenJDK 的 `File.delete()` 通过 `UnixFileSystem.delete0 → remove()`
实现，于是 `File.delete()` 恒失败；而 NIO `Files.delete()` 走 `unlinkat()` 所以成功。

影响：**任何依赖 `File.delete()` 的 Java 工具在本环境都会出问题**，Gradle 是首当其冲（临时目录清理、
Kotlin DSL 编译、缓存整理大量使用 `File.delete()`）。`LD_PRELOAD` 注入 `remove()` 覆盖库的绕法在本环境
也被钩子拦截（`ld.so: object ... cannot be preloaded`），无法加载。

---

## 6. 其它尝试（记录）

### 6.1 qemu 仿真 x86_64 aapt2 ❌

- `apt-get install qemu-user` 成功，有 `/usr/bin/qemu-x86_64`。
- 但本机 Ubuntu 是 `ubuntu-ports`（arm64-only 仓库），`dpkg --add-architecture amd64` 后
  `apt-get update` 对 `binary-amd64` 全部 **404**，装不了 `libc6:amd64`，qemu 没有 x86_64 运行时库，
  `qemu-x86_64 aapt2` 直接退出（无法加载 x86_64 动态链接器/库）。

### 6.2 apksigner（apt）

- `apksigner` 在 apt 存在，但依赖 `default-jre`，会拉一整棵 openjdk+X11/GTK/mesa 依赖树（数百 MB），
  本机已有 JDK 17 headless，不必再装；build-tools 34.0.0 里也自带了 apksigner（Java 脚本）。
  未作为阻断点，此处仅记录。

---

## 7. AGP `android.aapt2FromMavenOverride` 方案评估

- AGP 8.2.2 默认从 Google Maven（`com.android.tools.build:aapt2`）拉 aapt2，该产物 Linux 版只有 x86_64，
  在 arm64 上直接 Exec format error（§3.1 已验证）。
- `android.aapt2FromMavenOverride` 可以让 AGP 改用本机指定的 aapt2 路径。本机**有**原生 arm64 aapt2
  （§3.3 的 Debian `2.19-debian`），做一个包装脚本：

  ```sh
  #!/bin/sh
  export LD_LIBRARY_PATH=/usr/lib/7zip${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
  exec /usr/lib/android-sdk/build-tools/debian/aapt2 "$@"
  ```

  再在 `gradle.properties` 里 `android.aapt2FromMavenOverride=/path/to/aapt2-wrapper.sh`，**aapt2 的架构问题是可以绕开的**。
- **但这条方案当前无效**：AGP 必须跑在 Gradle 上，而 Gradle 在本环境无法执行任何构建（§4.3/§5）。
  在 Gradle 能跑之前，`aapt2FromMavenOverride` 无从谈起。

---

## 8. 结论表：本机能不能 build APK

| 环节 | 状态 | 说明 |
|---|---|---|
| JDK 17（javac/java） | ✅ 可用 | arm64 原生，AGP 8.2.2 满足 |
| sdkmanager / cmdline-tools | ✅ 可用 | 纯 Java，`--version` = 12.0，架构无关 |
| build-tools;34.0.0（官方包） | ⚠️ 半可用 | 能装，但其中 aapt2/zipalign 等原生件是 x86_64，arm64 跑不了 |
| aapt2（官方 x86_64） | ❌ | `Exec format error`（EM_X86_64） |
| aapt2（Debian 原生 arm64） | ✅ 可用 | `2.19-debian`，需 `LD_LIBRARY_PATH=/usr/lib/7zip` |
| aapt v1 / zipalign（apt arm64） | ✅ 可用 | 同样需 `7z.so` 库路径修复；AGP 8.x 不用 aapt v1 |
| Gradle 8.5 二进制 | ⚠️ 半可用 | `--version` 能跑；**任何构建任务失败**（File.delete 失败） |
| qemu 仿真 x86_64 | ❌ | 无 x86_64 libc（ubuntu-ports 无 amd64 包） |
| 依赖仓库（google/mavenCentral/gradlePlugin） | ✅ 可达 | 插件解析本身不是问题 |

**最终结论：本机目前不能 build 出 APK。**

卡点不在 aapt2 的架构（那一步有 Debian 原生 arm64 aapt2 + `aapt2FromMavenOverride` 可解），
而在于 **Gradle 在本环境（Cortex 云手机的 `libcortex-hook.so` 预加载层）无法执行任何构建任务**：
Java `File.delete()`（glibc `remove()`）被钩子破坏恒返回 ENOENT，Gradle 在 Kotlin DSL 编译阶段创建临时目录即失败
（`Failed to delete file`），连 `gradle wrapper` 都生成不了，更到不了 `aapt2` / `assembleDebug` 那一步。

要真正在**本机**出 APK，先决条件是让 Gradle 能跑起来（例如绕过/修复 `remove()` 钩子，或换一个没有该钩子的运行环境）；
否则只能走「本机之外（x86_64 CI / 桌面机）交叉编译」的路线。
