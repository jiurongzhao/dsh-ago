package com.dshago

import android.content.Context
import java.util.concurrent.TimeUnit

/**
 * Root 能力封装与最高权限初始化。
 *
 * 职责：提供 su 执行入口；把设备调到「不限制本 APK」的状态。
 *
 * 风险（必须知道）：本类会关闭 SELinux 并授予存储权限，属于降低系统安全性的操作。
 * 仅在可随时重置的云手机/自用设备上使用。
 */
object RootBootstrap {

    /** 默认 su 超时（毫秒），与原语义一致：15s 强制返回 false。 */
    private const val DEFAULT_SU_TIMEOUT_MS = 15_000L

    /** 执行 su 命令，返回是否成功（退出码 0）。超时 15s 强制返回 false。 */
    fun su(cmd: String): Boolean = su(cmd, DEFAULT_SU_TIMEOUT_MS)

    /**
     * 同上，但可指定超时（毫秒）。默认 15s 不变，只在单条命令明确更慢时显式放宽
     * （例如大文件操作、等 root 授权弹窗确认），不改动其它调用方的既有语义。
     */
    fun su(cmd: String, timeoutMs: Long): Boolean = runCatching {
        val p = Runtime.getRuntime().exec(arrayOf("su", "-c", cmd))
        if (!p.waitFor(timeoutMs, TimeUnit.MILLISECONDS)) { p.destroy(); return false }
        p.exitValue() == 0
    }.getOrDefault(false)

    /** 执行 su 命令并读取 stdout（忽略失败，返回已读到的内容）。 */
    fun suOut(cmd: String): String = runCatching {
        val p = Runtime.getRuntime().exec(arrayOf("su", "-c", cmd))
        val text = p.inputStream.bufferedReader().use { it.readText() }
        p.waitFor(15, TimeUnit.SECONDS)
        text.trim()
    }.getOrDefault("")

    /**
     * 同上，但可指定超时（毫秒）。用于 `pm install` 这类可能超过 15s 的大文件命令；
     * 默认仍由无参重载保持 15s。
     */
    fun suOut(cmd: String, timeoutMs: Long): String = runCatching {
        val p = Runtime.getRuntime().exec(arrayOf("su", "-c", cmd))
        val text = p.inputStream.bufferedReader().use { it.readText() }
        p.waitFor(timeoutMs, TimeUnit.MILLISECONDS)
        text.trim()
    }.getOrDefault("")

    /** 初始化：关 SELinux、建工作目录、授予权限、加入电池白名单。 */
    fun init(ctx: Context) = Thread {
        su("setenforce 0")
        su("mkdir -p /data/local/tmp/dsh-ago && chmod 777 /data/local/tmp/dsh-ago")
        listOf(
            "android.permission.READ_EXTERNAL_STORAGE",
            "android.permission.WRITE_EXTERNAL_STORAGE",
        ).forEach { su("pm grant ${ctx.packageName} $it") }
        // 防后台被清理（云手机厂商策略无法完全绕过，这是尽力而为）
        su("cmd deviceidle whitelist +${ctx.packageName}")
    }.start()
}
