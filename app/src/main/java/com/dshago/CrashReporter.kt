package com.dshago

import android.content.Context
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 崩溃上报（#73）。
 *
 * 之前崩了只有 logcat，线上拿不到现场。这里注册未捕获异常处理器：
 * 把堆栈 + 版本 + 最近日志尾巴落到 `filesDir/crash/<ts>-<thread>.txt`，
 * 同时保留原处理器（默认仍会写 logcat / 弹系统对话框）。
 *
 * 读取入口在控制面：`GET /crash`（列表）与 `GET /crash?name=…`（单份内容），
 * 这样「检查更新」类工具也能顺手把崩溃拉走。
 */
object CrashReporter {

    const val TAG = "dshago-crash"
    private const val DIR = "crash"
    private const val MAX_FILES = 20
    private const val LOG_TAIL_BYTES = 16 * 1024

    @Volatile
    private var installed = false

    fun install(ctx: Context) {
        if (installed) return
        installed = true
        val app = ctx.applicationContext ?: ctx
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            runCatching { write(app, thread, error) }
            // 交回原处理器：保持系统行为（logcat / 崩溃对话框）
            previous?.uncaughtException(thread, error)
        }
        log("已注册未捕获异常处理器")
    }

    private fun dir(ctx: Context): File = File(ctx.filesDir, DIR)

    private fun write(ctx: Context, thread: Thread, error: Throwable) {
        val d = dir(ctx)
        d.mkdirs()
        val ts = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
        val safeThread = thread.name.replace(Regex("[^A-Za-z0-9_.-]"), "_").take(40)
        val file = File(d, "$ts-$safeThread.txt")
        val stack = error.stackTraceToString()
        val tail = runCatching {
            val log = File(ctx.filesDir, "dsh.log")
            if (log.isFile) log.readText().takeLast(LOG_TAIL_BYTES) else ""
        }.getOrDefault("")
        file.writeText(
            buildString {
                appendLine("time=$ts")
                appendLine("thread=${thread.name} (id=${thread.id})")
                appendLine("version=${BuildConfigCompat.versionName(ctx)}")
                appendLine("sdk=${android.os.Build.VERSION.SDK_INT} device=${android.os.Build.MODEL}")
                appendLine("--- stack ---")
                appendLine(stack)
                appendLine("--- dsh.log tail ---")
                appendLine(tail)
            }
        )
        log("崩溃已落盘：${file.name}")
        prune(d)
    }

    private fun prune(d: File) {
        runCatching {
            val files = d.listFiles()?.sortedByDescending { it.name } ?: return
            files.drop(MAX_FILES).forEach { it.delete() }
        }
    }

    /** 崩溃文件列表（名字 + 大小），最新在前。 */
    fun list(ctx: Context): List<String> =
        dir(ctx).listFiles()?.sortedByDescending { it.name }
            ?.map { "${it.name}\t${it.length()}" } ?: emptyList()

    /** 读一份崩溃内容（限制路径穿越）。 */
    fun read(ctx: Context, name: String): String? {
        if (!Regex("^[A-Za-z0-9_.-]+$").matches(name)) return null
        val f = File(dir(ctx), name)
        if (!f.isFile) return null
        return runCatching { f.readText().take(256 * 1024) }.getOrNull()
    }

    private fun log(msg: String) = Log.i(TAG, msg)
}

/** 避免在不可用 BuildConfig 的场合崩溃：优先 BuildConfig，回退包管理器。 */
object BuildConfigCompat {
    fun versionName(ctx: Context): String = runCatching {
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "?"
    }.getOrDefault("?")
}
