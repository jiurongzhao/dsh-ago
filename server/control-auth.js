/**
 * 控制面票据鉴权（P0-1 第一刀）。
 *
 * 背景：/__dshago/* 是「同源、但对本机所有进程开放」的路由：bridge.json 会返回 App 控制服务的
 * {port, token}，operator/tier 能执行命令或改策略。HTTP 层没有身份可用 —— 页面与任意本机进程
 * 长得一模一样，唯一能区分的是「只有页面知道一个秘密」。
 *
 * 做法：App 每次启动生成一次票据（32 字节 hex），注入 WebView 的 URL（?ctrl=…）与页面请求头，
 * 反代侧用常量时间比较校验。票据只在本进程生命周期内有效，不落盘、不进日志。
 *
 * 兼容：未配置票据时 check() 恒为 true，保持旧行为（并打印一次告警），这样 App 侧未升级时
 * 不会把更新入口直接打挂。升级路径是 App 传入 --control-ticket 后自动收紧。
 */
'use strict'

const { createHash, timingSafeEqual } = require('crypto')

const MIN_LEN = 16
const MAX_LEN = 256
const HEADER = 'x-dshago-ctrl'

/** 归一化成定长摘要，避免长度差泄露与 timingSafeEqual 的长度要求。 */
function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest()
}

/** 常量时间比较；任一侧为空直接判否。 */
function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length === 0 || b.length === 0) return false
  return timingSafeEqual(digest(a), digest(b))
}

/** 校验票据格式：hex / base64url，长度 16–256。 */
function isValidTicket(ticket) {
  return typeof ticket === 'string'
    && ticket.length >= MIN_LEN
    && ticket.length <= MAX_LEN
    && /^[A-Za-z0-9_-]+$/.test(ticket)
}

/**
 * 构造控制面门禁。
 * @param {string|undefined} ticket 期望的票据；空/非法则门禁关闭（兼容旧行为）
 * @returns {{enabled:boolean, reason:string, check:(req:object,url:object)=>boolean}}
 */
function makeCtrlGate(ticket) {
  if (ticket === undefined || ticket === null || ticket === '') {
    return { enabled: false, reason: 'not-configured', check: () => true }
  }
  if (!isValidTicket(ticket)) {
    return { enabled: false, reason: 'invalid-ticket', check: () => true }
  }
  return {
    enabled: true,
    reason: 'ok',
    check(req, url) {
      const fromHeader = req && req.headers ? req.headers[HEADER] : null
      const fromQuery = url && typeof url.searchParams.get === 'function' ? url.searchParams.get('ctrl') : null
      // 任一处匹配即通过；两处都试，是为了兼容「页面初始化用 query、后续 fetch 用 header」。
      return sameSecret(fromHeader, ticket) || sameSecret(fromQuery, ticket)
    },
  }
}

module.exports = { sameSecret, isValidTicket, makeCtrlGate, CTRL_HEADER: HEADER, MIN_LEN, MAX_LEN }
