#!/usr/bin/env bash
#
# manual-build.sh — 绕过 Gradle，纯手工打出可安装的 com.dshago APK
#
# 环境前提（实测）：
#   - JDK 17、keytool
#   - android-sdk：platforms;android-34 + build-tools;34.0.0（d8 / apksigner / zipalign）
#   - aapt2：用 Debian `aapt` 包自带的 arm64 aapt2（/usr/bin/aapt2），
#     必须 LD_LIBRARY_PATH=/usr/lib/7zip；官方 x86_64 aapt2 会 Exec format error
#   - kotlinc：kotlin-compiler-1.9.22.zip 解压而来（经 gh-proxy 下载）
#   - python3（本机 zip 命令不可用，用 zipfile 打包）
#   - 绝对不要用 Gradle（Cortex 钩子破坏 glibc remove()，File.delete() 恒 false）
#
# 流程：
#   aapt2 compile（把 res/ 编译成 .flat 资源包）
#     -> aapt2 link（生成 base.apk + resources.arsc + R.java，-R 带上资源包）
#     -> javac R.java -> kotlinc 编译全部 Kotlin 文件（classpath 带上已生成的 R.class）
#     -> d8 转 classes.dex
#     -> python zipfile 把 classes.dex + jniLibs/*.so（lib/<abi>/，STORED）塞进 base.apk
#     -> keytool 生成 keystore -> apksigner 签名 -> apksigner verify
#
set -euo pipefail

# ---------- 可覆盖路径 ----------
REPO="${REPO:-/home/sfghhb/work/dsh-ago}"
SDK="${ANDROID_SDK_ROOT:-/home/sfghhb/android-sdk}"
KOTLINC="${KOTLINC:-/home/sfghhb/kotlinc-1.9.22/kotlinc/bin/kotlinc}"
KOTLIN_LIB="${KOTLIN_LIB:-$(dirname "$KOTLINC")/../lib}"
AAPT2="${AAPT2:-/usr/bin/aapt2}"
AAPT2_LD="${AAPT2_LD:-/usr/lib/7zip}"
BUILD_DIR="${BUILD_DIR:-/home/sfghhb/apkbuild}"
OUT_APK="${OUT_APK:-$BUILD_DIR/com.dshago.apk}"

APP_DIR="$REPO/app"
MANIFEST="$APP_DIR/src/main/AndroidManifest.xml"
SRC_DIR="$APP_DIR/src/main/java/com/dshago"
# assets 目录可覆盖（A/B 用：只含 runtime.tar.zst 的资产目录，见 docs/STARTUP-LEVERS.md）
ASSETS_DIR="${ASSETS_DIR:-$APP_DIR/src/main/assets}"
# 原生库目录：打包时以 lib/<abi>/<name>.so 放进 APK（System.loadLibrary 从 APK 解出）
JNI_LIBS_DIR="${JNI_LIBS_DIR:-$APP_DIR/src/main/jniLibs}"
RES_DIR="$APP_DIR/src/main/res"

ANDROID_JAR="$SDK/platforms/android-34/android.jar"
BT="$SDK/build-tools/34.0.0"
KEYSTORE="${KEYSTORE:-/home/sfghhb/dshago.keystore}"
# 口令不入库：由环境变量传入（旧版本这里硬编码了 dshago123，已随公开仓库泄露，请轮换 keystore）。
# 不设 KS_PASS 时产出未签名 APK —— CI 会在后续步骤用 release/debug key 签名，
# 本地手工构建则可用 apksigner 自己签（见 docs/MANUAL-BUILD.md）。
KS_PASS="${KS_PASS:-}"
KS_ALIAS="dshago"

if [ -z "$KS_PASS" ]; then
  echo "提示：KS_PASS 未设置，将产出【未签名】APK（CI 会在后续步骤签名）。" >&2
  echo "      本地要签名：export KS_PASS=... 后重跑（口令不要写进仓库/文档）。" >&2
fi

echo "==> 清理并创建构建目录: $BUILD_DIR"
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/gen" "$BUILD_DIR/classes" "$BUILD_DIR/dex"

# 1. aapt2 compile：把 res/（values/strings.xml、xml/accessibility_service_config.xml 等）
#    编译成 .flat 资源包，供 link 使用。无 res 则跳过（保持兼容）。
echo "==> [1/8] aapt2 compile res"
RES_FLAT=""
if [ -d "$RES_DIR" ] && [ -n "$(ls -A "$RES_DIR" 2>/dev/null)" ]; then
  LD_LIBRARY_PATH="$AAPT2_LD" "$AAPT2" compile --dir "$RES_DIR" -o "$BUILD_DIR/res.zip"
  # 注意：主资源用「位置参数」传给 link（-R 是 overlay 语义，会报 override 错误）
  RES_FLAT="$BUILD_DIR/res.zip"
else
  echo "（无 res/ 资源，跳过 compile）"
fi

# 2. aapt2 link：生成 base.apk（编译后的 AndroidManifest + resources.arsc）和 R.java
echo "==> [2/8] aapt2 link（-A $ASSETS_DIR）"
LD_LIBRARY_PATH="$AAPT2_LD" "$AAPT2" link \
  -o "$BUILD_DIR/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$MANIFEST" \
  $RES_FLAT \
  -A "$ASSETS_DIR" \
  --java "$BUILD_DIR/gen" \
  --min-sdk-version 28 \
  --target-sdk-version 28 \
  --version-code 1 \
  --version-name 0.3.42

# 3. javac 编译 aapt2 生成的 R.java（R 含 R.string.* / R.xml.* 等资源 id）
echo "==> [3/8] javac R.java"
javac -d "$BUILD_DIR/classes" "$BUILD_DIR/gen/com/dshago/R.java"

# 4. kotlinc 编译全部 Kotlin 文件（无 androidx，仅依赖 android.jar + 已生成的 R.class）
#    注意：classpath 必须带上 $BUILD_DIR/classes，否则引用了 R.string.* 的 Kotlin 会
#    unresolved reference: R。
echo "==> [4/8] kotlinc"
"$KOTLINC" -J-Xmx3g -classpath "$ANDROID_JAR:$BUILD_DIR/classes" -d "$BUILD_DIR/classes" "$SRC_DIR"/*.kt

# 5. d8 把所有 .class 转成 classes.dex
#    注意：d8 不接受目录，也不接受空格拼接成的单个参数，必须逐个 .class 文件传入。
#    必须把 kotlin-stdlib 也一起 dex 进去，否则运行时抛
#    NoClassDefFoundError: kotlin.jvm.internal.Intrinsics。
echo "==> [5/8] d8 -> classes.dex"
CLASS_FILES=()
while IFS= read -r -d '' f; do
  CLASS_FILES+=("$f")
done < <(find "$BUILD_DIR/classes" -name '*.class' -print0)
"$BT/d8" --release --lib "$ANDROID_JAR" --output "$BUILD_DIR/dex" \
  "${CLASS_FILES[@]}" \
  "$KOTLIN_LIB/kotlin-stdlib.jar" \
  "$KOTLIN_LIB/kotlin-stdlib-jdk7.jar" \
  "$KOTLIN_LIB/kotlin-stdlib-jdk8.jar"

# 6. 用 python zipfile 把 classes.dex + jniLibs/*.so 塞进 base.apk（本机无 zip 命令）
#    原生库必须位于 APK 的 lib/<abi>/ 下（System.loadLibrary("zstddsh") 会解出
#    lib/arm64-v8a/libzstddsh.so）；用 STORED 存放（.so 已压缩收益小、免解压更稳）。
echo "==> [6/8] 组包：classes.dex + jniLibs -> base.apk"
echo "    assets: $ASSETS_DIR"
cp "$BUILD_DIR/base.apk" "$BUILD_DIR/unsigned.apk"
python3 - "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/dex/classes.dex" "$JNI_LIBS_DIR" <<'PYJNI'
import os, sys, zipfile
apk, dex, jni = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(apk, 'a', compression=zipfile.ZIP_DEFLATED) as z:
    z.write(dex, 'classes.dex')
    print('added classes.dex ->', apk)
    if os.path.isdir(jni):
        for abi in sorted(os.listdir(jni)):
            d = os.path.join(jni, abi)
            if not os.path.isdir(d):
                continue
            for name in sorted(os.listdir(d)):
                # 只收 .so：带版本号的库已在 CI 阶段改名为 lib<name>_<ver>.so
                if not name.endswith('.so'):
                    continue
                src = os.path.join(d, name)
                arc = 'lib/%s/%s' % (abi, name)
                z.write(src, arc, compress_type=zipfile.ZIP_STORED)
                print('added %s (%d B, STORED)' % (arc, os.path.getsize(src)))
PYJNI

# 6b. assets（可选内置模型等）：递归收进 APK 的 assets/ 下；大文件用 STORED
python3 - "$BUILD_DIR/unsigned.apk" "$ASSETS_DIR" <<'PYASSETS'
import os, sys, zipfile
apk, assets = sys.argv[1], sys.argv[2]
if not os.path.isdir(assets):
    print('assets: 目录不存在，跳过')
    raise SystemExit(0)
with zipfile.ZipFile(apk, 'a', compression=zipfile.ZIP_DEFLATED) as z:
    existing = set(z.namelist())
    count = 0
    skipped = 0
    for root, _, files in os.walk(assets):
        for name in sorted(files):
            src = os.path.join(root, name)
            rel = os.path.relpath(src, assets).replace(os.sep, '/')
            arc = 'assets/' + rel
            if arc in existing:
                skipped += 1
                continue
            size = os.path.getsize(src)
            comp = zipfile.ZIP_STORED if size > 8 * 1024 * 1024 else zipfile.ZIP_DEFLATED
            z.write(src, arc, compress_type=comp)
            count += 1
            print('added %s (%d B, %s)' % (arc, size, 'STORED' if comp == zipfile.ZIP_STORED else 'DEFLATED'))
    print('assets total: added=%d skipped=%d' % (count, skipped))
PYASSETS

# 7. keytool 生成签名用的 keystore（已存在则复用，保证可覆盖安装）
if [ -n "$KS_PASS" ]; then
  echo "==> [7/8] keytool 生成 keystore"
  if [ ! -f "$KEYSTORE" ]; then
    keytool -genkeypair -v \
      -keystore "$KEYSTORE" \
      -alias "$KS_ALIAS" \
      -keyalg RSA -keysize 2048 -validity 10000 \
      -storepass "$KS_PASS" -keypass "$KS_PASS" \
      -dname "CN=DSH AGO, OU=Dev, O=DSH, L=Cloud, ST=Cloud, C=CN"
  else
    echo "复用已存在的 keystore: $KEYSTORE"
  fi

  # 8. apksigner 签名 + 校验
  echo "==> [8/8] apksigner 签名 + verify"
  "$BT/apksigner" sign \
    --ks "$KEYSTORE" \
    --ks-key-alias "$KS_ALIAS" \
    --ks-pass "pass:$KS_PASS" \
    --key-pass "pass:$KS_PASS" \
    --out "$OUT_APK" \
    "$BUILD_DIR/unsigned.apk"

  "$BT/apksigner" verify --verbose "$OUT_APK"
else
  echo "==> [7–8/8] 跳过签名（KS_PASS 未设置），输出未签名 APK"
  cp -f "$BUILD_DIR/unsigned.apk" "$OUT_APK"
  echo "未签名产物：$OUT_APK"
fi

echo "==> 完成: $OUT_APK"
ls -la "$OUT_APK"
