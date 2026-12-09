package com.dshago

import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.net.Uri

/**
 * 把已安装的浏览器内核（Cromite / Chromium / Chrome）以指定 URL 拉起，并渲染到 ActivityView
 * 提供的 VirtualDisplay。
 *
 * 包名不再写死：统一走 [ChromiumProvisioner.installedPackage]，否则「内核清单装的是
 * org.cromite.cromite、代码里是 org.chromium.chrome.browser」会导致永远走系统 WebView。
 *
 * 若 ROM 不支持 ActivityView（黑屏/异常），[MainActivity] 会降级到系统 WebView。
 */
object EmbeddedChromium {

    fun isAvailable(ctx: Context): Boolean = ChromiumProvisioner.isInstalled(ctx)

    fun launch(ctx: Context, displayId: Int, url: String) {
        val pkg = ChromiumProvisioner.installedPackage(ctx) ?: return
        // 用 launcher intent 拿到具体 Activity（Chrome 的 Main），再改成 VIEW + data：
        // 部分浏览器对隐式 VIEW（IntentDispatcher）和显式 Main 的首启行为不同，显式更稳。
        val launchIntent = ctx.packageManager.getLaunchIntentForPackage(pkg) ?: return
        launchIntent.action = Intent.ACTION_VIEW
        launchIntent.data = Uri.parse(url)
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
        val options = ActivityOptions.makeBasic().setLaunchDisplayId(displayId)
        ctx.startActivity(launchIntent, options.toBundle())
    }
}
