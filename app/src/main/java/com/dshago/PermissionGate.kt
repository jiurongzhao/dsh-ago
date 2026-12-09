package com.dshago

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.provider.Settings

/**
 * 权限层：按需申请全部权限。
 *
 * 策略（矩阵见 docs/PERMISSIONS.md）：
 * - 每个能力先按 `Build.VERSION.SDK_INT` 判断该版本是否存在，低版本安全跳过，
 *   绝不因 API 不存在而崩溃（例如 API 29 无 MANAGE_EXTERNAL_STORAGE、无 POST_NOTIFICATIONS）；
 * - 优先 root 静默授予（pm grant / appops / settings put / cmd deviceidle whitelist）；
 * - 无 root 才回退到 Intent 跳转系统设置页 / requestPermissions。
 *
 * 目标机 Android 10（API 29）为实测路径；其余版本仅代码适配，未实测。
 */
object PermissionGate {

    private const val REQ_RUNTIME = 7100

    /** 判断是否有可用 root：`su -c id` 退出码 0 即视为 root 可用。 */
    fun hasRoot(): Boolean = RootBootstrap.su("id")

    /** 运行时权限是否已授予（API 23+；minSdk 29 安全）。 */
    private fun granted(ctx: Context, perm: String): Boolean =
        ctx.checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED

    /** 入口：异步执行整套权限流程（不阻塞 UI）。 */
    fun init(ctx: Context) = Thread {
        if (hasRoot()) {
            grantViaRoot(ctx)
        } else {
            requestSpecialViaIntent(ctx)
        }
    }.start()

    /**
     * root 静默授予（目标机实测路径）。逐条用 SDK_INT 守卫，低版本跳过。
     */
    private fun grantViaRoot(ctx: Context) {
        val pkg = ctx.packageName

        // 存储读/写：全版本（API 29 旧模型；30+ scope storage 下 READ/WRITE 仍可声明）
        RootBootstrap.su("pm grant $pkg ${Manifest.permission.READ_EXTERNAL_STORAGE}")
        RootBootstrap.su("pm grant $pkg ${Manifest.permission.WRITE_EXTERNAL_STORAGE}")

        // 全文件访问：仅 API 30+ 存在 MANAGE_EXTERNAL_STORAGE op。
        // Android 10（API 29）无此 op，实测 `appops set ... MANAGE_EXTERNAL_STORAGE allow`
        // 返回 "Error: Unknown operation string"，故 <30 直接跳过，走旧存储模型。
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            RootBootstrap.su("appops set $pkg MANAGE_EXTERNAL_STORAGE allow")
        }

        // 通知：仅 API 33+ 需要 POST_NOTIFICATIONS；<33 默认已授予，跳过。
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            RootBootstrap.su("pm grant $pkg ${Manifest.permission.POST_NOTIFICATIONS}")
            RootBootstrap.su("appops set $pkg POST_NOTIFICATION allow")
        }

        // 悬浮窗：SYSTEM_ALERT_WINDOW 通过 appops 静默授予（全版本）。
        RootBootstrap.su("appops set $pkg SYSTEM_ALERT_WINDOW allow")

        // 后台不受限：加入电池优化白名单（cmd deviceidle whitelist，全版本）。
        RootBootstrap.su("cmd deviceidle whitelist +$pkg")

        // 无障碍：直接写 secure settings 启用本服务（全版本，组件名用 . 缩写）。
        val acc = "$pkg/.DshAccessibilityService"
        RootBootstrap.su("settings put secure enabled_accessibility_services $acc")
        RootBootstrap.su("settings put secure accessibility_enabled 1")
    }

    /**
     * 无 root 回退：特殊权限用 Intent 跳转系统设置页。
     * 每个能力同样按 SDK_INT 判断；页面打开失败由 runCatching 吞掉，不影响主流程。
     */
    private fun requestSpecialViaIntent(ctx: Context) {
        // 悬浮窗：Settings.canDrawOverlays() 自 API 23+ 可用
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) {
            openSettings(ctx, Settings.ACTION_MANAGE_OVERLAY_PERMISSION, ctx.packageName)
        }

        // 全文件：Environment.isExternalStorageManager() 自 API 30+ 可用；
        // <30 无此权限与对应设置页，走旧存储权限，跳过。
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
            openSettings(ctx, Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, ctx.packageName)
        }

        // 忽略电池优化：isIgnoringBatteryOptimizations() 自 API 23+ 可用
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
            !pm.isIgnoringBatteryOptimizations(ctx.packageName)
        ) {
            openSettings(ctx, Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, ctx.packageName)
        }

        // 无障碍：跳到无障碍设置页（让用户手动开启）
        openSettings(ctx, Settings.ACTION_ACCESSIBILITY_SETTINGS, null)
    }

    /**
     * 运行时权限申请（存储读/写 + 通知），需 Activity 上下文。
     * - 通知：仅 API 33+ 申请 POST_NOTIFICATIONS；<33 视为已授予，不申请。
     * - 已授予的自动跳过，避免重复弹窗。
     */
    fun requestRuntimePermissions(activity: Activity) {
        val perms = mutableListOf<String>()

        if (!granted(activity, Manifest.permission.READ_EXTERNAL_STORAGE)) {
            perms += Manifest.permission.READ_EXTERNAL_STORAGE
        }
        if (!granted(activity, Manifest.permission.WRITE_EXTERNAL_STORAGE)) {
            perms += Manifest.permission.WRITE_EXTERNAL_STORAGE
        }
        // API 33+ 才存在 POST_NOTIFICATIONS；<33 默认已授予，跳过（Manifest 常量编译期内联，安全引用）
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !granted(activity, Manifest.permission.POST_NOTIFICATIONS)
        ) {
            perms += Manifest.permission.POST_NOTIFICATIONS
        }

        if (perms.isNotEmpty()) {
            activity.requestPermissions(perms.toTypedArray(), REQ_RUNTIME)
        }
    }

    /** 打开系统设置页；pkg 非空时追加 `package:` 数据直跳本应用页面。 */
    private fun openSettings(ctx: Context, action: String, pkg: String?) {
        runCatching {
            val intent = Intent(action)
            if (pkg != null) intent.data = Uri.parse("package:$pkg")
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(intent)
        }
    }
}
