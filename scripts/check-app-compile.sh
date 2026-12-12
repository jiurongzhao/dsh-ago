#!/usr/bin/env bash
# 离线 Kotlin 编译校验（不需要 Android SDK / Gradle / 模拟器）。
#
# 用途：改完 app/ 下的 Kotlin 后，在设备本机就能确认「能编过」——包括嵌套注释这种
# 只有编译器才会发现的坑（例如注释里写 `/__dshago/*` 会开出嵌套块注释）。
#
# 依赖（一次性准备，全部可从 Maven Central 拉，GitHub 不可达也能装）：
#   JDK 17+                                  apt-get install openjdk-17-jdk-headless
#   kotlin-compiler-embeddable-1.9.22.jar    org/jetbrains/kotlin/...
#   kotlin-stdlib / script-runtime / reflect / daemon-embeddable / trove4j / annotations
#   android API 34 框架 jar                   org.robolectric:android-all:14-robolectric-10818077
#
# 用法：
#   bash scripts/check-app-compile.sh                 # 默认 /opt/toolchain
#   TOOLCHAIN=/path/to/jars bash scripts/check-app-compile.sh
#
# 退出码：0 = 编译通过；非 0 = 有编译错误（输出直接是 kotlinc 的报错）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TOOLCHAIN="${TOOLCHAIN:-/opt/toolchain}"
APP_SRC="$ROOT/app/src/main/java/com/dshago"
OUT="${OUT:-$(mktemp -d)}"
STUB_SRC="$TOOLCHAIN/stub"
STUB_OUT="$TOOLCHAIN/stubc"

for f in kotlin-compiler.jar android-api34.jar kotlin-stdlib.jar trove4j-1.0.20200330.jar \
         kotlin-daemon-embeddable-1.9.22.jar kotlin-script-runtime-1.9.22.jar \
         kotlin-reflect-1.9.22.jar annotations-13.0.jar; do
  [ -f "$TOOLCHAIN/$f" ] || { echo "缺少 $TOOLCHAIN/$f（见脚本头部注释）" >&2; exit 2; }
done

# 生成 R 的编译期桩：只覆盖源码里用到的 8 个资源 ID（真实构建由 aapt2 生成）
if [ ! -d "$STUB_OUT" ]; then
  mkdir -p "$STUB_SRC/com/dshago" "$STUB_OUT"
  cat > "$STUB_SRC/com/dshago/R.java" <<'JAVA'
package com.dshago;
public final class R {
  public static final class attr { public static final int progressBarStyleHorizontal = 0x7f010001; }
  public static final class drawable { public static final int ic_dialog_info = 0x7f020001; }
  public static final class string {
    public static final int app_name = 0x7f030001;
    public static final int floating_button_text = 0x7f030002;
    public static final int floating_channel_desc = 0x7f030003;
    public static final int floating_channel_name = 0x7f030004;
    public static final int server_channel_desc = 0x7f030005;
    public static final int server_channel_name = 0x7f030006;
  }
}
JAVA
  javac -d "$STUB_OUT" "$STUB_SRC/com/dshago/R.java"
fi

COMPILER_CP="$(ls "$TOOLCHAIN"/kotlin-compiler.jar "$TOOLCHAIN"/kotlin-stdlib.jar \
  "$TOOLCHAIN"/trove4j-*.jar "$TOOLCHAIN"/kotlin-daemon-embeddable-*.jar \
  "$TOOLCHAIN"/kotlin-script-runtime-*.jar "$TOOLCHAIN"/kotlin-reflect-*.jar \
  "$TOOLCHAIN"/annotations-*.jar | tr '\n' ':')"

echo "==> 编译 $APP_SRC（输出 $OUT）"
java -Xmx3g -cp "$COMPILER_CP" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler \
  -classpath "$TOOLCHAIN/android-api34.jar:$TOOLCHAIN/kotlin-stdlib.jar:$TOOLCHAIN/annotations-13.0.jar:$STUB_OUT" \
  -jvm-target 17 -nowarn -d "$OUT" \
  "$APP_SRC"/*.kt 2>&1 | grep -v '^warning: unable to find ' || true

COUNT=$(find "$OUT" -name '*.class' | wc -l)
if [ "$COUNT" -eq 0 ]; then
  echo "编译失败：没有产出 class" >&2
  exit 1
fi
echo "编译通过：$COUNT 个 class"
