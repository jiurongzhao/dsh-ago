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

    /** 幂等解压（后台线程调用）。 */
    fun ensure(ctx: Context): File {
        readyRoot(ctx)?.let { return it }
        val dir = root(ctx)
        if (dir.exists()) dir.deleteRecursively()
        dir.mkdirs()
        TarGzExtractor.extractAuto(ctx, ASSET, dir.absolutePath)
        listOf("proot", "libexec/proot/loader", "libexec/proot/loader32", "busybox-static")
            .map { File(dir, it) }
            .filter { it.isFile }
            .forEach { it.setExecutable(true, false) }
        File(dir, MARKER).writeText(VERSION)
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
