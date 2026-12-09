package com.dshago

import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.net.Uri

/**
 * 把已安装的 Chromium 以指定 URL 拉起，并渲染到我们的 VirtualDisplay。
 *
 * 与 ActivityView 配合：ActivityView 提供 VirtualDisplay，本类负责「把 Activity 塞进去」。
 * 若 ROM 不支持 ActivityView（黑屏/异常），MainActivity 会降级到系统 WebView。
 */
object EmbeddedChromium {

    fun isAvailable(ctx: Context): Boolean =
        ctx.packageManager.getLaunchIntentForPackage(ChromiumProvisioner.PKG) != null

    fun launch(ctx: Context, displayId: Int, url: String) {
        val intent = Intent(Intent.ACTION_VIEW)
            .setPackage(ChromiumProvisioner.PKG)
            .setData(Uri.parse(url))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
        val options = ActivityOptions.makeBasic().setLaunchDisplayId(displayId)
        ctx.startActivity(intent, options.toBundle())
    }
}
