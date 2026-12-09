package com.dshago

import android.content.Context
import java.io.File

/**
 * 释放内置 runtime 并以 root 守护进程启动 Node 服务。
 *
 * 关键设计：
 * 1. 工作目录固定 /data/local/tmp/dsh-ago（App 私有目录不可 exec）；
 * 2. nohup + pid 文件 → 服务脱离 App 生命周期（UI 被杀服务仍在）；
 * 3. 版本号 + pgrep 双幂等，避免重复启动抢端口。
 *
 * 风险：node 以 root 运行，模型可通过工具拿 root。这是「最高权限」的直接后果。
 */
object RootNodeLauncher {

    private const val DIR = "/data/local/tmp/dsh-ago"
    private const val DSH_PORT = 7070
    private const val TERM_PORT = 8081

    fun ensure(ctx: Context) = Thread {
        val version = runCatching {
            ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName
        }.getOrDefault("0")

        // 1) 版本不一致才重新释放 assets
        if (RootBootstrap.suOut("cat $DIR/.version 2>/dev/null") != version) {
            AssetExtractor.extract(ctx, "runtime", DIR)
            RootBootstrap.su("chmod 755 $DIR/node")
            RootBootstrap.su("find $DIR/vendor -name '*.node' -exec chmod 755 {} \\; 2>/dev/null")
            RootBootstrap.su("echo $version > $DIR/.version")
        }

        // 2) 已在跑就不重复启动
        if (RootBootstrap.suOut("pgrep -f 'start.js'").isNotBlank()) return@Thread

        // 3) root 守护进程启动：入口是 DIR/server/start.js（assets/runtime/server/ 释放而来）；
        // DSH_VENDOR 必须指到 dsh 包本身（其入口是 lib/bin.js），否则 spawn 必失败。
        val cmd = "cd $DIR && " +
            "DSH_VENDOR=$DIR/vendor/deepseek-ai/dsh " +
            "nohup ./node server/start.js --port $DSH_PORT --term-port $TERM_PORT " +
            ">> $DIR/dsh.log 2>&1 & echo \$! > $DIR/dsh.pid"
        RootBootstrap.su(cmd)

        // 4) 记录启动后的 pid 便于诊断
        val pid = RootBootstrap.suOut("cat $DIR/dsh.pid 2>/dev/null")
        if (pid.isBlank()) {
            RootBootstrap.su("echo 'start failed' >> $DIR/dsh.log")
        }
    }.start()
}
