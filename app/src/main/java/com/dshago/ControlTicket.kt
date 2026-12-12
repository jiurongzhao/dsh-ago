package com.dshago

import java.security.SecureRandom

/**
 * 控制面票据（P0-1）。
 *
 * 问题：`/__dshago/…` 是「同源路由」，但 HTTP 层分不出「页面」与「同机其它进程」——
 * 任何本机 App 都能读 `/__dshago/bridge.json` 拿到控制令牌，再打 `/v1/root-exec` 拿 root。
 *
 * 做法：进程启动时生成一次性票据（128 bit），
 *   1. 作为 `--control-ticket` 传给 `server/start.js`，反代用它对 `/__dshago/…` 做常量时间校验；
 *   2. 拼进 WebView 加载的 URL（`?ctrl=`），页面插件把读到的值放到 `X-Dshago-Ctrl` 请求头。
 *
 * 票据只存在内存里：不落盘、不写日志、重启即换。未传票据时 start.js 的门禁关闭（兼容旧行为），
 * 所以这条改动可以单独上线，不会把更新入口打挂。
 */
object ControlTicket {

    /** 本进程生命周期的票据；首次访问时生成。 */
    val value: String by lazy {
        val bytes = ByteArray(16)
        SecureRandom().nextBytes(bytes)
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) sb.append(String.format("%02x", b.toInt() and 0xff))
        sb.toString()
    }

    /** 拼在页面 URL 后面的一段（`?ctrl=…`）；票据恒定存在，调用方无需判空。 */
    fun query(): String = "?ctrl=$value"
}
