# flock 修复报告（Android 会话写租约）

## 结论
Android（bionic node，`process.platform==='android'`）上 `flock is not supported on android-arm64`
导致的会话落盘失败已修复。真机验证：**trivial「回答 1+1」会话成功、无 flock 错误**，thinking/instant 两档
P1 均正常完成并出 token/耗时。**零 vendor/app 改动、未 commit。**

## 根因
`vendor-current/node_modules/@deepseek-ai/node-addon-system/lib/flock.js` 的 `loadBinding()` 对
`platform !== 'linux' && !== 'darwin'` 抛 `ERR_FLOCK_UNSUPPORTED_PLATFORM`。消费方
`@deepseek-ai/dsh-session-persistence-{jsonl,sqlite}` 在 `SessionWriteLease.acquire()` 里
`await tryLockExclusive(handle.fd)`，于是**每一次对话在会话落盘前失败**。

## 修复（三件套 + start.js）
- `control/flock-shim.mjs`：`async tryLockExclusive(fd){ void fd; return undefined }`（no-op，单进程，
  与官方 browser-worker 桩一致）。
- `control/flock-hooks.mjs`：`resolve` 把 `@deepseek-ai/node-addon-system/flock` 短接到 shim
  （`shortCircuit:true`，仅 Android）。
- `control/flock-loader.mjs`：bootstrap，由 `server/start.js` 作为**第一个** `--import` 注入 dsh 子进程
  （所有档位），日志 `[flock] shim=on|off`。
- `server/start.js`：`buildDshEnv` 注入 flock-loader、新增 `[flock]` 日志行。
- `scripts/pack-runtime.sh`：三个新文件加入打包清单（required/STAGE/LOOSE）。

### 关键修正：register() → registerHooks()
初版用 `node:module` 的 `register()`（async loader）。真机 pro 档启动 fatal
`ERR_ACCESS_DENIED @ /data/data/node_modules/.../package.json` —— `register()` 另起一条异步链，把
`control/pm-shim.mjs` 的 `existsSync` 探测降级改写挤出链外。改为 `registerHooks()`（同步 hooks，与
`control/hook.mjs`、`control/pm-shim.mjs` 同一套 hooks 集，Node 26.14.0 实测按 LIFO 链式共存、可多次调用）
后，pro 档正常启动（`[pm-shim] existsSync 越界 -> 视为不存在` 恢复）。本地 3-hook 链测试 + 真机均验证通过。

## 真机验证（Playwright → 127.0.0.1:8080）
证据：`/tmp/flock-evidence/*.json|txt|png`；设备 dsh.log 有
`[flock] shim=on (platform=android)`（start.js）与
`[flock] shim=on (registerHooks 已装 resolve/load 钩子…)`（dsh 子进程）。

| 档位 | 结果 | token/耗时 | flock |
|---|---|---|---|
| thinking trivial「回答 1+1」 | ✅ 已完成，回复「2」 | 10.3K tok · 50 tok/s · 1s | 无错误 |
| thinking P1（bash bench.txt） | ✅ 已完成 | 94.3K tok · 205 tok/s · 20s | 无错误 |
| instant P1 | ✅ 已完成 | 105K tok · 210 tok/s · 20s | 无错误 |
| pro | ⚠️ 启动 OK，**建会话失败**（见遗留） | — | 无 flock 错误（未到落盘） |
| deep-research | 未测（同 pro 的 PM 写白名单问题 + seccomp/ptrace） | — | — |

## 遗留（与 flock 无关，超出本任务范围）
pro/deep 档 `--allow-fs-write` 白名单不含工作区目录
`/data/data/com.dshago/files/runtime/bin`，建会话报
`failed to ensure project directory ".../runtime/bin": --allow-fs-write`。
该问题在 flock 修复前被 flock 错误掩盖（此前只测过 thinking/instant）。可在
`buildPmAllowlist` 写入种子或 `DSHAGO_PM_ALLOW_WRITE` 补充工作区路径（start.js 层，非 vendor/app）。

另注：P1 的 bash 工具在本机另有 `spawn bash EACCES`（Android 无 bash、子进程创建被拒），与 flock 无关；
模型改用文件工具在工作区完成等价「写 ok 读回」验证。
