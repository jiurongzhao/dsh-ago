package com.dshago

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log

/**
 * 常驻前台服务：保持 node server/start.js 存活，实现「秒开」。
 *
 * 架构要点：
 *  - root：node 由 [RootNodeLauncher] 经 `su + nohup` 后台启动（独立进程，App 被杀 node 仍在）；
 *  - 无 root：node 由 ProcessBuilder 从 filesDir/runtime exec（App 子进程，App 被杀随之退出）；
 *  - 前台通知（常驻、不可划掉）+ `START_STICKY`：服务被系统回收后自动重建；
 *  - 监控线程：周期调用 [RootNodeLauncher.launch]（幂等，内部已做 pid 文件 / proc 校验或 8080 探测），
 *    node 意外退出后自动拉起。
 *
 * 无 androidx：纯 android.app.Service + Notification，复用现有 root/bionic exec 通道。
 */
class DshServerService : Service() {

    @Volatile
    private var monitorRunning = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startAsForeground()
        startMonitor()
        return START_STICKY
    }

    /** 前台通知：API 26+ 建渠道（minSdk 28 安全）；API 34+ 必须显式传 dataSync 类型。 */
    private fun startAsForeground() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.server_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply { description = getString(R.string.server_channel_desc) }
            nm.createNotificationChannel(channel)
        }

        val pi = PendingIntent.getActivity(
            this,
            0,
            Intent(this, InitActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE,
        )

        val notif = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.server_channel_name))
            .setContentIntent(pi)
            .setOngoing(true)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            @Suppress("DEPRECATION")
            startForeground(NOTIF_ID, notif)
        }
    }

    /**
     * 监控线程：立即执行一次 [RootNodeLauncher.launch]，之后每 [MONITOR_INTERVAL_MS] 检查一次。
     * launch 是同步探测（pid 文件 / proc / 8080）调用，必须在后台线程跑，不能在 onStartCommand（主线程）里阻塞。
     */
    private fun startMonitor() {
        if (monitorRunning) return
        monitorRunning = true
        Thread {
            Log.i(TAG, "[svc] 监控线程启动，interval=${MONITOR_INTERVAL_MS}ms")
            while (monitorRunning) {
                try {
                    RootNodeLauncher.launch(this)
                } catch (t: Throwable) {
                    Log.w(TAG, "[svc] 监控检查异常：${t.message}")
                }
                try {
                    Thread.sleep(MONITOR_INTERVAL_MS)
                } catch (ignored: InterruptedException) {
                    break
                }
            }
            Log.i(TAG, "[svc] 监控线程退出")
        }.apply {
            name = "dsh-server-monitor"
            isDaemon = true
            start()
        }
    }

    override fun onDestroy() {
        monitorRunning = false
        super.onDestroy()
    }

    companion object {
        private const val TAG = "dshago"
        private const val CHANNEL_ID = "dsh_server"
        private const val NOTIF_ID = 2001
        private const val MONITOR_INTERVAL_MS = 5_000L

        /** 便捷启动：O+ 用 startForegroundService，否则 startService。幂等，重复调用无害。 */
        fun start(ctx: Context) {
            runCatching {
                val intent = Intent(ctx, DshServerService::class.java)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    ctx.startForegroundService(intent)
                } else {
                    @Suppress("DEPRECATION")
                    ctx.startService(intent)
                }
            }.onFailure {
                Log.w(TAG, "[svc] 启动前台服务失败：${it.message}")
            }
        }
    }
}
