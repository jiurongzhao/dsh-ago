package com.dshago

import android.content.Context
import java.io.File

/**
 * 内嵌 Termux 风格 Linux 环境（proot + Alpine rootfs）。
 *
 * 资产 `linux-payload.tar.gz` 内含：
 *   proot、lib/libtalloc.so.2、lib/libandroid-shmem.so、
 *   libexec/proot/loader{32}、rootfs/（Alpine，busybox 链接已相对化）。
 * 首次启动解压到 filesDir/linux；App 自己解压 → SELinux 上下文天然正确。
 */
object LinuxEnvironment {
    private const val ASSET = "linux-payload.tar.gz"
    private const val MARKER = ".ready"
    private const val VERSION = "15"

    fun root(ctx: Context): File = File(ctx.filesDir, "linux")

    /** 已解压的根目录；未解压返回 null。 */
    fun readyRoot(ctx: Context): File? {
        val dir = root(ctx)
        val marker = File(dir, MARKER)
        return if (marker.isFile && marker.readText().trim() == VERSION && File(dir, "proot").isFile) dir else null
    }

    /** 串行化解压：InitActivity.onCreate / onResume / MainActivity 三处都会起线程调用。 */
    private val ensureLock = Any()

    /**
     * 幂等解压（后台线程调用）。
     *
     * 并发说明：调用方有三处（InitActivity.onCreate、onResume、MainActivity.onCreate），
     * 原先各自 `deleteRecursively()` + 解压，会互删正在写的目录 —— 表现为满屏
     * `[tar] 写条目失败 … EACCES`、marker 永远写不上、每次启动都重解压。
     * 现在：锁内双检 + 解压到 linux.next 再原子换入，任何时刻不会出现半个目录。
     */
    fun ensure(ctx: Context): File {
        readyRoot(ctx)?.let { return it }
        val dir = root(ctx)
        synchronized(ensureLock) {
            readyRoot(ctx)?.let { return it }
            val next = File(ctx.filesDir, "linux.next")
            if (next.exists()) next.deleteRecursively()
            next.mkdirs()
            TarGzExtractor.extractAuto(ctx, ASSET, next.absolutePath)
            listOf("proot", "libexec/proot/loader", "libexec/proot/loader32", "busybox-static")
                .map { File(next, it) }
                .filter { it.isFile }
                .forEach { it.setExecutable(true, false) }
            // 只有真的解出 proot 才算成功，避免把坏树标成 ready
            check(File(next, "proot").isFile) { "linux payload 解压不完整（缺 proot）" }
            File(next, MARKER).writeText(VERSION)
            // 原子换入：旧目录先让位，再把 next 改名成正式目录
            if (dir.exists() && !dir.deleteRecursively()) {
                throw IllegalStateException("无法清理旧 linux 目录：${dir.absolutePath}")
            }
            check(next.renameTo(dir)) { "linux 目录换入失败：${next.absolutePath} -> ${dir.absolutePath}" }
        }
        // 原生 bash shim：解压完成后把 runtime/bin/bash 换成 rootfastd 符号链接（去掉 shell 解释器开销）
        runCatching {
            val bash = File(ctx.filesDir, "runtime/bin/bash")
            val native = File(dir, "rootfastd")
            if (native.isFile && bash.parentFile?.isDirectory == true) {
                bash.delete()
                java.nio.file.Files.createSymbolicLink(
                    bash.toPath(), java.nio.file.Paths.get("../../linux/rootfastd")
                )
            }
        }
        return dir
    }

    fun loader(dir: File): File = File(dir, "libexec/proot/loader")
    fun rootfs(dir: File): File = File(dir, "rootfs")
}
