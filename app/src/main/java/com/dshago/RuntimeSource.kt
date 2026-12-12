package com.dshago

import android.content.Context
import org.json.JSONObject

/**
 * runtime 的来源清单（下载模式）。
 *
 * 打包有两种模式（CI 的 `runtime_mode` 输入）：
 *   - bundled：runtime 直接放进 assets（安装包大，但离线可用）
 *   - download：assets 里只放 `runtime-source.json`，首启按它下载 + sha256 校验
 *
 * 清单支持**多个来源按顺序回退，每个来源可带自己的 sha256**（镜像上的 slim 包与
 * GitHub 上的完整包内容不同，校验值也不同），形如：
 *   {"sources":[{"url":"http://mirror/runtime-slim.tar.zst","sha256":"<a>"},
 *               {"url":"https://github.com/.../runtime.tar.zst","sha256":"<b>"}]}
 * 旧的 `{"url":"…","sha256":"…"}` 与 `{"urls":[…]}` 仍然兼容。
 *
 * 为什么要有回退：镜像（自建服务器 / 对象存储）随时可能下线，而 GitHub Release
 * 是长期存在的；任一处可用即可，sha256 保证内容一致。
 */
object RuntimeSource {

    private const val ASSET = "runtime-source.json"

    /** 一个下载来源；sha256 为空表示不校验。 */
    data class Origin(val url: String, val sha256: String)

    /** @property origins 按优先级排列，第一个能下且校验通过的就用 */
    data class Source(val origins: List<Origin>, val sha256: String)

    /** 读 assets 里的来源清单；不存在/非法返回 null（= 走 bundled 路径）。 */
    fun fromAssets(ctx: Context): Source? = runCatching {
        val text = ctx.assets.open(ASSET).bufferedReader().use { it.readText() }
        val json = JSONObject(text)
        val defaultSha = json.optString("sha256")
        val origins = LinkedHashMap<String, Origin>()
        val sources = json.optJSONArray("sources")
        if (sources != null) {
            for (i in 0 until sources.length()) {
                val o = sources.optJSONObject(i) ?: continue
                val u = o.optString("url").trim()
                if (isHttp(u)) origins[u] = Origin(u, o.optString("sha256", defaultSha))
            }
        }
        val urls = json.optJSONArray("urls")
        if (urls != null) {
            for (i in 0 until urls.length()) {
                val u = urls.optString(i).trim()
                if (isHttp(u)) origins.putIfAbsent(u, Origin(u, defaultSha))
            }
        }
        val single = json.optString("url").trim()
        if (isHttp(single)) origins.putIfAbsent(single, Origin(single, defaultSha))
        if (origins.isEmpty()) return null
        Source(origins.values.toList(), defaultSha)
    }.getOrNull()

    private fun isHttp(url: String): Boolean =
        url.startsWith("http://") || url.startsWith("https://")
}
