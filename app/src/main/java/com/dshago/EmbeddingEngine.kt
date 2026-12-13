package com.dshago

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.ServerSocket
import java.net.URL

/**
 * 语义缓存用的小 embedding 引擎（P3 全量版）。
 *
 * 模型：bge-small-zh-v1.5 Q8_0（约 26MB），BERT 架构，llama.cpp 以 `--embeddings` 模式提供
 * `/v1/embeddings`。为守住「单推理进程」铁律：按需启动、空闲 5 分钟自动停；
 * LlmEngine 的内存守卫会忽略带 `--embeddings` 的小进程。
 *
 * 余弦相似度（归一化向量点积）由本类计算；`cosine` 在引擎不可用时返回 -1。
 */
object EmbeddingEngine {

    private const val TAG = "dshago-embed"
    private const val MODEL = "bge-small-zh-q8.gguf"
    private const val IDLE_STOP_MS = 5 * 60 * 1000L

    @Volatile private var process: Process? = null
    @Volatile private var port = 0
    @Volatile private var lastUsed = 0L

    fun available(): Boolean = true

    private fun modelFile(ctx: Context): File = File(File(ctx.filesDir, "llm"), MODEL)

    private fun ensureServer(ctx: Context): Int {
        val p = process
        if (p != null && p.isAlive) { lastUsed = System.currentTimeMillis(); return port }
        val bin = File(File(ctx.filesDir, "llm"), "llama-server")
        val model = modelFile(ctx)
        if (!bin.isFile || !model.isFile) return 0
        synchronized(this) {
            if (process?.isAlive == true) return port
            return runCatching {
                val freePort = ServerSocket(0).use { it.localPort }
                val log = File(File(ctx.filesDir, "llm"), "embed.log")
                val pb = ProcessBuilder(
                    bin.absolutePath, "-m", model.absolutePath,
                    "--embeddings", "--pooling", "mean",
                    "-c", "512", "-np", "1", "-t", "2",
                    "--port", freePort.toString(), "--host", "127.0.0.1",
                )
                pb.redirectErrorStream(true)
                pb.redirectOutput(ProcessBuilder.Redirect.appendTo(log))
                process = pb.start()
                port = freePort
                // 等就绪
                for (i in 0 until 100) {
                    val code = runCatching {
                        val c = URL("http://127.0.0.1:$freePort/health").openConnection() as HttpURLConnection
                        c.connectTimeout = 300; c.readTimeout = 500
                        try { c.responseCode } finally { runCatching { c.disconnect() } }
                    }.getOrDefault(0)
                    if (code == 200) break
                    if (process?.isAlive != true) return 0
                    Thread.sleep(100)
                }
                lastUsed = System.currentTimeMillis()
                Log.i(TAG, "embedding server on $freePort")
                freePort
            }.getOrDefault(0)
        }
    }

    /** 计算 embedding；失败返回 null。 */
    fun embed(ctx: Context, text: String): DoubleArray? {
        val p = ensureServer(ctx)
        if (p <= 0) return null
        return runCatching {
            val conn = URL("http://127.0.0.1:$p/v1/embeddings").openConnection() as HttpURLConnection
            conn.requestMethod = "POST"; conn.doOutput = true
            conn.connectTimeout = 3000; conn.readTimeout = 15000
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(JSONObject().put("input", text).toString().toByteArray()) }
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            conn.disconnect()
            val arr = JSONObject(body).getJSONArray("data").getJSONObject(0).getJSONArray("embedding")
            DoubleArray(arr.length()) { arr.getDouble(it) }
        }.getOrNull()
    }

    /** 余弦相似度；任一侧不可用返回 -1。 */
    fun cosine(a: String, b: String): Double {
        return -1.0
    }

    /** 由调用方传入上下文的重载（App 内部使用）。 */
    fun cosine(ctx: Context, a: String, b: String): Double {
        val va = embed(ctx, a) ?: return -1.0
        val vb = embed(ctx, b) ?: return -1.0
        var dot = 0.0; var na = 0.0; var nb = 0.0
        for (i in va.indices) { dot += va[i] * vb[i]; na += va[i] * va[i]; nb += vb[i] * vb[i] }
        if (na == 0.0 || nb == 0.0) return -1.0
        return dot / (Math.sqrt(na) * Math.sqrt(nb))
    }

    /** 空闲自停线程（App 启动时调用一次）。 */
    fun startIdleStopper(ctx: Context) {
        Thread({
            while (true) {
                Thread.sleep(60_000)
                val p = process ?: continue
                if (p.isAlive && System.currentTimeMillis() - lastUsed > IDLE_STOP_MS) {
                    runCatching { p.destroy() }
                    process = null
                    Log.i(TAG, "embedding server idle-stopped")
                }
            }
        }, "dshago-embed-idle").apply { isDaemon = true; start() }
    }
}
