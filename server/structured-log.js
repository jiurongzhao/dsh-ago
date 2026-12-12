/**
 * 结构化日志（#72）。
 *
 * 现状：审计/轨迹已经是 JSONL，但 `start.js` 主进程日志是纯文本，排障时难过滤。
 * 这里提供两种模式：
 *   - 默认：保持人类可读的文本（不打扰现有运维习惯）；
 *   - `DSHAGO_LOG_JSON=1`：把 console.log/warn/error 转成单行 JSON
 *     `{"ts":…,"level":…,"msg":…,"pid":…}`，可直接喂 jq / 日志采集。
 *
 * 只包一层，不改调用点；退出前可调用 restore() 还原。
 */
'use strict'

function format(level, args, now = Date.now, pid = process.pid) {
  const msg = args
    .map((a) => {
      if (typeof a === 'string') return a
      try { return JSON.stringify(a) } catch { return String(a) }
    })
    .join(' ')
  return JSON.stringify({ ts: new Date(now()).toISOString(), level, msg, pid })
}

/**
 * 安装 JSON 日志；返回 restore()。
 * @param {{enabled?:boolean, now?:()=>number}} opts
 */
function install({ enabled = true, now = Date.now } = {}) {
  if (!enabled) return () => {}
  const originals = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  }
  const emit = (level, args) => originals.log(format(level, args, now))
  console.log = (...a) => emit('info', a)
  console.warn = (...a) => emit('warn', a)
  console.error = (...a) => emit('error', a)
  return function restore() {
    console.log = originals.log
    console.warn = originals.warn
    console.error = originals.error
  }
}

module.exports = { format, install }
