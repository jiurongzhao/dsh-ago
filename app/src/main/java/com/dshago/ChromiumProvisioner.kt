package com.dshago

import android.content.Context
import java.io.File

/**
 * 首次启动把内置的 Chromium APK 静默安装到 user 0。
 *
 * A2 路线：Chromium 以独立 APK 形式随我们的 APK 分发，运行时用 root 静默安装，
 * 再用 ActivityView 嵌进我们的界面 —— 用户只需安装我们这一个 APK。
 *
 * 注意：`PKG` 必须与打包进来的 Chromium APK 的 applicationId 一致，否则 installed() 永远 false。
 */
object ChromiumProvisioner {

    /** 内置 Chromium 的包名（Chromium 官方构建通常是 org.chromium.chrome.browser）。 */
    const val PKG = "org.chromium.chrome.browser"

    fun ensure(ctx: Context) = Thread {
        if (isInstalled(ctx)) return@Thread
        val apk = File(ctx.cacheDir, "browser.apk")
        if (!apk.exists()) {
            runCatching {
                ctx.assets.open("chromium/browser.apk").use { input ->
                    apk.outputStream().use { input.copyTo(it) }
                }
            }.onFailure {
                // 没有内置 Chromium：降级到系统 WebView 路径，记录原因
                RootBootstrap.su(
                    "echo 'chromium apk missing in assets' >> /data/local/tmp/dsh-ago/dsh.log",
                )
                return@Thread
            }
        }
        // -r 覆盖安装；--user 0 装到主用户
        RootBootstrap.su("pm install -r --user 0 ${apk.absolutePath}")
        apk.delete()
    }.start()

    private fun isInstalled(ctx: Context): Boolean =
        ctx.packageManager.getLaunchIntentForPackage(PKG) != null
}
