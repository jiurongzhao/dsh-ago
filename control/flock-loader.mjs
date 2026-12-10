// control/flock-loader.mjs
//
// flock 重定向的 bootstrap：由 server/start.js 以
//   NODE_OPTIONS="--import <control>/flock-loader.mjs ..."
// 作为**第一个** `--import` 注入 dsh 子进程（所有档位），确保在 DSH 任何业务模块
// `import "@deepseek-ai/node-addon-system/flock"` 之前装好 redirect 钩子。
//
// 用 `node:module` 的 `registerHooks()`（同步 hooks API），与 control/hook.mjs、
// control/pm-shim.mjs 用同一套同步 hooks 集、按 LIFO 链式共存（Node 26.14.0 实测
// 可多次调用）。**不要**改用 `register()`（async loader）：它会另起一条异步链，把
// pm-shim 的 existsSync 探测降级改写挤出链外 → pro/deep 档启动 fatal
// （ERR_ACCESS_DENIED）。见 flock-hooks.mjs 顶部说明。
//
// 仅 Android 生效：把 `@deepseek-ai/node-addon-system/flock` 重定向到
// control/flock-shim.mjs（见 flock-hooks.mjs）。其它平台不注册任何钩子、纯透传，
// 容器/linux 仍用官方 addon。
import { registerHooks } from 'node:module'
import { resolve, load } from './flock-hooks.mjs'

const FORCE = process.env.DSHAGO_FLOCK_SHIM
const IS_ANDROID = FORCE === 'on' ? true : FORCE === 'off' ? false : process.platform === 'android'
const FLOCK_SPECIFIER = '@deepseek-ai/node-addon-system/flock'

function log(message) {
  process.stderr.write(`[flock] ${message}\n`)
}

if (IS_ANDROID) {
  registerHooks({ resolve, load })
  log(`shim=on (registerHooks 已装 resolve/load 钩子；${FLOCK_SPECIFIER} → flock-shim.mjs)`)
} else {
  log(`shim=off (platform=${process.platform}；官方 addon 透传)`)
}
