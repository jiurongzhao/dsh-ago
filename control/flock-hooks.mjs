// control/flock-hooks.mjs
//
// flock 重定向的 ESM resolve/load 钩子（同步 hooks，供 registerHooks 使用）。
// 由 control/flock-loader.mjs 在 --import 时 import 并 registerHooks({resolve, load})。
//
// 为什么必须用同步 hooks 而非 register()（async loader，DEP0205）：
//   register() 会另起一条异步 loader 链，实测会把 control/pm-shim.mjs 的
//   existsSync 探测降级改写挤出链外 → pro/deep 档启动 fatal
//   （ERR_ACCESS_DENIED @ /data/data/node_modules/...）。registerHooks() 与
//   control/hook.mjs、control/pm-shim.mjs 用的是同一套同步 hooks 集，按 LIFO
//   链式共存（Node 26.14.0 实测可多次调用）。
//
// 仅 Android 生效：把 @deepseek-ai/node-addon-system/flock 短接到同目录的
// flock-shim.mjs（shortCircuit 后其余 hooks 不再处理这条解析）。其它平台与其它
// specifier 一律透传，容器/linux 仍走官方 addon。

const FORCE = process.env.DSHAGO_FLOCK_SHIM
const IS_ANDROID = FORCE === 'on' ? true : FORCE === 'off' ? false : process.platform === 'android'
const FLOCK_SPECIFIER = '@deepseek-ai/node-addon-system/flock'
const SHIM_URL = new URL('./flock-shim.mjs', import.meta.url).href

export function resolve(specifier, context, nextResolve) {
  if (IS_ANDROID && specifier === FLOCK_SPECIFIER) {
    return { url: SHIM_URL, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}

export function load(url, context, nextLoad) {
  // 重定向后的 shim 与其它所有模块都走默认 loader 读盘，不做源码改写。
  return nextLoad(url, context)
}
