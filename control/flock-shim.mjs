// control/flock-shim.mjs
//
// Android 上的 flock no-op 垫片：API 与官方
// `@deepseek-ai/node-addon-system/flock` 的 `tryLockExclusive(fd)` 完全一致。
//
// 为什么需要它（零改 vendor 的前提）：
//   vendor `@deepseek-ai/node-addon-system/lib/flock.js` 的 `loadBinding()` 对
//   `process.platform !== 'linux' && !== 'darwin'` 直接抛
//   `ERR_FLOCK_UNSUPPORTED_PLATFORM`（`flock is not supported on android-arm64`），
//   导致 Android 上每个会话的写租约（session.lock）都失败，本轮直接阻断。
//   该文件属于 vendor，不能改；所以用 control/flock-loader.mjs 的 ESM 钩子把
//   `@deepseek-ai/node-addon-system/flock` 在 Android 上重定向到本垫片。
//
// 为什么 no-op 是正确的：
//   Android 上一个 runtime 只有**一个** dsh node 进程；会话库的进程内写声明
//   （in-process write claim）已经排除了该进程内所有其它写者。这与官方
//   session-persistence 文档里「browser worker stubs the native flock entry to
//   immediate success — it is single-process」的理由完全相同。调用方自己持有并
//   管理 fd（本垫片不 open/dup/close 它），关闭描述符仍由调用方负责，租约释放
//   语义不变。
export async function tryLockExclusive(fd) {
  // 与官方一致：async，acquire 时 resolve（Promise<void>），永不 reject。
  void fd
  return undefined
}
