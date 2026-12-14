package com.dshago

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.PixelFormat
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button

/**
 * 可选悬浮窗（前台服务）：一个可拖动的小按钮，点开跳转 MainActivity（终端页面）。
 *
 * - 仅当 `Settings.canDrawOverlays()` 为 true 才实际添加悬浮窗，否则直接停服（不崩溃）；
 * - **按需授权**：用户/智能体打开悬浮终端时，若缺悬浮窗权限才申请一次
 *   （root 已 GRANTED → 静默 appops；否则跳设置页 + Toast），拒绝只影响本次，下次触发再问；
 * - 悬浮窗使用 `TYPE_APPLICATION_OVERLAY`（API 26+；minSdk 29，安全）；
 * - 前台服务类型：API 34+ 必须显式传 dataSync（与 Manifest foregroundServiceType 一致），
 *   <34 用旧 2 参 startForeground（3 参自 API 29 起存在，按 34 分界最稳妥）。
 */
class FloatingTerminalService : Service() {

    private var windowManager: WindowManager? = null
    private var overlay: View? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startAsForeground()

        // 悬浮窗权限检查：缺权限才**按需申请一次**（用户触发路径才走到这里）；
        // 失败（首次跳设置页 / 被拒）本次停服，不卡死、不反复弹。下次再触发可再弹一次。
        if (!Settings.canDrawOverlays(this)) {
            val ok = PermissionGate.requireSpecial(this, PermissionGate.Need.OVERLAY)
            Log.i(NOTIF_TAG, "[float] 无悬浮窗权限，onStartCommand require 结果=$ok → 停止本次服务")
            stopSelf()
            return START_NOT_STICKY
        }
        showOverlay()
        return START_STICKY
    }

    private fun startAsForeground() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        // 通知渠道：API 26+（minSdk 29，安全）
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.floating_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply { description = getString(R.string.floating_channel_desc) }
            nm.createNotificationChannel(channel)
        }

        val notif = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.floating_channel_name))
            .setOngoing(true)
            .build()

        // 前台服务类型：API 34+ 必须显式声明 dataSync；<34 用 2 参（避免低版本异常）
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            @Suppress("DEPRECATION")
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun showOverlay() {
        val wm = getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
        windowManager = wm

        // 幂等：重复 onStartCommand 时先移除旧悬浮窗，避免 addView 叠加和引用泄漏。
        removeOverlay()

        val btn = Button(this)
        btn.text = getString(R.string.floating_button_text)
        btn.setOnClickListener { openMain() }
        overlay = btn

        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, // API 26+；minSdk 29 安全
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = 0
            y = 200
        }

        // 拖动：按下记录起点，移动时更新 x/y
        var startX = 0f
        var startY = 0f
        var touchX = 0f
        var touchY = 0f
        btn.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    startX = lp.x.toFloat()
                    startY = lp.y.toFloat()
                    touchX = event.rawX
                    touchY = event.rawY
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    lp.x = (startX + (event.rawX - touchX)).toInt()
                    lp.y = (startY + (event.rawY - touchY)).toInt()
                    runCatching { wm.updateViewLayout(btn, lp) }
                    true
                }
                else -> false
            }
        }

        runCatching { wm.addView(btn, lp) }
            .onFailure { overlay = null }
    }

    private fun removeOverlay() {
        val view = overlay
        overlay = null
        if (view != null) {
            runCatching { windowManager?.removeView(view) }
        }
    }

    private fun openMain() {
        runCatching {
            val intent = Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(intent)
        }
    }

    override fun onDestroy() {
        removeOverlay()
        windowManager = null
        super.onDestroy()
    }

    companion object {
        private const val NOTIF_TAG = "dshago"
        private const val CHANNEL_ID = "floating_terminal"
        private const val NOTIF_ID = 1001

        /**
         * 便捷启动入口（**用户/智能体明确打开悬浮终端时调用**）：
         * 缺悬浮窗权限 → 按需申请一次（GRANTED 静默 / 否则设置页 + Toast），本次不启动。
         */
        fun start(ctx: Context) {
            if (!Settings.canDrawOverlays(ctx) &&
                !PermissionGate.requireSpecial(ctx, PermissionGate.Need.OVERLAY)
            ) {
                Log.i(NOTIF_TAG, "[float] 缺悬浮窗权限（已提示/跳设置页），本次不启动")
                return
            }
            val intent = Intent(ctx, FloatingTerminalService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(intent)
            } else {
                ctx.startService(intent)
            }
        }
    }
}
