# seccomp-shim（Phase B）

Node 的 N-API 原生扩展：在**零改后端**的前提下，用**静态 seccomp BPF 过滤器**做
「按系统调用号」的硬阻断（例如禁 `execve`/`ptrace`/`mount`），过滤器装上后由
`fork`/`exec` 出来的子进程继承。

完整结论、实测输出、能/不能清单、以及下一阶段 USER_NOTIF 设计见
[`../../docs/SECCOMP-SHIM.md`](../../docs/SECCOMP-SHIM.md)。

## 一句话结论

* ✅ 能：按 **syscall 号**阻断（命中返回 `EACCES`，或 `SECCOMP_RET_KILL_PROCESS` 直接 SIGSYS），
  子进程继承，实测 `spawn('ls')` → `EACCES`。
* ❌ 不能：**按路径字符串过滤**。静态 seccomp cBPF 校验器只允许读
  `struct seccomp_data`（`nr`/`arch`/`args[]` 数值），不能解引用用户指针，
  所以过滤器里根本没有路径。按路径必须走 `SECCOMP_RET_USER_NOTIF` + supervisor（Phase C）。

## 用法

```js
const shim = require('native/seccomp-shim/build/android-arm64/seccomp_shim.node');

shim.installSeccomp({
  denySyscalls: ['execve', 'ptrace', 'mount'], // 本架构真实存在的 syscall 名
  syscallPath: 'prctl',   // 'prctl'(默认，Android/bionic 用这个) | 'raw'(aarch64 裸 svc)
  killOnViolation: false, // true → KILL_PROCESS(SIGSYS)
  errnoName: 'EACCES',
  onUnknownSyscall: 'error',
});
shim.getSeccompStatus();      // libc/raw 两条路径的真实状态
shim.syscallNumberFor('execve');
shim.listKnownSyscalls();
```

⚠️ 两个使用硬要求：

1. **尽早装**：seccomp 是 per-thread 的，装之前就已存在的线程（典型是 node 的 libuv
   threadpool）不受约束（实测见 docs §6.7）。
2. 本机 Cortex 容器的 glibc 层被 `libcortex-hook.so` 注入，会伪造 `prctl`；
   在那里必须用 `syscallPath:'raw'`，bionic node 上默认 `prctl` 即可。

## 构建 / 复现

```bash
bash native/seccomp-shim/build-host-glibc.sh          # 本机 aarch64 glibc → build/seccomp_shim.node
bash native/seccomp-shim/build-android-arm64.sh       # bionic/arm64（NDK r27c）→ build/android-arm64/seccomp_shim.node
bash native/seccomp-shim/run-all.sh                   # 全量实测，原始日志 → test-output/
```

## 目录

| 路径 | 内容 |
|---|---|
| `src/seccomp_shim.c` | addon 本体（纯 C，N-API C API） |
| `test/probe-*.c` | 三个不依赖/绕过容器 hook 的 ground truth 探针 |
| `test/host-*.js` | 本机 glibc node：阻断、继承、kill、不能按路径、per-thread |
| `test/android-*.js` | 真机 bionic node：阻断、继承 |
| `test-output/*.txt` | `run-all.sh` 生成的真实输出（13 份） |
| `build/` | 编译产物（host glibc 与 android-arm64） |
