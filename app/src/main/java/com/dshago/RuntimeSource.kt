package com.dshago

import android.content.Context
import org.json.JSONObject

/**
 * runtime 的来源清单（下载模式）。
 *
 * 打包有两种模式（CI 的 `runtime_mode` 输入）：
 *   - bundled：182 MB 的 runtime.tar.zst 直接放进 assets（安装包大，但离线可用）
 *   - download：assets 里只放 `runtime-source.json`，首启按它下载 + sha256 校验
 *
 * 清单由 CI 生成，形如：
 *   {"url":"https://github.com/.../runtime.tar.zst","sha256":"<64 hex>"}
 */
object RuntimeSource {

    private const val ASSET = "runtime-source.json"

    data class Source(val url: String, val sha256: String)

    /** 读 assets 里的来源清单；不存在/非法返回 null（= 走 bundled 路径）。 */
    fun fromAssets(ctx: Context): Source? = runCatching {
        val text = ctx.assets.open(ASSET).bufferedReader().use { it.readText() }
        val json = JSONObject(text)
        val url = json.optString("url")
        val sha = json.optString("sha256")
        if (!url.startsWith("https://") && !url.startsWith("http://")) return null
        Source(url, sha)
    }.getOrNull()
}
