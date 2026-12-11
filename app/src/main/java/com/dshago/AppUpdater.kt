package com.dshago

import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.ZipFile

/**
 * APK 自更新（借鉴 dsh-Go #86）：检查 GitHub Release → 下载 APK → 系统安装器。
 *
 * 只依赖 GitHub 公开 API 与 Release 资产；不改官方 DSH vendor。
 * 下载落点：cacheDir/apk-update/，由 KernelFileProvider 的 file_paths.xml 暴露给安装器。
 */
object AppUpdater {
    private const val TAG = "dshago"
    private const val API = "https://api.github.com/repos/jiurongzhao/dsh-ago/releases/latest"
    private const val USER_AGENT = "dsh-ago-app-updater"

    data class Info(
        val version: String,
        val url: String,
        val size: Long,
        val notes: String,
    )

    /** 低于该大小的 APK 视为残片，拒绝安装（我们的正式包 >200MB）。 */
    const val MIN_APK_BYTES = 50L * 1024 * 1024

    /** 下载重试次数（#75）。 */
    private const val DOWNLOAD_ATTEMPTS = 3

    /** 语义化版本比较：a 比 b 新返回 true。 */
    fun isNewer(a: String, b: String): Boolean {
        fun parts(v: String) = v.trim().removePrefix("v").split('.', '-').mapNotNull { it.toIntOrNull() }
        val x = parts(a); val y = parts(b)
        for (i in 0 until maxOf(x.size, y.size)) {
            val l = x.getOrElse(i) { 0 }; val r = y.getOrElse(i) { 0 }
            if (l != r) return l > r
        }
        return false
    }

    fun installedVersion(ctx: Context): String = runCatching {
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "0"
    }.getOrDefault("0")

    /** 检查最新 Release；可传自定义 API URL（测试/镜像用）。 */
    fun check(apiUrl: String = API): Result<Info> = runCatching {
        val conn = (URL(apiUrl).openConnection() as HttpURLConnection).apply {
            connectTimeout = 10_000
            readTimeout = 15_000
            setRequestProperty("User-Agent", USER_AGENT)
            setRequestProperty("Accept", "application/vnd.github+json")
        }
        try {
            if (conn.responseCode != 200) throw java.io.IOException("GitHub HTTP ${conn.responseCode}")
            val body = conn.inputStream.bufferedReader().readText()
            val obj = JSONObject(body)
            val tag = obj.optString("tag_name", "").removePrefix("v")
            val notes = obj.optString("body", "")
            var url = ""
            var size = 0L
            val assets = obj.optJSONArray("assets")
            if (assets != null) {
                for (i in 0 until assets.length()) {
                    val a = assets.getJSONObject(i)
                    if (a.optString("name").endsWith(".apk")) {
                        url = a.optString("browser_download_url")
                        size = a.optLong("size")
                        break
                    }
                }
            }
            if (tag.isBlank() || url.isBlank()) throw java.io.IOException("Release 缺少 APK 资产")
            if (size in 1 until MIN_APK_BYTES) throw java.io.IOException("Release APK 资产疑似残片（${size}B）")
            Info(tag, url, size, notes.take(2000))
        } finally {
            conn.disconnect()
        }
    }

    /** 下载到 cache/apk-update/；返回本地 APK 文件。 */
    fun download(ctx: Context, info: Info, onProgress: (Int) -> Unit = {}): File =
        downloadTo(ctx, info.url, info.size, "dshago-${info.version}.apk", onProgress)

    /** 通用 URL 下载（测试/镜像用）：落到 cache/apk-update/<fileName>。
     *  重试 + 指数退避 + 抖动（#75）；已存在同大小文件直接复用（#76 幂等）。 */
    fun downloadTo(ctx: Context, url: String, size: Long, fileName: String, onProgress: (Int) -> Unit = {}): File {
        val dir = File(ctx.cacheDir, "apk-update").apply { mkdirs() }
        val out = File(dir, fileName)
        if (out.isFile && out.length() == size && size > 0) return out
        val tmp = File(dir, "${out.name}.part")
        var last: Throwable? = null
        for (attempt in 1..DOWNLOAD_ATTEMPTS) {
            try {
                downloadOnce(url, size, tmp, onProgress)
                if (!tmp.renameTo(out)) throw java.io.IOException("重命名失败")
                Log.i(TAG, "[apk] downloaded ${out.absolutePath} ${out.length()}B (attempt=$attempt)")
                return out
            } catch (t: Throwable) {
                last = t
                runCatching { tmp.delete() }
                Log.w(TAG, "[apk] download attempt $attempt 失败：${t.message}")
                if (attempt < DOWNLOAD_ATTEMPTS) {
                    val backoff = 500L * (1 shl (attempt - 1)) + kotlin.random.Random.nextLong(0, 300)
                    runCatching { Thread.sleep(backoff) }
                }
            }
        }
        throw last ?: java.io.IOException("下载失败")
    }

    private fun downloadOnce(url: String, size: Long, tmp: File, onProgress: (Int) -> Unit) {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 120_000
            setRequestProperty("User-Agent", USER_AGENT)
            instanceFollowRedirects = true
        }
        try {
            if (conn.responseCode != 200) throw java.io.IOException("下载 HTTP ${conn.responseCode}")
            val total = conn.contentLengthLong.takeIf { it > 0 } ?: size
            var done = 0L
            conn.inputStream.use { input ->
                FileOutputStream(tmp).use { output ->
                    val buf = ByteArray(256 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                        done += n
                        if (total > 0) onProgress(((done * 100) / total).toInt().coerceIn(0, 100))
                    }
                }
            }
            if (size > 0 && tmp.length() != size) throw java.io.IOException("大小不符 ${tmp.length()} != $size")
        } finally {
            conn.disconnect()
        }
    }

    /** 交给系统安装器（复用 KernelUpdater 的 FileProvider 逻辑）。 */
    fun install(ctx: Context, apk: File): Intent {
        if (!apk.isFile) throw java.io.IOException("APK 不存在：${apk.absolutePath}")
        // 简单校验：能作为 zip 打开且含 AndroidManifest
        ZipFile(apk).use { zip -> if (zip.getEntry("AndroidManifest.xml") == null) throw java.io.IOException("不是 APK") }
        return KernelUpdater.installerIntent(ctx, apk)
    }
}
