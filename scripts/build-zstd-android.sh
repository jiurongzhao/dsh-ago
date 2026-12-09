#!/usr/bin/env bash
#
# build-zstd-android.sh
#
# 在 glibc 主机（arm64 Ubuntu）上交叉编译 Android/arm64（bionic）的 zstd 解码库：
#
#   1. libzstddsh.so  —— JNI 库，供 App 里 `System.loadLibrary("zstddsh")` 使用，
#                        导出 Java_com_dshago_ZstdNative_*（com.dshago.ZstdNative）。
#   2. zstd-dec       —— 独立可执行解码器（静态链入同一 libzstd 解码对象），
#                        不装 APK 也能在真机上验证解码正确性。
#   3. zstd-session-test —— dlopen libzstddsh.so 的独立验证程序：检查设备上
#                        .so 可加载、JNI 符号齐全，并用同一条 C 解码路径解真实包。
#   4. zstd-jni-test  —— 用假 JNIEnv 直接调用 Java_com_dshago_ZstdNative_*
#                        （App 真正会走的 JNI byte[] 路径），不装 APK 也能验证。
#
# 为什么必须交叉编译：主机 clang 默认目标 aarch64-unknown-linux-gnu（glibc），
# 产物 NEEDED 是 libc.so.6/libstdc++.so.6，bionic 进程加载不了。必须
# `--target=aarch64-linux-android<API> --sysroot=<NDK sysroot> -fuse-ld=lld`。
# 主机 clang 对 android 三元组默认仍加 -lgcc（glibc 约定，NDK sysroot 里没有），
# 所以链接要 `-nostdlib` + 手动列 crt 对象/系统库 + NDK compiler-rt builtins。
# 详见 docs/ANDROID-ADDON-BUILD.md §2/§4/§6 与 native/zstd-android/README.md。
#
# 用法：
#   bash scripts/build-zstd-android.sh                 # 编译四个产物 + 本机静态校验
#   bash scripts/build-zstd-android.sh --clean         # 清中间目录后重编
#   bash scripts/build-zstd-android.sh --device /tmp/runtime-test.tar.zst
#                                                      # 追加真机解码验证（tsu -c）
#
# 环境变量（均可选）：
#   API=28                  target API level（默认 28；设备是 Android 10/API 29）
#   SYSROOT=/tmp/android-sysroot   已解包的 NDK sysroot（缺失时自动从 NDK zip 抽）
#   NDK_ZIP=/tmp/android-ndk-r27c-linux.zip  NDK r27c zip（缺失时自动下载 664MB）
#   BUILTINS=<path>         libclang_rt.builtins-aarch64-android.a（缺失时自动抽）
#   ZSTD_TGZ=<path>         已下载的 zstd 源码 tarball（缺失时自动下载）
#   OUT=<dir>               产物目录（默认 native/zstd-android/out/android-arm64）
#   KEEP=1                  --device 验证后保留设备侧 /data/local/tmp/zstddsh-verify（默认清理）
#
# 产物：
#   native/zstd-android/out/android-arm64/libzstddsh.so
#   native/zstd-android/out/android-arm64/zstd-dec
#   native/zstd-android/out/android-arm64/zstd-session-test
#   native/zstd-android/out/android-arm64/zstd-jni-test
#
# 只读仓库的其它部分；本脚本只写 native/zstd-android/（build/ 与 out/）。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NATIVE="$(cd "$HERE/../native/zstd-android" && pwd)"

ZSTD_VERSION="${ZSTD_VERSION:-1.5.7}"
API="${API:-28}"
SYSROOT="${SYSROOT:-/tmp/android-sysroot}"
NDK_ZIP="${NDK_ZIP:-/tmp/android-ndk-r27c-linux.zip}"
BUILTINS="${BUILTINS:-/tmp/ndk-builtins/libclang_rt.builtins-aarch64-android.a}"
ZSTD_TGZ="${ZSTD_TGZ:-}"
OUT="${OUT:-$NATIVE/out/android-arm64}"
BUILD="$NATIVE/build"
DL="$BUILD/download"
SRC="$BUILD/zstd-$ZSTD_VERSION"
OBJ="$BUILD/obj"
DEVICE_ZST=""
CLEAN=0

NDK_VERSION_REL="android-ndk-r27c"
NDK_HOST_TAG="linux-x86_64"
ZSTD_URLS=(
  "https://ghfast.top/https://github.com/facebook/zstd/archive/refs/tags/v${ZSTD_VERSION}.tar.gz"
  "https://github.com/facebook/zstd/archive/refs/tags/v${ZSTD_VERSION}.tar.gz"
  "https://codeload.github.com/facebook/zstd/tar.gz/refs/tags/v${ZSTD_VERSION}"
)
NDK_URLS=(
  "https://dl.google.com/android/repository/android-ndk-r27c-linux.zip"
  "https://mirrors.cloud.tencent.com/AndroidSDK/android-ndk-r27c-linux.zip"
)

say()  { printf '\033[1m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die()  { printf '\033[31m错误：%s\033[0m\n' "$*" >&2; exit 1; }
run()  { printf '+ %s\n' "$*"; "$@"; }

usage() { awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --clean) CLEAN=1 ;;
    --device) DEVICE_ZST="${2:?--device 需要 .zst 路径}"; shift ;;
    --out) OUT="${2:?--out 需要目录}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
  shift
done

# ------------------------------------------------------------------ 环境检查
say "检查主机工具链"
for c in clang ld.lld ar python3 tar curl; do
  command -v "$c" >/dev/null 2>&1 || die "缺少 $c（apt-get install -y clang lld binutils python3 tar curl）"
done
info "clang: $(clang --version | head -1)"
info "lld:   $(ld.lld --version | head -1)"
info "目标:  aarch64-linux-android${API}（bionic，非 glibc）"
info "zstd:  v${ZSTD_VERSION}（解码器 only：lib/common + lib/decompress）"

[ "$CLEAN" = 1 ] && { say "清理 $BUILD 与 $OUT"; rm -rf "$BUILD" "$OUT"; }
mkdir -p "$BUILD" "$DL" "$OBJ" "$OUT"

# ------------------------------------------------------------------ 下载函数
fetch() { # $1=dest $2...=候选 URL
  local dest="$1"; shift
  local url tmp="$dest.part"
  if [ -s "$dest" ]; then info "已存在，跳过下载：$dest"; return 0; fi
  for url in "$@"; do
    info "下载：$url"
    # 用 shell 重定向（`>`）而不是 curl -o：本容器的文件钩子会吞掉 curl 的 -o 目标
    # （docs/ANDROID-ADDON-BUILD.md §2 的一致做法）。
    if curl -fL --retry 3 --connect-timeout 20 "$url" > "$tmp"; then
      mv "$tmp" "$dest"
      info "完成：$dest（$(du -h "$dest" | awk '{print $1}')）"
      return 0
    fi
    rm -f "$tmp"
    info "失败，换下一个镜像"
  done
  return 1
}

# ------------------------------------------------------------------ NDK sysroot
extract_ndk() {
  say "从 NDK zip 抽取 sysroot + compiler-rt builtins（python zipfile，toybox unzip 打不开大 zip）"
  python3 - "$NDK_ZIP" "$SYSROOT" "$BUILTINS" <<'PY'
import os, sys, zipfile
zip_path, dest, builtins = sys.argv[1], sys.argv[2], sys.argv[3]
prefix = 'android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/sysroot/'
builtins_in_zip = 'android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/lib/clang/18/lib/linux/libclang_rt.builtins-aarch64-android.a'
z = zipfile.ZipFile(zip_path)
if not os.path.exists(os.path.join(dest, 'usr', 'include', 'jni.h')):
    n = 0
    for name in z.namelist():
        if name.startswith(prefix) and not name.endswith('/'):
            rel = name[len(prefix):]
            out = os.path.join(dest, rel)
            os.makedirs(os.path.dirname(out), exist_ok=True)
            with z.open(name) as s, open(out, 'wb') as d:
                d.write(s.read())
            n += 1
    print('  sysroot 文件数：%d -> %s' % (n, dest))
if not os.path.exists(builtins):
    os.makedirs(os.path.dirname(builtins), exist_ok=True)
    with z.open(builtins_in_zip) as s, open(builtins, 'wb') as d:
        d.write(s.read())
    print('  builtins -> %s' % builtins)
PY
}

if [ -f "$SYSROOT/usr/include/jni.h" ] && [ -f "$BUILTINS" ]; then
  say "复用已解包的 NDK sysroot"
else
  if [ ! -s "$NDK_ZIP" ]; then
    say "下载 Android NDK r27c（664 MB，镜像可达性见 docs/ANDROID-ADDON-BUILD.md）"
    fetch "$NDK_ZIP" "${NDK_URLS[@]}" || die "NDK r27c 下载失败；可手动下载后设 NDK_ZIP=<zip>"
  fi
  extract_ndk
fi
[ -f "$SYSROOT/usr/include/jni.h" ] || die "sysroot 不完整：$SYSROOT（缺 jni.h）"
[ -f "$BUILTINS" ] || die "compiler-rt builtins 缺失：$BUILTINS"
info "sysroot:  $SYSROOT"
info "builtins: $BUILTINS"

# ------------------------------------------------------------------ zstd 源码
if [ -f "$SRC/lib/zstd.h" ]; then
  say "复用 zstd 源码：$SRC"
else
  say "准备 zstd v${ZSTD_VERSION} 源码"
  tgz="${ZSTD_TGZ:-$DL/zstd-$ZSTD_VERSION.tar.gz}"
  if [ ! -s "$tgz" ]; then
    fetch "$tgz" "${ZSTD_URLS[@]}" || die "zstd 源码下载失败；可手动下载后设 ZSTD_TGZ=<tarball>"
  fi
  info "tarball: $tgz（sha256 $(sha256sum "$tgz" | awk '{print $1}')）"
  mkdir -p "$SRC"
  tar -xzf "$tgz" -C "$SRC" --strip-components=1
  [ -f "$SRC/lib/zstd.h" ] || die "解包后找不到 zstd.h：$SRC"
fi
# ------------------------------------------------------------------ 编译
# 目标三元组 + sysroot；解码器不需要 legacy（ZSTD_LEGACY_SUPPORT=0）与 amd64 asm。
CC_BASE=(clang --target="aarch64-linux-android${API}" --sysroot="$SYSROOT" -fuse-ld=lld
         -O2 -fPIC -pthread -DZSTD_LEGACY_SUPPORT=0 -DZSTD_DISABLE_ASM
         -I"$SRC/lib" -I"$SRC/lib/common" -I"$SRC/lib/decompress")
CRT_DIR="$SYSROOT/usr/lib/aarch64-linux-android/$API"
CRT_DYN="$CRT_DIR/crtbegin_dynamic.o";    CRT_END_DYN="$CRT_DIR/crtend_android.o"
CRT_SO="$CRT_DIR/crtbegin_so.o";          CRT_END_SO="$CRT_DIR/crtend_so.o"
LIBDIR_28="-L$CRT_DIR"; LIBDIR_BASE="-L$SYSROOT/usr/lib/aarch64-linux-android"
SYS_LIBS=(-lc -lm -ldl)

say "编译 libzstd 解码对象（12 个 .c）"
for f in "$SRC"/lib/common/*.c "$SRC"/lib/decompress/*.c; do
  [ -f "$f" ] || continue
  run "${CC_BASE[@]}" -c "$f" -o "$OBJ/$(basename "${f%.c}").o"
done
echo + ar rcs "$BUILD/libzstd-decode.a" "$OBJ"/*.o
ar rcs "$BUILD/libzstd-decode.a" "$OBJ"/*.o
info "静态库：$BUILD/libzstd-decode.a（$(du -h "$BUILD/libzstd-decode.a" | awk '{print $1}')）"

say "链接 zstd-dec（可执行，静态链入 libzstd 解码对象）"
run "${CC_BASE[@]}" -nostdlib \
  "$CRT_DYN" "$NATIVE/src/zstd-dec.c" "$BUILD/libzstd-decode.a" \
  "$LIBDIR_28" "$LIBDIR_BASE" "${SYS_LIBS[@]}" "$BUILTINS" "$CRT_END_DYN" \
  -o "$OUT/zstd-dec"

say "链接 libzstddsh.so（JNI 库）"
run "${CC_BASE[@]}" -shared -nostdlib -I"$SYSROOT/usr/include" \
  "$NATIVE/src/zstd_jni.c" "$BUILD/libzstd-decode.a" \
  "$CRT_SO" "$LIBDIR_28" "$LIBDIR_BASE" "${SYS_LIBS[@]}" "$BUILTINS" "$CRT_END_SO" \
  -Wl,-soname,libzstddsh.so -o "$OUT/libzstddsh.so"

say "链接 zstd-session-test（dlopen .so 的独立验证程序）"
run "${CC_BASE[@]}" -nostdlib \
  "$CRT_DYN" "$NATIVE/src/zstd-session-test.c" \
  "$LIBDIR_28" "$LIBDIR_BASE" "${SYS_LIBS[@]}" "$BUILTINS" "$CRT_END_DYN" \
  -o "$OUT/zstd-session-test"

say "链接 zstd-jni-test（假 JNIEnv，直接调用 JNI 导出函数）"
run "${CC_BASE[@]}" -nostdlib -I"$SYSROOT/usr/include" \
  "$CRT_DYN" "$NATIVE/src/zstd-jni-test.c" \
  "$LIBDIR_28" "$LIBDIR_BASE" "${SYS_LIBS[@]}" "$BUILTINS" "$CRT_END_DYN" \
  -o "$OUT/zstd-jni-test"

# ------------------------------------------------------------------ 静态校验
say "静态校验（真实输出）"
for f in "$OUT/zstd-dec" "$OUT/libzstddsh.so" "$OUT/zstd-session-test" "$OUT/zstd-jni-test"; do
  [ -s "$f" ] || die "产物缺失：$f"
  printf '%-22s %10s bytes  %s\n' "$(basename "$f")" "$(stat -c %s "$f")" \
    "$(readelf -h "$f" | awk -F: '/Machine:/{gsub(/^ +/,"",$2); print $2}')"
  [ "$(readelf -h "$f" | awk -F: '/Machine:/{gsub(/^ +/,"",$2); print $2}')" = "AArch64" ] \
    || die "Machine 不是 AArch64：$f"
done
echo "--- libzstddsh.so NEEDED / SONAME"
readelf -d "$OUT/libzstddsh.so" | grep -E 'NEEDED|SONAME' || true
[ "$(readelf -d "$OUT/libzstddsh.so" | grep -c 'libc\.so\.6\|libstdc++\|libgcc')" = 0 ] \
  || die "产物混入 glibc 依赖"
[ "$(readelf -l "$OUT/libzstddsh.so" | grep -c INTERP)" = 0 ] \
  || die "共享库不应有 PT_INTERP"
echo "--- JNI 导出符号（$(nm -D --defined-only "$OUT/libzstddsh.so" | grep -c 'Java_com_dshago_ZstdNative_') 个）"
nm -D --defined-only "$OUT/libzstddsh.so" | grep 'Java_com_dshago_ZstdNative_' | awk '{print $3}'
echo "--- sha256"
sha256sum "$OUT/zstd-dec" "$OUT/libzstddsh.so" "$OUT/zstd-session-test" "$OUT/zstd-jni-test"

# ------------------------------------------------------------------ 可选真机验证
if [ -n "$DEVICE_ZST" ]; then
  say "真机验证（tsu -c；不装 APK、不改 App 数据）"
  [ -f "$DEVICE_ZST" ] || die "测试包不存在：$DEVICE_ZST"
  command -v tsu >/dev/null 2>&1 || die "找不到 tsu（真机验证需要 root shell）"
  command -v zstd >/dev/null 2>&1 || die "真机验证需要主机 zstd（做参考解码与 sha256 对照）"
  DD=/data/local/tmp/zstddsh-verify
  info "准备 $DD"
  tsu -c "rm -rf $DD; mkdir -p $DD" >/dev/null
  for f in zstd-dec libzstddsh.so zstd-session-test zstd-jni-test; do tsu cp "$OUT/$f" "$DD/$f"; done
  tsu cp "$DEVICE_ZST" "$DD/runtime-test.tar.zst"
  tsu -c "chmod 755 $DD/zstd-dec $DD/zstd-session-test $DD/zstd-jni-test $DD/libzstddsh.so"
  RUN="env -u LD_LIBRARY_PATH -u LD_PRELOAD"
  info "容器侧参考：zstd -d -c | sha256sum"
  ref="$(zstd -q -d -c "$DEVICE_ZST" | sha256sum | awk '{print $1}')"
  info "docker/容器 sha256: $ref"

  # 1) 独立可执行解码器 zstd-dec
  info "设备侧 zstd-dec 解码（tsu -c，清掉 glibc 的 LD_LIBRARY_PATH/LD_PRELOAD）"
  tsu -c "s=\$(date +%s.%N); $RUN $DD/zstd-dec $DD/runtime-test.tar.zst $DD/runtime-test.tar; e=\$(date +%s.%N); printf 'zstd-dec 耗时 %.3f s\n' \$(awk -v a=\$s -v b=\$e 'BEGIN{print b-a}')"
  dev="$(tsu -c "sha256sum $DD/runtime-test.tar" | awk '{print $1}')"
  info "设备侧 zstd-dec sha256: $dev"
  [ "$ref" = "$dev" ] || die "zstd-dec sha256 不一致：容器=$ref 设备=$dev"
  info "zstd-dec sha256 一致 ✓"
  tsu -c "rm -f $DD/runtime-test.tar"

  # 2) dlopen .so + C 核心流式会话（10 次 dlopen/dlsym 检查）
  info "设备侧 dlopen libzstddsh.so + JNI 符号检查 + C 核心流式解码"
  tsu -c "$RUN $DD/zstd-session-test $DD/libzstddsh.so $DD/runtime-test.tar.zst $DD/runtime-test-session.tar"
  dev2="$(tsu -c "sha256sum $DD/runtime-test-session.tar" | awk '{print $1}')"
  [ "$ref" = "$dev2" ] || die "session 路径 sha256 不一致：容器=$ref 设备=$dev2"
  info "session 路径 sha256 一致 ✓ ($dev2)"
  tsu -c "rm -f $DD/runtime-test-session.tar"

  # 3) 真 JNI 导出函数（假 JNIEnv + 真实 byte[] 搬运逻辑）流式解码
  info "设备侧 zstd-jni-test version / stream（直接调 Java_com_dshago_ZstdNative_*）"
  tsu -c "$RUN ZSTDDSH_LIB=$DD/libzstddsh.so $DD/zstd-jni-test version"
  tsu -c "s=\$(date +%s.%N); $RUN ZSTDDSH_LIB=$DD/libzstddsh.so $DD/zstd-jni-test stream $DD/runtime-test.tar.zst $DD/runtime-test-jni.tar; e=\$(date +%s.%N); printf 'jni stream 耗时 %.3f s\n' \$(awk -v a=\$s -v b=\$e 'BEGIN{print b-a}')"
  dev3="$(tsu -c "sha256sum $DD/runtime-test-jni.tar" | awk '{print $1}')"
  [ "$ref" = "$dev3" ] || die "jni stream sha256 不一致：容器=$ref 设备=$dev3"
  info "jni stream sha256 一致 ✓ ($dev3)"
  tsu -c "rm -f $DD/runtime-test-jni.tar"

  # 4) JNI decompressAll / frameContentSize（小帧，含内容大小已知路径）
  head -c 262144 /dev/urandom > "$BUILD/small-jni-input.bin"
  zstd -q -19 -c "$BUILD/small-jni-input.bin" > "$BUILD/small-jni-input.zst"
  sref="$(sha256sum "$BUILD/small-jni-input.bin" | awk '{print $1}')"
  tsu cp "$BUILD/small-jni-input.zst" "$DD/small-jni-input.zst"
  tsu -c "$RUN ZSTDDSH_LIB=$DD/libzstddsh.so $DD/zstd-jni-test all $DD/small-jni-input.zst $DD/small-jni-input.out"
  sdev="$(tsu -c "sha256sum $DD/small-jni-input.out" | awk '{print $1}')"
  [ "$sref" = "$sdev" ] || die "jni decompressAll sha256 不一致：$sref vs $sdev"
  info "jni decompressAll sha256 一致 ✓ ($sdev)"

  if [ "${KEEP:-0}" = 1 ]; then
    info "保留设备侧目录：$DD（KEEP=0 可自动清理）"
  else
    tsu -c "rm -rf $DD"
    info "已清理 $DD"
  fi
fi

say "完成"
info "产物目录：$OUT"
info "App 侧下一步：把 libzstddsh.so 放进 app/src/main/jniLibs/arm64-v8a/（或打包 assets），Kotlin 用 System.loadLibrary(\"zstddsh\")"
info "JNI 符号见 native/zstd-android/README.md"
