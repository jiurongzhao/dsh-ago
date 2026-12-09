package com.dshago

import android.content.Context
import android.content.Intent
import android.util.Log
import java.io.File

/**
 * 内置浏览器内核的发现、安装与「首次运行」预处理。
 *
 * 两种形态：
 *   1. 内核由 `scripts/update-kernel.sh` 单独装（当前主路径）：包名以 `kernel/manifest.json`
 *      的 `package` 为准，实测是 **org.cromite.cromite**（Cromite）。
 *   2. APK 内置 Chromium（`assets/chromium/browser.apk`，可选）：装机后静默安装，包名通常
 *      是 org.chromium.chrome.browser。
 *
 * 关键事实（2026-12-09 真机实测）：
 *   - 旧实现把包名写死成 org.chromium.chrome.browser，而清单装的是 org.cromite.cromite
 *     → `isAvailable()` 恒 false，App 永远退回系统 WebView，内核装了等于没装。
 *   - Cromite/Chromium 首次启动会进 FirstRunActivity（「Welcome to …」）；本云手机不接受合成
 *     输入（input tap/swipe/keyevent 退出码 0 但界面不变），自动化点不过去。
 *     实测可通过**预置 SharedPreferences** 跳过：
 *       shared_prefs/<pkg>_preferences.xml  加 <boolean name="first_run_flow" value="true"/>
 *       shared_prefs/ChromePrefs.xml        同样加 first_run_flow
 *     在 app_chrome / shared_prefs 全清的空状态下，先写这两份再启动，直接进 chrome.Main。
 *   - 写别的 App 的数据目录需要 root（本工程本来就要求 root）；失败时只记日志，
 *     App 会继续用系统 WebView，不影响可用性。
 */
object ChromiumProvisioner {

    private const val TAG = "dshago"

    /** 内置 Chromium 的默认包名（assets/chromium/browser.apk 的 applicationId）。 */
    const val PKG = "org.chromium.chrome.browser"

    /** 已装内核的候选包名（按优先级）。prefs 里可用 kernel.browser.package 覆盖。 */
    private val CANDIDATES = listOf(
        "org.cromite.cromite",
        "org.chromium.chrome.browser",
        "com.android.chrome",
    )

    private const val PREFS = "dshago"
    private const val KEY_PKG = "kernel.browser.package"
    private const val KEY_SEEDED_PREFIX = "kernel.browser.seeded."

    // ---------------------------------------------------------------- 发现

    /** 本机已安装、可用的浏览器内核包名；找不到返回 null。 */
    fun installedPackage(ctx: Context): String? {
        val pref = ctx.getSharedPreferences(PREFS, 0).getString(KEY_PKG, null)
        val order = if (!pref.isNullOrBlank()) listOf(pref) + CANDIDATES else CANDIDATES
        val pm = ctx.packageManager
        return order.firstOrNull { pkg ->
            runCatching { pm.getLaunchIntentForPackage(pkg) != null }.getOrDefault(false)
        }
    }

    /** 是否有可用内核（等价于旧 [isInstalled]，但会真正解析包名）。 */
    fun isInstalled(ctx: Context): Boolean = installedPackage(ctx) != null

    // ---------------------------------------------------------------- 预处理（同步，快）

    /**
     * 启动前预处理：给已装内核预置「跳过首次运行」的 prefs。
     *
     * 只在「第一次见到这个包」时做一次（结果记在 prefs），后续启动零开销；
     * 失败（无 root / 数据目录不可写）只记日志并留待下次。
     */
    fun prepareSync(ctx: Context): Boolean {
        val pkg = installedPackage(ctx) ?: return false
        if (seeded(ctx, pkg)) return true
        // 2026-12-10 修正（最终口径：默认按无 root）：启动期**不主动 su / 不弹授权框**。
        // 只有 root 已被其它明确触发的操作成功缓存后，这里才顺手做静默预置（缓存命中、无弹框）；
        // 否则跳过（Chromium 会停在首次运行页时由用户显式触发 root 后再预置）。
        if (!RootBootstrap.hasRootCached(ctx)) {
            Log.i(TAG, "[kernel] root 未缓存（默认无 root），跳过首次运行预置（不弹 su）")
            return false
        }
        val t0 = System.currentTimeMillis()
        val ok = seedFirstRun(ctx, pkg)
        if (ok) {
            markSeeded(ctx, pkg)
            Log.i(TAG, "[kernel] 已预置首次运行状态：$pkg（${System.currentTimeMillis() - t0}ms）")
        } else {
            Log.w(TAG, "[kernel] 预置首次运行状态失败（无 root？）：$pkg")
        }
        return ok
    }

    private fun seeded(ctx: Context, pkg: String): Boolean =
        ctx.getSharedPreferences(PREFS, 0).getBoolean(KEY_SEEDED_PREFIX + pkg, false)

    private fun markSeeded(ctx: Context, pkg: String) {
        ctx.getSharedPreferences(PREFS, 0).edit()
            .putBoolean(KEY_SEEDED_PREFIX + pkg, true)
            .apply()
    }

    /**
     * 把 first_run_flow=true 写进浏览器自己的 SharedPreferences（需要 root）。
     *
     * 做法：App 先在自己的私有目录生成一份合法 XML，再用 `su -c` 复制/合并到目标 App 的
     * shared_prefs（避免在 shell 里转义整段 XML）。目标文件已存在时用 sed 在 `</map>` 前补一行。
     */
    fun seedFirstRun(ctx: Context, pkg: String): Boolean {
        val dataDir = "/data/data/$pkg"
        val prefsDir = "$dataDir/shared_prefs"
        val main = "$prefsDir/${pkg}_preferences.xml"
        val chrome = "$prefsDir/ChromePrefs.xml"
        val tmp = File(ctx.filesDir, "fre-$pkg.xml")
        val xml = "<?xml version=\"1.0\" encoding=\"utf-8\" standalone=\"yes\" ?>\n" +
            "<map>\n" +
            "    <boolean name=\"first_run_flow\" value=\"true\" />\n" +
            "</map>\n"
        return runCatching {
            tmp.writeText(xml)
            val cmd = "D='$prefsDir'; mkdir -p \"\$D\"; " +
                "for F in '$main' '$chrome'; do " +
                "if [ -f \"\$F\" ]; then grep -q first_run_flow \"\$F\" || " +
                "sed -i 's#</map>#    <boolean name=\"first_run_flow\" value=\"true\" />\\n</map>#' \"\$F\"; " +
                "else cp '${tmp.absolutePath}' \"\$F\"; fi; done; " +
                "chown \$(stat -c %u '$dataDir'):\$(stat -c %g '$dataDir') '$main' '$chrome' 2>/dev/null; " +
                "chmod 600 '$main' '$chrome' 2>/dev/null; " +
                // 分两条 grep：多文件 `grep -c` 会输出 `file:count`，解析不出来会被误判成失败。
                "grep -c first_run_flow '$main' 2>/dev/null; " +
                "grep -c first_run_flow '$chrome' 2>/dev/null; true"
            // 走统一状态机：失败时置 root 诊断（available=false/deniedAt）→ 后续启动不再反复尝试
            val out = RootBootstrap.runAsRootOut(ctx, cmd, 20_000L)
            // 两条 grep -c 各输出一个计数；任一为 0 或缺失即失败
            val counts = out.lines().mapNotNull { it.trim().toIntOrNull() }
            counts.size >= 2 && counts.all { it >= 1 }
        }.getOrElse {
            Log.w(TAG, "[kernel] seedFirstRun 异常：${it.message}")
            false
        }
    }

    // ---------------------------------------------------------------- 内置 APK 安装（可选）

    /**
     * 首次启动把内置的 Chromium APK 静默安装到 user 0（仅当 assets/chromium/browser.apk 存在）。
     * 安装后立刻预置首次运行状态。
     */
    fun ensure(ctx: Context) = Thread {
        if (installedPackage(ctx) != null) {
            prepareSync(ctx)
            return@Thread
        }
        // 默认按无 root：未缓存 root 前不尝试 pm install（避免启动期弹 su 授权框）
        if (!RootBootstrap.hasRootCached(ctx)) {
            Log.i(TAG, "[kernel] root 未缓存（默认无 root），跳过内置内核静默安装")
            return@Thread
        }
        val apk = File(ctx.cacheDir, "browser.apk")
        if (!apk.exists()) {
            runCatching {
                ctx.assets.open("chromium/browser.apk").use { input ->
                    apk.outputStream().use { input.copyTo(it) }
                }
            }.onFailure {
                Log.i(TAG, "[kernel] assets 里没有内置浏览器（正常：内核由 update-kernel.sh 单独安装）")
                return@Thread
            }
        }
        RootBootstrap.runAsRoot(ctx, "pm install -r --user 0 ${apk.absolutePath}", 180_000L)
        apk.delete()
        installedPackage(ctx)?.let { prepareSync(ctx) }
    }.start()
}
