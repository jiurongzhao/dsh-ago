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
import android.util.Log
import android.widget.Toast

/**
 * 权限层：**默认按无 root**；**只在「用户/智能体明确触发的操作真正需要且当前缺失」时**
 * 才申请一次（启动/onResume 零申请、零 su、零探测）。
 *
 * 策略（2026-12-10 最终口径）：
 * 1) **启动/onResume 只调 [onFlowStart]**：清本流程标记、绑定 ctx，不申请、不跳设置页、不调用 su；
 * 2) **触发点 = 用户/智能体明确要求的操作**：该操作内部调 [require]（Activity）或
 *    [requireSpecial]（只有 ctx 的 Service/桥）；已具备 → true；缺失 → 只弹一次；
 *    用户不主动触发 → 永远没有弹窗；
 * 3) **拒绝/取消不会永久记死**：`perm.<name>.attempted` 只用于**同一流程内防连弹**，
 *    系统框结果返回（[onRequestResult]）或进入新流程（[onFlowStart]）即清除 →
 *    **下次再触发该操作时会再弹一次**；
 * 4) root 已被缓存（之前有明确触发的操作成功过）→ 先试 root 静默授予（不弹框）；否则回退
 *    运行时权限系统申请 / 特殊权限设置页跳转 + Toast 明确提示（不卡死）；
 * 5) 每个能力按 `Build.VERSION.SDK_INT` 判断该版本是否存在，低版本安全跳过，绝不崩溃。
 *
 * 目标机 Android 10（API 29）为实测路径；其余版本仅代码适配，未实测。
 */
object PermissionGate {

    private const val TAG = "dshago"

    private const val REQ_RUNTIME = 7100

    /** 权限申请状态（attempted = 本流程内已申请）SharedPreferences 文件名。 */
    const val PREFS = "dshago_perm"
    private const val KEY_PREFIX = "perm."

    private const val K_READ = "storage.read"
    private const val K_WRITE = "storage.write"
    private const val K_POST_NOTIFICATION = "post_notifications"
    private const val K_OVERLAY = "overlay"
    private const val K_ALL_FILES = "all_files"
    private const val K_BATTERY = "battery"
    private const val K_ACCESSIBILITY = "accessibility"

    private val ALL_KEYS = listOf(
        K_READ, K_WRITE, K_POST_NOTIFICATION, K_OVERLAY, K_ALL_FILES, K_BATTERY, K_ACCESSIBILITY,
    )

    /** 能力枚举 —— 功能代码按「真正需要的能力」调用 [require]。 */
    enum class Need { STORAGE, NOTIFICATIONS, OVERLAY, ALL_FILES, BATTERY, ACCESSIBILITY }

    /** root 静默授予/普通 su 操作的超时（不含授权弹框等待；弹框等待在 ensure 的 30s 里）。 */
    private const val GRANT_TIMEOUT_MS = 20_000L

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun granted(ctx: Context, perm: String): Boolean =
        ctx.checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED

    // ---------------------------------------------------------------- 流程开始（零申请/零 su）

    /**
     * 每次进入前台流程（Activity onCreate/onResume、BootReceiver、Service 启动）调用：
     * 清 `attempted` 标记 + 重置 root 流程去重窗口。
     * **不申请任何权限、不跳设置页、不调用 su**。
     */
    fun onFlowStart(ctx: Context) {
        RootBootstrap.attach(ctx)
        RootBootstrap.noteFlowStart()
        val p = prefs(ctx)
        var changed = false
        for (key in ALL_KEYS) {
            if (p.getBoolean(KEY_PREFIX + key, false)) {
                p.edit().putBoolean(KEY_PREFIX + key, false).apply()
                changed = true
            }
        }
        Log.i(TAG, "[perm] 新流程开始（不主动申请/不调用 su，清 attempted=${changed}）")
    }

    // ---------------------------------------------------------------- 按需申请（触发点）

    /**
     * 功能真正需要某能力时调用（**触发点**，需要 Activity 才能弹系统运行时权限框）。
     * 返回当前是否已具备该能力。
     *
     * - 已具备 → true（并清 attempted）；
     * - 缺失 + 本流程内已申请过（系统框在途 / 刚跳过设置页）→ false，不重复弹；
     * - 缺失 + 本流程未申请过 → 申请一次（root 静默授予 / 系统 requestPermissions /
     *   设置页跳转 + Toast），返回 false（授权是异步的，调用方按返回值降级）。
     */
    fun require(activity: Activity, need: Need): Boolean =
        requireInternal(activity, activity, need)

    /**
     * 只有 Context 的触发点（Service / 智能体桥调用）：
     * 只支持特殊权限（悬浮窗/全文件/电池/无障碍，走设置页 + NEW_TASK 跳转）；
     * 运行时权限必须用 [require] + Activity（无法从 Service 弹系统框）。
     */
    fun requireSpecial(ctx: Context, need: Need): Boolean {
        if (need == Need.STORAGE || need == Need.NOTIFICATIONS) {
            Log.w(TAG, "[perm] $need 需要 Activity 才能申请；此处只查询当前状态")
            return isGranted(ctx, need)
        }
        return requireInternal(ctx, null, need)
    }

    private fun requireInternal(ctx: Context, activity: Activity?, need: Need): Boolean {
        RootBootstrap.attach(ctx)
        if (isGranted(ctx, need)) {
            clearAttempted(ctx, need)
            return true
        }
        if (activity == null && (need == Need.STORAGE || need == Need.NOTIFICATIONS)) {
            Log.w(TAG, "[perm] $need 缺失但无 Activity，无法弹系统框（调用方需带 Activity 或用 requireSpecial）")
            return false
        }
        if (isAttempted(ctx, need)) {
            Log.i(TAG, "[perm] $need 本流程内已申请过（在途/已提示），避免连弹 → 不再弹")
            return false
        }
        markAttempted(ctx, need)
        Log.i(TAG, "[perm] $need 缺失 → 触发一次申请（本次触发只弹一次，拒绝后下次触发可再弹）")

        return when (need) {
            Need.STORAGE, Need.NOTIFICATIONS ->
                if (activity != null) requestRuntime(activity, need) else false
            Need.OVERLAY, Need.ALL_FILES, Need.BATTERY, Need.ACCESSIBILITY ->
                grantSpecial(ctx, need)
        }
    }

    /** 系统权限框结果回传（Activity.onRequestPermissionsResult 转发）：清标记 → 下次需要可再弹。 */
    fun onRequestResult(ctx: Context, requestCode: Int) {
        if (requestCode != REQ_RUNTIME) return
        // 结果已回来，本轮 attempted 使命结束：拒绝/取消不再记死
        clearAttempted(ctx, Need.STORAGE)
        clearAttempted(ctx, Need.NOTIFICATIONS)
        Log.i(TAG, "[perm] 系统权限结果已返回：清运行时权限 attempted（下次需要可再申请一次）")
    }

    private fun clearAttempted(ctx: Context, need: Need) {
        for (key in keysOf(need)) {
            prefs(ctx).edit().putBoolean(KEY_PREFIX + key, false).apply()
        }
    }

    private fun markAttempted(ctx: Context, need: Need) {
        for (key in keysOf(need)) {
            prefs(ctx).edit().putBoolean(KEY_PREFIX + key, true).apply()
        }
    }

    private fun isAttempted(ctx: Context, need: Need): Boolean =
        keysOf(need).any { prefs(ctx).getBoolean(KEY_PREFIX + it, false) }

    private fun keysOf(need: Need): List<String> = when (need) {
        Need.STORAGE -> listOf(K_READ, K_WRITE)
        Need.NOTIFICATIONS -> listOf(K_POST_NOTIFICATION)
        Need.OVERLAY -> listOf(K_OVERLAY)
        Need.ALL_FILES -> listOf(K_ALL_FILES)
        Need.BATTERY -> listOf(K_BATTERY)
        Need.ACCESSIBILITY -> listOf(K_ACCESSIBILITY)
    }

    // ---------------------------------------------------------------- 当前是否已具备

    /** 查询某能力当前是否已具备（只查询，不申请、不弹框、零 su）。 */
    fun isGranted(ctx: Context, need: Need): Boolean = runCatching {
        when (need) {
            Need.STORAGE -> listOf(
                Manifest.permission.READ_EXTERNAL_STORAGE,
                Manifest.permission.WRITE_EXTERNAL_STORAGE,
            ).all { granted(ctx, it) }

            Need.NOTIFICATIONS ->
                Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                    granted(ctx, Manifest.permission.POST_NOTIFICATIONS)

            Need.OVERLAY -> Settings.canDrawOverlays(ctx)

            Need.ALL_FILES ->
                Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager()

            Need.BATTERY -> {
                val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
                pm == null || pm.isIgnoringBatteryOptimizations(ctx.packageName)
            }

            Need.ACCESSIBILITY -> accessibilityEnabled(ctx)
        }
    }.getOrDefault(false)

    // ---------------------------------------------------------------- 申请实现

    private fun runtimePermsOf(need: Need): List<String> = when (need) {
        Need.STORAGE -> listOf(
            Manifest.permission.READ_EXTERNAL_STORAGE,
            Manifest.permission.WRITE_EXTERNAL_STORAGE,
        )
        Need.NOTIFICATIONS ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                listOf(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                emptyList()
            }
        else -> emptyList()
    }

    /** 运行时权限：有 root 缓存 → 先 root 静默授予（单次 su）；否则系统 requestPermissions。 */
    private fun requestRuntime(activity: Activity, need: Need): Boolean {
        val missing = runtimePermsOf(need).filter { !granted(activity, it) }
        if (missing.isEmpty()) return true

        if (RootBootstrap.hasRootCached(activity)) {
            Log.i(TAG, "[perm] $need 缺失 → 有 root 缓存，尝试静默授予（单次 su）")
            val all = missing.all { perm ->
                RootBootstrap.runAsRoot(activity, "pm grant ${activity.packageName} $perm", GRANT_TIMEOUT_MS)
            }
            if (all && isGranted(activity, need)) {
                clearAttempted(activity, need)
                Log.i(TAG, "[perm] root 静默授予 $need 成功")
                return true
            }
            Log.w(TAG, "[perm] root 静默授予 $need 未成功 → 回退系统申请")
        }

        Log.i(TAG, "[perm] $need 缺失 → 系统申请：${missing.joinToString(",")}")
        runCatching { activity.requestPermissions(missing.toTypedArray(), REQ_RUNTIME) }
            .onFailure { Log.w(TAG, "[perm] requestPermissions 失败：${it.message}") }
        return false
    }

    /** 特殊权限：root 已缓存则静默授予（不弹框）→ 否则跳设置页 + Toast 明确提示。 */
    private fun grantSpecial(ctx: Context, need: Need): Boolean {
        val pkg = ctx.packageName
        val rootCmd = when (need) {
            Need.OVERLAY -> "appops set $pkg SYSTEM_ALERT_WINDOW allow 2>/dev/null"
            Need.ALL_FILES -> "appops set $pkg MANAGE_EXTERNAL_STORAGE allow 2>/dev/null"
            Need.BATTERY -> "cmd deviceidle whitelist +$pkg 2>/dev/null"
            Need.ACCESSIBILITY -> RootBootstrap.accessibilityGrantCmd(pkg)
            else -> null
        }
        val action = actionOf(need)
        val hint = hintOf(need)

        if (rootCmd != null) {
            Log.i(TAG, "[perm] $need 缺失 → 尝试 root 静默授予一次（单次 su）")
            if (RootBootstrap.runAsRoot(ctx, rootCmd, GRANT_TIMEOUT_MS) && isGranted(ctx, need)) {
                clearAttempted(ctx, need)
                Log.i(TAG, "[perm] root 静默授予 $need 成功")
                return true
            }
            Log.w(TAG, "[perm] $need root 静默授予未成功（无 root/被拒）→ 回退系统设置页并提示")
        }

        toast(ctx, hint)
        openSettings(ctx, action, if (need == Need.ACCESSIBILITY) null else pkg)
        return false
    }

    private fun actionOf(need: Need): String = when (need) {
        Need.OVERLAY -> Settings.ACTION_MANAGE_OVERLAY_PERMISSION
        Need.ALL_FILES -> Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION
        Need.BATTERY -> Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
        else -> Settings.ACTION_ACCESSIBILITY_SETTINGS
    }

    private fun hintOf(need: Need): String = when (need) {
        Need.OVERLAY -> "请允许「显示在其他应用上层」（悬浮窗）"
        Need.ALL_FILES -> "请允许「所有文件访问」"
        Need.BATTERY -> "请允许「忽略电池优化」（防后台被杀）"
        Need.ACCESSIBILITY -> "请在「无障碍」中开启 DSH AGO（无 root 时需手动开启）"
        Need.STORAGE -> "请允许存储权限"
        Need.NOTIFICATIONS -> "请允许通知权限"
    }

    /** 本 App 的无障碍服务是否已在 secure settings 里启用。 */
    private fun accessibilityEnabled(ctx: Context): Boolean = runCatching {
        val component = "${ctx.packageName}/.DshAccessibilityService"
        val cur = Settings.Secure.getString(
            ctx.contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
        Settings.Secure.getInt(ctx.contentResolver, Settings.Secure.ACCESSIBILITY_ENABLED, 0) == 1 &&
            cur.split(':').any { it.equals(component, ignoreCase = true) }
    }.getOrDefault(false)

    // ---------------------------------------------------------------- 工具

    /** 打开系统设置页；pkg 非空时追加 `package:` 数据直跳本应用页面。 */
    private fun openSettings(ctx: Context, action: String, pkg: String?) {
        runCatching {
            val intent = Intent(action)
            if (pkg != null) intent.data = Uri.parse("package:$pkg")
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(intent)
        }.onFailure {
            Log.w(TAG, "[perm] 打开设置页失败（$action）：${it.message}")
        }
    }

    private fun toast(ctx: Context, msg: String) {
        runCatching { Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show() }
    }

    // ---------------------------------------------------------------- 兼容旧接口

    @Deprecated("改用 require(activity, Need.*)：只在需要时申请")
    fun requestRuntimePermissions(activity: Activity): Boolean = require(activity, Need.STORAGE)

    @Deprecated("改用 RootBootstrap.hasRootCached(ctx)（读缓存，零 su）")
    fun hasRoot(ctx: Context): Boolean = RootBootstrap.hasRootCached(ctx)

    @Deprecated("改用 RootBootstrap.rootCachedInMemory()（读进程内缓存，零 su）")
    fun hasRoot(): Boolean = RootBootstrap.rootCachedInMemory()
}
