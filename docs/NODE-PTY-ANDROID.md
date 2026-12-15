# node-pty Android arm64 构建（pty.node）

为 DSH 0.3.0 bionic runtime 补上 node-pty 原生绑定，让终端从 pipe 降级恢复为真 PTY。

- 版本：`node-pty@1.2.0-beta.15`（与 `vendor-current/node_modules/node-pty` 一致），`node-addon-api@7.1.1`，Node headers v26.14.0，NDK r27c。
- 产物：`pty.node`（AArch64，API 24 基线，minSdk 29 兼容），静态链接 libc++/libc++abi/libunwind，`NEEDED` 仅 `libc.so`/`libm.so`/`libdl.so`，**不依赖 `libc++_shared.so`**，`_Unwind_Resume` 为内部定义（修复社区包 `_Unwind_Resume` dlopen 失败）。
- 落位：`vendor-current/node_modules/node-pty/prebuilds/android-arm64/pty.node`。node-pty 加载顺序 `build/Release` → `build/Debug` → `prebuilds/<platform>-<arch>`（`lib/utils.js`）；`scripts/pack-runtime.sh` 仅排除路径含 `android` 的 `.node`，该文件可被正常打包。
- **回滚**：删除 `vendor-current/node_modules/node-pty/prebuilds/android-arm64/` 并重打包，即恢复终端 pipe 降级（`SUBPROCESS_PTY_UNAVAILABLE`），不影响启动。

## 为什么需要 shim

bionic 没有 `<pty.h>`，也不提供 `openpty`/`forkpty`/`login_tty`，而 `node-pty/src/unix/pty.cc` 依赖它们；`binding.gyp` 的 `-lutil` 在 Android 不存在。因此 `scripts/node-pty-android/` 提供：

- `pty.h`：声明 openpty/login_tty/forkpty（编译时用 `-I` 注入，不改上游源码）；
- `android-pty-shim.cc`：用 `openpty(3)`（bionic libc 已有）+ `fork` + `setsid`/`TIOCSCTTY`/`dup2` 实现上述三个函数（`extern "C"`，内部隐藏符号）。

其余源码原样：bionic `stdio.h` 已有 `asprintf`（API 24+），当前无需源码补丁；若未来降低 API 基线，可在 `scripts/node-pty-android/patches/*.patch` 放补丁，脚本会自动 `patch -p1` 应用。

## 构建方式

1. **本地脚本**（本机 aarch64 Linux 验证通过）：`scripts/build-node-pty-android.sh`
   - 主机交叉模式：host clang 21 + `--target=aarch64-linux-android24` + NDK r27c sysroot + lld，显式拼接 `crtbegin_so.o`/`crtend_so.o`、`-lc++_static -lc++abi`、`libunwind.a`、compiler-rt builtins；
   - 自动下载 node-pty/node-addon-api tarball 与 Node headers，解包后编译并自检；
   - 关键环境变量：`SYSROOT`、`LIBUNWIND_A`、`BUILTINS_A`（默认从 sysroot 推断），`OUTDIR` 默认 `/tmp/node-pty-android/out`；`NDK_HOME` 存在时用 NDK driver 模式（CI）。
   - 本机实测命令：`SYSROOT=<ndk>/sysroot LIBUNWIND_A=<ndk>/lib/clang/18/lib/linux/aarch64/libunwind.a BUILTINS_A=<ndk>/lib/clang/18/lib/linux/libclang_rt.builtins-aarch64-android.a bash scripts/build-node-pty-android.sh`。
2. **CI workflow**：`.github/workflows/build-node-pty-android.yml`
   - 独立于 `build-dsh-android-addons.yml`（不改动后者）；`workflow_dispatch` 手动触发，改动 `scripts/node-pty-android/**`、构建脚本、workflow、本文档时 `push` 触发；
   - ubuntu-latest + NDK r27c（`nttld/setup-ndk`），走 NDK driver 模式（`-static-libstdc++`）；
   - artifact `node-pty-android-arm64`，含 `prebuilds/android-arm64/pty.node`、`readelf.txt`、`build.log`（保留 14 天）。

## 真机验证（root 用 tsu）

```sh
# 放好 vendor 并重打包后，在 bionic node 下加载 node-pty 并开一个 PTY 跑 echo
tsu -c '/data/user/0/com.dshago/files/runtime/bin/node -e "
  const pty=require(\"/data/user/0/com.dshago/files/runtime/vendor-current/node_modules/node-pty\");
  const p=pty.spawn(\"/system/bin/sh\",[\"-c\",\"echo PTY_OK; exit\"],{name:\"xterm\",cols:80,rows:24});
  let out=\"\"; p.onData(d=>out+=d);
  p.onExit(({exitCode})=>{ console.log(\"EXIT\",exitCode); console.log(out.includes(\"PTY_OK\")?\"PTY_OK\":out); process.exit(exitCode===0&&out.includes(\"PTY_OK\")?0:1); });
"'
# 期望输出 EXIT 0 与 PTY_OK；DSH 终端不再出现 SUBPROCESS_PTY_UNAVAILABLE
```

## 风险与限制

- 真实终端交互（resize、Ctrl-C、进程组、子进程信号）未在本机构建环境内跑通完整 DSH 终端，需真机/root 验证；
- 产物依赖 bionic API 24 基线，仅面向 Android ≥24（本次目标 Android 10/API 29），不适用于 musl/glibc；
- 当前用到本机 clang 21 编译、NDK r27c sysroot/clang 18 运行库混搭；CI 用 NDK r27c 自带 clang 18 全量工具链（driver 模式），两者均需以 `readelf` 自检为准；
- `asprintf` 为 API 24+，若未来降低 minSdk 需改用 `snprintf` 缓冲补丁；
- 本地产物不入库，由 artifact 或 `prebuilds/android-arm64/pty.node` 放入 vendor；上游 node-pty 升级需按新版本重编。
