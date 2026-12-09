package com.dshago

import android.content.Context
import java.io.File

/**
 * 把 assets 子目录递归释放到目标目录。
 *
 * 幂等：调用方用版本文件判断是否需要重新释放（见 [RootNodeLauncher]）。
 * 注意：目标必须在 /data/local/tmp 这类可执行目录，App 私有目录受 SELinux 限制不可 exec。
 */
object AssetExtractor {

    fun extract(ctx: Context, assetDir: String, targetDir: String) {
        val target = File(targetDir)
        if (!target.exists()) target.mkdirs()
        copyTree(ctx, assetDir, target)
    }

    private fun copyTree(ctx: Context, path: String, outDir: File) {
        val children = ctx.assets.list(path) ?: return
        if (children.isEmpty()) {
            // 叶子：是文件
            val out = File(outDir, path.substringAfterLast('/'))
            out.parentFile?.mkdirs()
            ctx.assets.open(path).use { input -> out.outputStream().use { input.copyTo(it) } }
            return
        }
        for (child in children) {
            val childPath = if (path.isEmpty()) child else "$path/$child"
            val childOut = File(outDir, child)
            val grand = ctx.assets.list(childPath) ?: emptyArray()
            if (grand.isEmpty()) {
                childOut.parentFile?.mkdirs()
                ctx.assets.open(childPath).use { input -> childOut.outputStream().use { input.copyTo(it) } }
            } else {
                childOut.mkdirs()
                copyTree(ctx, childPath, childOut)
            }
        }
    }
}
