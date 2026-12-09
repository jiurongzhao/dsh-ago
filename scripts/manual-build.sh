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
#   aapt2 link(生成 base.apk + resources.arsc + R.java)
#     -> javac R.java -> kotlinc 编译 6 个 Kotlin 文件
#     -> d8 转 classes.dex
#     -> python zipfile 把 classes.dex 塞进 base.apk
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
ASSETS_DIR="$APP_DIR/src/main/assets"

ANDROID_JAR="$SDK/platforms/android-34/android.jar"
BT="$SDK/build-tools/34.0.0"
KEYSTORE="${KEYSTORE:-/home/sfghhb/dshago.keystore}"
KS_PASS="dshago123"
KS_ALIAS="dshago"

echo "==> 清理并创建构建目录: $BUILD_DIR"
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/gen" "$BUILD_DIR/classes" "$BUILD_DIR/dex"

# 1. aapt2 link：生成 base.apk（编译后的 AndroidManifest + resources.arsc）和 R.java
echo "==> [1/7] aapt2 link"
LD_LIBRARY_PATH="$AAPT2_LD" "$AAPT2" link \
  -o "$BUILD_DIR/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$MANIFEST" \
  -A "$ASSETS_DIR" \
  --java "$BUILD_DIR/gen" \
  --min-sdk-version 29 \
  --target-sdk-version 34 \
  --version-code 1 \
  --version-name 0.1.0

# 2. javac 编译 aapt2 生成的 R.java（本工程无自定义资源，R 为空类）
echo "==> [2/7] javac R.java"
javac -d "$BUILD_DIR/classes" "$BUILD_DIR/gen/com/dshago/R.java"

# 3. kotlinc 编译 6 个 Kotlin 文件（无 androidx，仅依赖 android.jar）
echo "==> [3/7] kotlinc"
"$KOTLINC" -classpath "$ANDROID_JAR" -d "$BUILD_DIR/classes" "$SRC_DIR"/*.kt

# 4. d8 把所有 .class 转成 classes.dex
#    注意：d8 不接受目录，也不接受空格拼接成的单个参数，必须逐个 .class 文件传入。
#    必须把 kotlin-stdlib 也一起 dex 进去，否则运行时抛
#    NoClassDefFoundError: kotlin.jvm.internal.Intrinsics。
echo "==> [4/7] d8 -> classes.dex"
CLASS_FILES=()
while IFS= read -r -d '' f; do
  CLASS_FILES+=("$f")
done < <(find "$BUILD_DIR/classes" -name '*.class' -print0)
"$BT/d8" --release --lib "$ANDROID_JAR" --output "$BUILD_DIR/dex" \
  "${CLASS_FILES[@]}" \
  "$KOTLIN_LIB/kotlin-stdlib.jar" \
  "$KOTLIN_LIB/kotlin-stdlib-jdk7.jar" \
  "$KOTLIN_LIB/kotlin-stdlib-jdk8.jar"

# 5. 用 python zipfile 把 classes.dex 塞进 base.apk（本机无 zip 命令）
echo "==> [5/7] 组包：classes.dex -> base.apk"
cp "$BUILD_DIR/base.apk" "$BUILD_DIR/unsigned.apk"
python3 - "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/dex/classes.dex" <<'PY'
import sys, zipfile
apk, dex = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(apk, 'a', compression=zipfile.ZIP_DEFLATED) as z:
    z.write(dex, 'classes.dex')
print('added classes.dex ->', apk)
PY

# 6. keytool 生成签名用的 keystore（已存在则复用，保证可覆盖安装）
echo "==> [6/7] keytool 生成 keystore"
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

# 7. apksigner 签名 + 校验
echo "==> [7/7] apksigner 签名 + verify"
"$BT/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-key-alias "$KS_ALIAS" \
  --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KS_PASS" \
  --out "$OUT_APK" \
  "$BUILD_DIR/unsigned.apk"

"$BT/apksigner" verify --verbose "$OUT_APK"

echo "==> 完成: $OUT_APK"
ls -la "$OUT_APK"
