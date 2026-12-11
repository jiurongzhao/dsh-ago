package com.dshago

import android.content.Context
import android.util.Log
import java.io.File

/**
 * 引擎/用户数据分层（借鉴 #12）：用户数据放在 filesDir/dsh-home，**不随 runtime 目录替换**。
 * 首启/升级时把旧的 runtime/.dsh 迁移过来（一次性），之后引擎事务升级不再搬用户数据。
 */
object EngineLayout {
    private const val TAG = "dshago"

    fun dshHome(ctx: Context): File = File(ctx.filesDir, "dsh-home")

    /** 迁移旧布局：<runtime>/.dsh → filesDir/dsh-home（目标已存在则不动）。 */
    fun migrateUserData(ctx: Context, runtimeDir: File) {
        val target = dshHome(ctx)
        if (target.exists()) return
        val legacy = File(runtimeDir, ".dsh")
        if (!legacy.isDirectory) return
        val ok = legacy.renameTo(target)
        Log.i(TAG, "[engine] 用户数据迁移 ${legacy.absolutePath} → ${target.absolutePath} ok=$ok")
        if (!ok) runCatching { legacy.copyRecursively(target, overwrite = false) }
    }
}
