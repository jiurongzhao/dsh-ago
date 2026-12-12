# 手工构建 com.dshago APK（绕过 Gradle）

本文记录在不使用 Gradle 的前提下，纯手工打出可安装、可启动的 `com.dshago` APK 的
完整流程。所有输出均为本机真实输出（含失败与踩坑）。

## 0. 环境事实（实测）

| 项 | 值 |
|---|---|
| JDK | OpenJDK 17.0.21.1（`java -version` / `javac 17.0.21.1`） |
| SDK 根目录 | `/home/sfghhb/android-sdk` |
| sdkmanager | `/home/sfghhb/android-sdk/cmdline-tools/latest/bin/sdkmanager`（12.0） |
| android.jar | `/home/sfghhb/android-sdk/platforms/android-34/android.jar` |
| aapt2 | Debian `aapt` 包自带 arm64 版 `/usr/bin/aapt2`，版本 `2.19-debian`，必须 `LD_LIBRARY_PATH=/usr/lib/7zip` |
| aapt2（官方） | `build-tools/34.0.0/aapt2` 是 x86_64，`Exec format error`，不可用 |
| d8 / apksigner / zipalign | `/home/sfghhb/android-sdk/build-tools/34.0.0/`（d8 是脚本+jar，架构无关，可用） |
| kotlinc | `/home/sfghhb/kotlinc-1.9.22/kotlinc/bin/kotlinc`，`kotlinc-jvm 1.9.22 (JRE 17.0.21.1)` |
| keytool | `/usr/bin/keytool` |
| zip 命令 | **没有**（只有 Android `/system/bin/unzip`，且对本地文件报 `I/O error`）→ 用 `python3 zipfile` |
| python3 | 3.14.4 |
| 真机 root | `tsu`（`/usr/local/bin/tsu`）；容器内 `su` 只是容器 root |
| Gradle | **禁用**（Cortex 钩子破坏 glibc `remove()`，`File.delete()` 恒 false） |

## 1. 安装 android-34 平台

```bash
SDK=/home/sfghhb/android-sdk
"$SDK/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$SDK" "platforms;android-34"
```

真实输出（无报错，退出码 0）：

```
=== EXIT: 0 ===
```

确认 android.jar：

```
$ find $SDK/platforms -name android.jar
/home/sfghhb/android-sdk/platforms/android-34/android.jar
```

## 2. 下载并解压 Kotlin 编译器（经 gh-proxy）

GitHub 直连不通，用 `https://gh-proxy.com/<原始 github url>` 前缀。

```bash
curl -sS -L --max-time 900 -o /home/sfghhb/kotlin-compiler-1.9.22.zip \
  "https://gh-proxy.com/https://github.com/JetBrains/kotlin/releases/download/v1.9.22/kotlin-compiler-1.9.22.zip"
```

**踩坑 1：本机 `/system/bin/curl` 写文件损坏。** 前 60 秒能收到 60MB/91MB，但写文件时失败：

```
curl: (23) Failed writing body (0 != 1369)
```

（`/home/sfghhb` 磁盘 53GB 空闲、`dd` 写 100MB 正常，排除磁盘问题；`curl -o /dev/null`
能收数据，但 `-o 文件` 报写体失败，判定为 Android 版 curl 的 bug。）改用 python3 urllib：

```python
import urllib.request
url='https://gh-proxy.com/https://github.com/JetBrains/kotlin/releases/download/v1.9.22/kotlin-compiler-1.9.22.zip'
r=urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent':'Mozilla/5.0'}), timeout=600)
open('/home/sfghhb/kotlin-compiler-1.9.22.zip','wb').write(r.read())
```

结果：`91026092` 字节。

**踩坑 2：本机 `/system/bin/unzip` 也坏。** 直接 `unzip` 报：

```
unzip: couldn't open /home/sfghhb/kotlin-compiler-1.9.22.zip: I/O error
```

改用 python3 zipfile 解压（`zipfile.testzip()` 返回 `None` = 无坏文件，共 127 个条目）：

```bash
python3 -c "import zipfile; zipfile.ZipFile('.../kotlin-compiler-1.9.22.zip').extractall('/home/sfghhb/kotlinc-1.9.22')"
```

验证：

```
$ /home/sfghhb/kotlinc-1.9.22/kotlinc/bin/kotlinc -version
info: kotlinc-jvm 1.9.22 (JRE 17.0.21.1+2-1-26.04.1-Ubuntu)
```

## 3. 简化 app/（去掉 androidx）

只改 `app/` 下文件：

1. `app/src/main/AndroidManifest.xml`：
   - 主题 `@style/Theme.AppCompat.NoActionBar` → `@android:style/Theme.Material.NoActionBar`
   - 根 `<manifest>` 补 `package="com.dshago"`（**必需**，见踩坑 3）
2. `app/src/main/java/com/dshago/MainActivity.kt`：
   - `extends androidx.appcompat.app.AppCompatActivity` → `extends android.app.Activity`
   - `android.app.ActivityView` 是 `@hide` API，公开 `android.jar` 里没有（见踩坑 4），改用反射访问 + 失败降级 WebView
3. `app/build.gradle.kts`：删除 `androidx.appcompat` / `androidx.core` 依赖引用

其余 5 个类（AssetExtractor / ChromiumProvisioner / EmbeddedChromium / RootBootstrap /
RootNodeLauncher）逻辑保持不变。

**踩坑 3：`aapt2 link` 报 `error: <manifest> must have a 'package' attribute`。**
AGP8 用 `namespace`，但裸 `aapt2` 只认 manifest 的 `package` 属性，补上即可。

**踩坑 4：`kotlinc` 报 `unresolved reference: ActivityView`。**
`android.app.ActivityView` 是 `@hide`，`android.jar` 里 5720 个类中搜不到
（`ActivityOptions` 有、`ActivityView` 无）。Gradle 也编不过；改为
`Class.forName("android.app.ActivityView")` 反射构造，任何异常降级系统 WebView。

## 4. scripts/manual-build.sh

脚本见 `scripts/manual-build.sh`，流程：

```
aapt2 link(生成 base.apk + resources.arsc + R.java)
  -> javac R.java -> kotlinc 编译 6 个 Kotlin 文件
  -> d8 转 classes.dex（必须带上 kotlin-stdlib，见踩坑 5）
  -> python3 zipfile 把 classes.dex 塞进 base.apk
  -> keytool 生成 keystore -> apksigner 签名 -> apksigner verify
```

关键命令与真实输出：

```bash
# aapt2 link
LD_LIBRARY_PATH=/usr/lib/7zip /usr/bin/aapt2 link \
  -o "$BUILD_DIR/base.apk" \
  -I /home/sfghhb/android-sdk/platforms/android-34/android.jar \
  --manifest app/src/main/AndroidManifest.xml \
  -A app/src/main/assets \
  --java "$BUILD_DIR/gen" \
  --min-sdk-version 29 --target-sdk-version 34 --version-code 1 --version-name 0.1.0
```
```
note: including /home/sfghhb/android-sdk/platforms/android-34/android.jar.
note: linking package 'com.dshago' using package ID 7f.
note: collapsing resource versions for minimum SDK 29.
note: writing AndroidManifest.xml to archive.
note: writing resources.arsc to archive.
```

```bash
# kotlinc（-classpath 只需 android.jar，无 androidx）
kotlinc -classpath android.jar -d classes/ app/src/main/java/com/dshago/*.kt
```
产出 7 个 .class（6 个类 + `MainActivity$Companion`）。

```bash
# d8（逐个 .class 传入 + kotlin-stdlib）
build-tools/34.0.0/d8 --release --lib android.jar --output dex/ \
  $(find classes -name '*.class') \
  kotlinc/lib/kotlin-stdlib.jar \
  kotlinc/lib/kotlin-stdlib-jdk7.jar \
  kotlinc/lib/kotlin-stdlib-jdk8.jar
```

```bash
# keytool（口令不要写进仓库；下面的 $KS_PASS 由你自己 export）
keytool -genkeypair -v -keystore /home/sfghhb/dshago.keystore -alias dshago \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -storepass "$KS_PASS" -keypass "$KS_PASS" \
  -dname "CN=DSH AGO, OU=Dev, O=DSH, L=Cloud, ST=Cloud, C=CN"
```
```
Generating 2,048 bit RSA key pair and self-signed certificate (SHA256withRSA) with a validity of 10,000 days
[Storing /home/sfghhb/dshago.keystore]
```

```bash
# apksigner
build-tools/34.0.0/apksigner sign --ks /home/sfghhb/dshago.keystore \
  --ks-key-alias dshago --ks-pass "pass:$KS_PASS" --key-pass "pass:$KS_PASS" \
  --out com.dshago.apk unsigned.apk
build-tools/34.0.0/apksigner verify --verbose com.dshago.apk
```
```
Verifies
Verified using v3 scheme (APK Signature Scheme v3): true
Number of signers: 1
```

> ⚠️ 旧版本本节曾把签名口令明文写在文档里（该口令已随公开仓库泄露）。**若你用过这枚 keystore，
> 请重新生成并换掉**：`keytool -genkeypair ... -storepass "$KS_PASS"`，口令只经环境变量传入，
> 不要提交、不要写进任何脚本或文档。

最终产物：

```
-rw------- 1 cortex cortex 610846 Dec  9 07:56 /home/sfghhb/apkbuild/com.dshago.apk
```

APK 内容（`python3 zipfile` 列出）：

```
AndroidManifest.xml 2920
resources.arsc 40
assets/chromium/README.txt 299
assets/runtime/README.txt 327
classes.dex 2025868      # 含 kotlin-stdlib
META-INF/DSHAGO.SF 607
META-INF/DSHAGO.RSA 1329
META-INF/MANIFEST.MF 480
```

### 踩坑 5：`NoClassDefFoundError: kotlin.jvm.internal.Intrinsics`

第一次打包漏了 kotlin-stdlib，安装后 `am start` 崩溃：

```
E AndroidRuntime: FATAL EXCEPTION: main
E AndroidRuntime: java.lang.NoClassDefFoundError: Failed resolution of: Lkotlin/jvm/internal/Intrinsics;
E AndroidRuntime: 	at com.dshago.RootBootstrap.init(Unknown Source:2)
E AndroidRuntime: Caused by: java.lang.ClassNotFoundException: kotlin.jvm.internal.Intrinsics
```

Kotlin 代码依赖 `kotlin-stdlib.jar`（`kotlin.jvm.internal.Intrinsics` 等运行时类）。
Gradle 的 kotlin-android 插件会自动带 stdlib，手工打包必须把
`kotlinc/lib/kotlin-stdlib.jar`（+ jdk7/jdk8）一起喂给 `d8` 编进 classes.dex。

### 踩坑 6：`d8` 不接受目录、也不接受空格拼接的单个参数

```
# 传目录 → com.android.tools.r8.internal.Sb: Unsupported source file type
# 传 "a.class b.class ..."（一个带空格的字符串）→ java.nio.file.NoSuchFileException
```

必须逐个 `.class` 文件作为独立参数传入（脚本里用 `find -print0` + bash 数组）。

### 踩坑 7：签名不匹配导致 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`

把 keystore 放在 `BUILD_DIR` 里会被脚本开头的 `rm -rf "$BUILD_DIR"` 删掉重生成，
每次签名随机变。修复：keystore 固定放 `/home/sfghhb/dshago.keystore`（BUILD_DIR 之外），
已存在则复用，保证可覆盖安装。

## 5. 真机安装与启动验证

`pm install` 读不到容器内的 `/home/...` 路径（system_server 看不到容器挂载），
必须先 `tsu` 拷到 `/data/local/tmp/`：

```bash
tsu -c "cp /home/sfghhb/apkbuild/com.dshago.apk /data/local/tmp/com.dshago.apk && chmod 644 /data/local/tmp/com.dshago.apk"
tsu -c "pm install -r /data/local/tmp/com.dshago.apk"
```
```
Success
```

```bash
pm list packages | grep dshago
```
```
package:com.dshago
```

```bash
tsu -c "pm path com.dshago"
```
```
package:/data/app/com.dshago-IaYMNqUu_n37oy7-qEC5eg==/base.apk
```

```bash
tsu -c "am start -n com.dshago/.MainActivity"
```
```
Starting: Intent { cmp=com.dshago/.MainActivity }
```

启动后（无显示环境，以返回码/日志为准）：

```bash
tsu -c "pidof com.dshago"
# 14405   （进程存活）

tsu -c "logcat -d | grep -iE 'Displayed|ActivityViewVirtualDisplay'"
# I ActivityTaskManager: Displayed com.dshago/.MainActivity: +146ms
# I DisplayManagerService: Display device added: DisplayDeviceInfo{"ActivityViewVirtualDisplay@182349489" ... owner com.dshago (uid 10101) ...}
```

无 `FATAL EXCEPTION`，`MainActivity` 处于 TaskRecord 中，进程保持运行。

### 踩坑 8：运行时 `FileNotFoundException: /data/local/tmp/dsh-ago/...`

`RootNodeLauncher` 会把 assets/runtime 释放到 `/data/local/tmp/dsh-ago`，该目录要求 root
创建（`/data/local/tmp` 是 `drwxrwx--x shell:shell`，普通 app uid 无写权限）。应用自身靠
`RootBootstrap.init` 的 `su` 来 `mkdir -p + chmod 777`，但：
1. `init` 是异步 Thread，与 `ensure` 的释放存在竞态；
2. 无显示环境下 Magisk 的 `su` 授权弹窗无法点击，`su` 拿不到 root，`mkdir` 失败。

真实崩溃日志（`am start` 后进程 `has died`）：

```
E AndroidRuntime: FATAL EXCEPTION: Thread-3
E AndroidRuntime: java.io.FileNotFoundException: /data/local/tmp/dsh-ago/README.txt: open failed: ENOENT (No such file or directory)
E AndroidRuntime: 	at com.dshago.AssetExtractor.copyTree(AssetExtractor.kt:35)
E AndroidRuntime: 	at com.dshago.RootNodeLauncher.ensure$lambda$1(RootNodeLauncher.kt:29)
```

验证时用真机 root `tsu` 预置该目录（等价于应用内 `su` 本应做的事），应用即可正常启动：

```bash
tsu -c "mkdir -p /data/local/tmp/dsh-ago && chmod 777 /data/local/tmp/dsh-ago"
```

之后 `am start` → `pidof` 有值、`Displayed +146ms`、assets 成功释放
（`/data/local/tmp/dsh-ago/README.txt` 由 uid 10101 写入），不再崩溃。

### 踩坑 9：空的 `.gitkeep` 资产被 aapt2 跳过

最初 `assets/runtime/`、`assets/chromium/` 只有 0 字节 `.gitkeep`，`aapt2 -A` 直接跳过，
APK 里没有任何 assets。于是 `AssetExtractor` 对不存在的 `runtime` 目录报：

```
java.io.FileNotFoundException: runtime
	at android.content.res.AssetManager.nativeOpenAsset(Native Method)
	at com.dshago.AssetExtractor.copyTree(AssetExtractor.kt:26)
```

修复：放一个非空的 `README.txt` 占位文件（`app/src/main/assets/runtime/README.txt`、
`app/src/main/assets/chromium/README.txt`），aapt2 才会把 assets 打进 APK。

## 6. 结论

- **APK 产出**：`/home/sfghhb/apkbuild/com.dshago.apk`，**610846 字节**（约 597 KiB），
  含 classes.dex（2.0 MB，含 kotlin-stdlib）+ 占位 assets，`apksigner verify` 通过（v3 签名）。
- **安装成功**：`pm install -r` 返回 `Success`，`pm list packages` 可见 `com.dshago`。
- **启动成功**：`am start` 返回 `Starting: Intent { cmp=com.dshago/.MainActivity }`，
  `Displayed com.dshago/.MainActivity: +146ms`，进程存活，ActivityView VirtualDisplay 成功创建。
- **遗留卡点**：应用完整功能（内置 Chromium + node/DSH runtime）依赖 assets 里真实的
  `chromium/browser.apk` 与 `runtime/`（node + server + vendor），当前仓库只有占位文件；
  且运行时依赖 root 创建 `/data/local/tmp/dsh-ago`，无显示环境需用 `tsu` 预置该目录。
