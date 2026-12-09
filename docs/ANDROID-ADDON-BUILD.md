# Android (bionic/arm64) 原生扩展交叉编译

结论先行：**能在 glibc 容器里交叉编译出 bionic/arm64 的 `require_builtin.node`，并在 Termux bionic node 下加载、启动 DSH。** 实测 `bionic node <dsh>/lib/bin.js --version` 输出 `0.2.3-alpha.4`。

产物已放入：

- NARB local-build 加载路径：
  `vendor-current/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node`
- 独立副本：`server/prebuilt/android-arm64/require_builtin.node`

构建脚本：`scripts/build-android-addon.sh`（一键交叉编译 + 校验 + 安放）。

---

## 1. 为什么必须交叉编译（不能直接用主机 clang）

主机是 **glibc**（Cortex/Ubuntu，aarch64）。`apt install clang` 后的默认目标是
`aarch64-unknown-linux-gnu`，直接 `clang -shared` 出来的 `.node`：

- `PT_INTERP=/lib/ld-linux-aarch64.so.1`（glibc 解释器）；
- `NEEDED` 里是 `libc.so.6` / `libstdc++.so.6`（glibc 命名）。

bionic node 里加载会因缺 `ld-linux` 失败。必须显式：

```
clang++ --target=aarch64-linux-android28 --sysroot=<NDK sysroot> -fuse-ld=lld ...
```

产物为**动态链接** `.so`（`NEEDED` 是 bionic 命名的 `libc.so`/`libm.so`/`libdl.so`/`libc++_shared.so`），
运行期 `libc/libm/libdl` 由 Android 系统提供，`libc++_shared.so` 由 bionic node 自带
`lib/`（RUNPATH `$ORIGIN/../lib`）提供。**不是全静态。**

---

## 2. 工具链与 sysroot 来源

| 项 | 值 |
|---|---|
| 主机 clang | `Ubuntu clang version 21.1.8 (6ubuntu1)`（`sudo apt-get install -y clang lld`） |
| lld | `Ubuntu LLD 21.1.8 (compatible with GNU linkers)`（`/usr/bin/ld.lld`） |
| 目标三元组 | `aarch64-linux-android28`（API 28） |
| node 头文件 | `/opt/node26/include/node`（node 26.14.0，NODE_MODULE_VERSION 147；N-API 跨 libc，头文件可直接用） |
| node-addon-api | **8.9.0**（vendor 里的是 7.1.1，太旧，见 §6） |
| bionic sysroot | Android NDK **r27c**，只抽 `toolchains/llvm/prebuilt/linux-x86_64/sysroot/` |
| compiler-rt | NDK r27c 内 `libclang_rt.builtins-aarch64-android.a`（488 KB，补 `-lgcc` 缺失） |

NDK 下载（664 MB，`curl` 用 `>` 重定向，勿用 `-o`，本容器钩子会吞 `-o`）：

```
curl -fL --retry 3 https://dl.google.com/android/repository/android-ndk-r27c-linux.zip > /tmp/android-ndk-r27c-linux.zip
```

抽 sysroot + compiler-rt builtins（用 python zipfile；容器 toybox `unzip` 打不开大 zip）：

```
python3 - <<'PY'
import zipfile, os
z = zipfile.ZipFile('/tmp/android-ndk-r27c-linux.zip')
prefix = 'android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/sysroot/'
dest = '/tmp/android-sysroot'
for name in z.namelist():
    if name.startswith(prefix) and not name.endswith('/'):
        rel = name[len(prefix):]; out = os.path.join(dest, rel)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with z.open(name) as s, open(out,'wb') as d: d.write(s.read())
os.makedirs('/tmp/ndk-builtins', exist_ok=True)
with z.open('android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/lib/clang/18/lib/linux/libclang_rt.builtins-aarch64-android.a') as s, \
     open('/tmp/ndk-builtins/libclang_rt.builtins-aarch64-android.a','wb') as d:
    d.write(s.read())
PY
```

> sysroot 是目标侧数据（头文件 + aarch64 stub 库），与主机架构无关，arm64 主机可直接用
> linux-x86_64 NDK 里的 sysroot。NDK r27c 只发布 `linux-x86_64` 主机（无 `linux-aarch64`），
> 所以主机 clang 用 apt 装，NDK 只借它的 sysroot + compiler-rt。

---

## 3. 补丁 diff

上游 `scripts/build.ts` 的 `compileArgs()` 对非 darwin/linux 平台会 `throw`。
放行 android 直连构建（补丁已在 `/tmp/narb-src` 应用；实际交叉编译仍走本脚本的直接 clang++，
见 §4）：

```diff
--- a/scripts/build.ts
+++ b/scripts/build.ts
@@ -251,7 +251,11 @@ function compileArgs(includeDir: string): string[] {
   if (process.platform === 'linux') {
     return ['-shared', '-fPIC', '-pthread', ...args];
   }
-  throw new Error(`unsupported platform for direct build: ${process.platform}`);
+  // Android (bionic) direct build: same shared-object flags as Linux. The
+  // toolchain itself is selected via CXX/CXXFLAGS (e.g. clang
+  // --target=aarch64-linux-android28 --sysroot=<ndk sysroot>), so no
+  // platform-specific linker flags are needed here.
+  return ['-shared', '-fPIC', '-pthread', ...args];
 }
```

`runtimeSuffix()` 无需改：对非 darwin/linux/win32 已回退到 `${platform}-${arch}`，
即 `android-arm64`，与 NARB 加载路径一致。

源码无需改：`runtime_probe/platform.cc` 已有 `__linux__ && __aarch64__` 分支（无
`__GLIBC__` 限制）；`native_types.cc:72` 只是 `#elif defined(__linux__)` 返回 `"linux"`
字符串，无 glibc 专有 API；`posix.cc` 只用 `dladdr`（bionic 有）。

---

## 4. 编译命令（本脚本核心）

```bash
clang++ \
  --target=aarch64-linux-android28 \
  --sysroot=/tmp/android-sysroot \
  -fuse-ld=lld \
  -shared -fPIC -pthread \
  -std=c++17 -O2 \
  -Wall -Wextra -Wno-unused-parameter -Wno-cast-function-type-mismatch \
  -fno-exceptions -fvisibility=hidden \
  -DNAPI_VERSION=9 -DNARB_BACKEND=1 -DNARB_PRODUCT=1 \
  -DNODE_ADDON_API_DISABLE_CPP_EXCEPTIONS -DNODE_GYP_MODULE_NAME=require_builtin \
  -I /opt/node26/include/node -I /tmp/naa-8.9.0/package \
  src/node_api_addon.cc src/debug_trace.cc src/native_types.cc src/runtime_symbol.cc \
  src/require_builtin_probe.cc src/runtime_context/{helper,platform,darwin_arm64,darwin_x64,linux_arm64,linux_x64,win32_arm64,win32_x64,win32_ia32}.cc \
  src/runtime_probe/{helper,platform,getter_decoder,posix,win32_common,darwin_arm64,darwin_x64,linux_arm64,linux_x64,win32_arm64,win32_x64,win32_ia32}.cc \
  src/runtime_context/{embedder_data,runtime_profile,runtime_profile_napi}.cc \
  src/runtime_compat_napi.cc \
  -nostdlib \
  /tmp/android-sysroot/usr/lib/aarch64-linux-android/28/crtbegin_so.o \
  -L/tmp/android-sysroot/usr/lib/aarch64-linux-android/28 \
  -L/tmp/android-sysroot/usr/lib/aarch64-linux-android \
  -lc++_shared -lc -lm -ldl \
  /tmp/ndk-builtins/libclang_rt.builtins-aarch64-android.a \
  /tmp/android-sysroot/usr/lib/aarch64-linux-android/28/crtend_so.o \
  -o require_builtin.node
```

要点：

- **`-nostdlib` + 手动列出 crt/libs**：主机 clang 对 android 三元组默认仍加 `-lgcc`
  （glibc 约定，sysroot 里没有），必须 `-nostdlib` 后自己加
  `crtbegin_so.o/crtend_so.o` + `-lc++_shared -lc -lm -ldl` + NDK 的 compiler-rt builtins。
- 源码按 `-DNARB_PRODUCT=1`（require-builtin）/`-DNARB_BACKEND=1`（napi）/`-DNAPI_VERSION=9`
  编译，与官方 `scripts/build.ts` 的 `commonArgs` 完全一致。

---

## 5. 产物校验（真实输出）

### 5.1 `file`

```
/tmp/require_builtin.node: ELF 64-bit LSB shared object, ARM aarch64, version 1 (SYSV), dynamically linked, for Android 28, built by NDK r27c (12479018), BuildID[sha1]=d10099ae9c3b641fa4bc616af82d6a9c6344e178, not stripped
```

（注：容器 toybox `file` 打不开文件，上表用 `sudo apt-get install -y file` 装 GNU file 得到。）

### 5.2 `readelf -l`（无 glibc 解释器）

```
$ readelf -l require_builtin.node | grep -i interp
（无输出 —— 无 PT_INTERP，即无 ld-linux-aarch64.so.1）
```

### 5.3 `readelf -d`（NEEDED 为 bionic 命名）

```
$ readelf -d require_builtin.node | grep NEEDED
 0x0000000000000001 (NEEDED)             Shared library: [libc++_shared.so]
 0x0000000000000001 (NEEDED)             Shared library: [libc.so]
 0x0000000000000001 (NEEDED)             Shared library: [libm.so]
 0x0000000000000001 (NEEDED)             Shared library: [libdl.so]
```

无 `libc.so.6` / `libstdc++.so.6` / `libgcc_s`。

### 5.4 无 glibc 专有符号

```
$ readelf -Ws require_builtin.node | grep -c __libc_start_main   # 0
$ strings require_builtin.node | grep -iE 'ld-linux|libc\.so\.6|libstdc\+\+'  # 无
```

未定义符号里的 `dlsym`/`dladdr` 是 `dlsym@LIBC` / `dladdr@LIBC`（bionic 的 libc 版本命名，
不是 glibc 的 `GLIBC_2.x`）。

---

## 6. 失败原因（过程中踩过的坑）

1. **vendor 里 node-addon-api 是 7.1.1，太旧**。`require_builtin_probe.cc` 用
   `Napi::String::New(env, std::string_view)`，且官方 build.ts 传的
   `NODE_ADDON_API_DISABLE_CPP_EXCEPTIONS` 宏是 8.x 才有的名字。7.1.1 报
   `Exception support not detected` 和 `no matching function for call to 'New'`。
   → 换 node-addon-api **8.9.0**（header-only，`npm` 拉 tarball 即可）。
2. **主机 clang 对 android 三元组默认 `-lgcc`**。sysroot 里没有 `libgcc`，链接报
   `unable to find library -lgcc`。→ `-nostdlib` + 手动加 crt/libs + NDK compiler-rt builtins。
3. **bionic node 在 Cortex 容器里不能直接 exec**。直接跑
   `server/prebuilt/bionic-node/bin/node` 报
   `error while loading shared libraries: .../libc.so: invalid ELF header`
   （glibc ld.so 介入，把 bionic 的 `NEEDED libc.so` 解析到容器 glibc 的 linker-script）。
   且 bionic node 的进程看的是 **Android 真实文件系统视图**（`/home/...` 不存在，要用
   `/data/user/0/org.cortex.terminal/files/cortex/home/...` 绝对路径）。
   → 必须用 `/system/bin/linker64` 直跑并清掉 `LD_LIBRARY_PATH`/`LD_PRELOAD`，见 §7。

---

## 7. 端到端验证（真实输出）

用 bionic node（Termux 26.14.0，aarch64）自检。运行方式（本容器）：

```bash
env -u LD_LIBRARY_PATH -u LD_PRELOAD /system/bin/linker64 \
  /data/user/0/org.cortex.terminal/files/cortex/home/sfghhb/work/dsh-ago/server/prebuilt/bionic-node/bin/node \
  -e "..."
```

### 7.1 `require()` 自检

```
$ .../bin/node -e "const a=require('<abs>.node'); console.log('LOADED exports:', Object.keys(a).join(', ')); console.log(JSON.stringify(a.getNativeBindingInfo()))"
LOADED exports: requireBuiltin, isAllowedInternalId, getNativeBindingInfo
{"mode":"napi","product":"require-builtin","backend":"napi","abi":"napi-v9"}
```

### 7.2 NARB 自定义加载器（local-build 路径命中）

```
$ .../bin/node -e "const narb=require('<...>/node-addon-require-builtin'); console.log(JSON.stringify(narb.getBindingInfo()))"
{"mode":"napi","product":"require-builtin","backend":"napi","abi":"napi-v9",
 "bindingPath":".../vendor-0.2.3-alpha.4/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node",
 "bindingSource":"local-build",
 "localBindingPath":".../build/napi/napi-v9-android-arm64/require_builtin.node",
 "optionalPackageName":"node-addon-require-builtin-android-arm64",
 "platformPackageSuffix":"android-arm64"}
```

`bindingSource=local-build` 说明 `node-addon-require-builtin-android-arm64` optional 包不存在、
按预期回退到 local-build 路径并加载成功。

### 7.3 DSH 启动

```
$ .../bin/node <dsh>/vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js --version
0.2.3-alpha.4
```

**DSH 能在 bionic node 下启动。** 原生扩展已被加载（`--version` 走到 CLI 入口前，
NARB 会先 `require` 原生扩展；7.2 也直接验证了加载成功）。

---

## 8. 已知限制 / 替代方案

- **真机 SELinux / targetSdk**：见 `docs/BIONIC-NODE.md`。本容器 SELinux=Disabled，
  只证明了「bionic 链接器 + ABI」这一层；targetSdk 仍需 ≤ 28 才能在 enforcing 真机上从
  filesDir exec（与本 addon 无关，是 node 运行时的限制）。
- **libc++ 版本**：产物用 NDK r27c 的 libc++（`__ndk1` ABI 命名空间，libc++ 18）编译，
  链接到 Termux bionic node 自带的 `libc++_shared.so`（v30，同样是 `__ndk1`，1049 个符号，
  已核对 `basic_string::append` 等符号存在）。Itanium ABI 稳定，实测加载通过。
- **若 NDK r27c 不可达**：清华镜像 404，腾讯镜像 `https://mirrors.cloud.tencent.com/AndroidSDK/android-ndk-r27c-linux.zip` 200。
- **不用交叉编译的替代**：直接改在 Termux 里编（见旧版思路），或等官方发布
  `node-addon-require-builtin-android-arm64` optional 包。
