package com.dshago

import android.content.Context
import org.json.JSONObject
import java.io.File

/**
 * 反代端口的发现（端口不再写死 8080）。
 *
 * `server/start.js` 支持 `--proxy-port 0`：交给内核分配一个空闲端口，并把结果写到
 * `<DSH_STATE>/proxy-port.json`（DSH_STATE 就是 runtime 目录）。App 侧所有「探测 8080 /
 * 拼 WebView URL / 健康检查」的地方都走这里，避免和别的 App 抢端口
 * （真机上 8080 被 Cortex 终端占用，App 直接起不来）。
 *
 * 兼容：找不到发现文件时回退 8080，老 runtime 不受影响。
 */
object ProxyPort {

    const val DEFAULT = 8080

    /** 读发现文件；没有/非法返回 null。 */
    fun discoverOrNull(ctx: Context): Int? = runCatching {
        val file = File(ctx.filesDir, "runtime/proxy-port.json")
        if (!file.isFile) return null
        val port = JSONObject(file.readText()).optInt("port", 0)
        if (port in 1..65535) port else null
    }.getOrNull()

    /** 同上，带回退。 */
    fun discover(ctx: Context): Int = discoverOrNull(ctx) ?: DEFAULT

    /** 当前反代的 base URL（带协议与端口）。 */
    fun baseUrl(ctx: Context): String = "http://127.0.0.1:${discover(ctx)}"
}
