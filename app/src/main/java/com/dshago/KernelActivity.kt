package com.dshago

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.text.InputType
import android.util.Log
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import java.io.File

/**
 * 内核（Chromium / Cromite）更新入口 —— [KernelUpdater] 的唯一 UI。
 *
 * 为什么单独一个页面：内核是一个**独立的浏览器 APK**（包名以清单为准，本机实测
 * org.cromite.cromite），不随 App 内 runtime 更新；以前只能 `scripts/update-kernel.sh --apply`
 * （命令行 + root）。它和「运行环境更新」（node/server/vendor）是两条独立管线，放在一起会混乱。
 *
 * 行为约定（用户定调）：
 *   - **只有用户点一下才检查/安装**；没有任何后台/定时自动更新；
 *   - 「检查内核更新」只读清单 + 读 PackageManager，不下载；
 *   - 「安装内核更新」才下载（约 300MB）→ 校验 sha256 → 两条安装路径：
 *       · root 已缓存 GRANTED → 静默 `pm install -r --user 0`；
 *       · 否则（默认）→ [KernelFileProvider] `content://` + 系统安装器（`ACTION_VIEW` +
 *         `FLAG_GRANT_READ_URI_PERMISSION`）；未知来源未授权时先跳 `ACTION_MANAGE_UNKNOWN_APP_SOURCES`；
 *         用户从设置/安装器回来时 onResume 自动继续 / 校验版本；
 *   - 校验已装版本 → 记录内核包名 + 预置「跳过首次运行」prefs；安装后重新打开 App 生效；
 *   - 失败一律展示真实 error（不把「安装失败」说成成功）。
 *   - **用户可见文案口径（2026-12-10 产品定调）：默认完全按无 root，界面不主动提 root、不引导。**
 *     按钮文案只说「系统安装器」/「静默安装」；root/forceNoRoot/useRoot 的差异只写 logcat（tag=dshago）。
 *     `--ez use_root true` 是 agent 自动化入口（会尝试一次 su 授权），UI 永不传它。
 *
 * 自动化入口（本机无法注入触摸）：intent extras
 *   am start -n com.dshago/.KernelActivity --es action kernel_check
 *   am start -n com.dshago/.KernelActivity --es action kernel_apply \
 *       --es manifest_url http://127.0.0.1:18080/manifest.json [--ez force true] \
 *       [--ez use_root true] [--ez force_no_root true]
 * 结果写 logcat（tag=dshago）：`[kernel] check ...` / `[kernel] apply ...` / `[kernel] progress ...`。
 */
class KernelActivity : Activity() {

    private var urlInput: EditText? = null
    private var versionView: TextView? = null
    private var stageView: TextView? = null
    private var resultView: TextView? = null
    private var progressView: ProgressBar? = null
    private var checkButton: Button? = null
    private var applyButton: Button? = null
    private var forceButton: Button? = null

    private var checkedManifest: KernelUpdater.Manifest? = null
    private var checkedUrl: String? = null
    private var busy = false
    private var destroyed = false
    private var autoApply = false
    private var force = false
    /** 显式 root 请求（`--ez use_root true`）：仍先尝试一次 su 授权；失败则回落系统安装器。 */
    private var useRootRequest = false
    /** 无 root 路径的挂起状态：等用户在系统设置/安装器里操作完后 onResume 继续。 */
    private var pendingManifest: KernelUpdater.Manifest? = null
    private var pendingApkPath: String? = null
    private var pendingUnknownSources = false
    private var launchedInstallerOrSettings = false
    private var lastModeLabel: String? = null
    /** 最近一次 check 的结论：决定「安装内核更新」是否可点。 */
    private var updateAvailable = false
    private var lastLoggedStage: String? = null
    private var lastLoggedPercent = -1

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildUi())
        urlInput?.setText(KernelUpdater.manifestUrl(this))
        refreshInstalledVersion()
        handleIntentExtras()
        refreshInstallMode()
    }

    /**
     * 复用已打开的页面时（`am start` 再次带 extras、或用户从快捷方式重进），
     * 必须重新处理 intent；否则第二次 `--es action kernel_apply` 会被静默吞掉
     * （实测：WaitTime=1，页面 resume 但没有任何日志/动作）。
     */
    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        if (intent != null) setIntent(intent)
        handleIntentExtras()
    }

    // ---------------------------------------------------------------- intent 自动化入口

    private fun handleIntentExtras() {
        val i = intent
        val action = i?.getStringExtra(EXTRA_ACTION)?.trim().orEmpty()
        val urlExtra = i?.getStringExtra(EXTRA_MANIFEST_URL)?.trim().orEmpty()
        force = i?.getBooleanExtra(EXTRA_FORCE, false) == true
        useRootRequest = i?.getBooleanExtra(EXTRA_USE_ROOT, false) == true
        if (i?.hasExtra(EXTRA_FORCE_NO_ROOT) == true) {
            val forced = i.getBooleanExtra(EXTRA_FORCE_NO_ROOT, false)
            KernelUpdater.setForceNoRoot(this, forced)
            Log.i(KernelUpdater.TAG, "[kernel] force_no_root=$forced（已写入 kernel.forceNoRoot prefs）")
        }
        Log.i(
            KernelUpdater.TAG,
            "[kernel] intent action=${action.ifBlank { "(none)" }} manifest_url=${urlExtra.ifBlank { "(none)" }} " +
                "force=$force use_root=$useRootRequest force_no_root=${KernelUpdater.forceNoRoot(this)}",
        )
        if (urlExtra.isNotBlank()) {
            KernelUpdater.setManifestUrl(this, urlExtra)
            urlInput?.setText(urlExtra)
            Log.i(KernelUpdater.TAG, "[kernel] manifest_url overridden=$urlExtra")
        }
        when (action) {
            ACTION_CHECK -> doCheck()
            ACTION_APPLY -> {
                autoApply = true
                doCheck()
            }
            else -> Unit
        }
    }

    // ---------------------------------------------------------------- UI

    private fun buildUi(): View {
        val root = ScrollView(this).apply { setBackgroundColor(0xFF101010.toInt()) }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(24), dp(20), dp(24))
        }
        root.addView(content)

        content.addView(text("DSH AGO · 内核更新", 22f, 0xFFEEEEEE.toInt(), Gravity.START))
        content.addView(text(
            "内核 = 独立浏览器 APK（Cromite）。只在你点一下时检查/安装，不会自动更新；" +
                "安装方式：系统安装器（若已授权则静默安装）。",
            13f, 0xFF999999.toInt(), Gravity.START, top = 6,
        ))

        val version = text("已装内核：读取中…", 15f, 0xFFBBBBBB.toInt(), Gravity.START, top = 18)
        versionView = version
        content.addView(version)

        content.addView(text("内核清单 URL", 13f, 0xFF888888.toInt(), Gravity.START, top = 18))
        val input = EditText(this).apply {
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            textSize = 13f
            setTextColor(0xFFEEEEEE.toInt())
            setHintTextColor(0xFF666666.toInt())
            hint = KernelUpdater.DEFAULT_MANIFEST_URL
        }
        urlInput = input
        content.addView(input)

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(0, dp(12), 0, 0)
        }
        val check = button("检查内核更新") { doCheck() }
        val apply = button("安装内核更新（${modeLabel()}）") { doApply(false) }.apply { isEnabled = false }
        checkButton = check
        applyButton = apply
        row.addView(check, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(apply, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        content.addView(row)

        val forceBtn = button("重装已装版本（强制 · ${modeLabel()}）") { doApply(true) }
        forceButton = forceBtn
        content.addView(forceBtn, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(8) })

        val bar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
            isIndeterminate = false
        }
        progressView = bar
        content.addView(bar, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(16) })

        val stage = text("", 14f, 0xFFCCCCCC.toInt(), Gravity.START, top = 8)
        stageView = stage
        content.addView(stage)

        val result = text("", 13f, 0xFFAAAAAA.toInt(), Gravity.START, top = 12)
        resultView = result
        content.addView(result)

        content.addView(text(
            "提示：安装包约 300MB，下载 + 安装期需要约 2× 空间；安装时会打开系统安装器" +
                "（若系统要求，需先允许本应用「安装应用」，回来自动继续）；安装后重新打开 App 生效，" +
                "App 会通过 ActivityView 嵌入新内核。",
            12f, 0xFF777777.toInt(), Gravity.START, top = 18,
        ))

        return root
    }

    private fun text(value: String, sizeSp: Float, color: Int, gravity: Int, top: Int = 0): TextView =
        TextView(this).apply {
            text = value
            textSize = sizeSp
            setTextColor(color)
            this.gravity = gravity
            setPadding(0, dp(top), 0, 0)
        }

    private fun button(label: String, onClick: () -> Unit): Button = Button(this).apply {
        text = label
        setOnClickListener { onClick() }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density + 0.5f).toInt()

    // ---------------------------------------------------------------- 安装路径文案

    /**
     * 用户可见的安装路径标签：默认「系统安装器」，已授权静默安装时「静默安装」。
     * 口径：界面不主动提 root（相关细节只在 logcat 里区分）。
     */
    private fun modeLabel(): String = if (silentPathAvailable()) "静默安装" else "系统安装器"

    private fun silentPathAvailable(): Boolean =
        !KernelUpdater.forceNoRoot(this) && (RootBootstrap.hasRootCached(this) || useRootRequest)

    /** 刷新两个安装按钮文案（默认「系统安装器」；root 已授权时「静默安装」——不提 root）。 */
    private fun refreshInstallMode() {
        val label = modeLabel()
        applyButton?.text = "安装内核更新（$label）"
        forceButton?.text = "重装已装版本（强制 · $label）"
        if (label != lastModeLabel) {
            lastModeLabel = label
            Log.i(
                KernelUpdater.TAG,
                "[kernel] 安装按钮文案=$label（forceNoRoot=${KernelUpdater.forceNoRoot(this)} " +
                    "rootCached=${RootBootstrap.hasRootCached(this)} useRootExtra=$useRootRequest）",
            )
        }
    }

    // ---------------------------------------------------------------- 已装版本

    private fun refreshInstalledVersion() {
        Thread {
            val pkg = runCatching { KernelUpdater.installedPackage(this) }.getOrNull()
            val ver = runCatching { KernelUpdater.installedVersion(this, pkg) }.getOrNull()
            runOnUiThread {
                if (destroyed) return@runOnUiThread
                val remote = checkedManifest?.version
                val remoteText = if (remote.isNullOrBlank()) "" else "  远端：$remote"
                versionView?.text = when {
                    pkg.isNullOrBlank() -> "已装内核：未安装$remoteText"
                    else -> "已装内核：${pkg} ${ver ?: "（版本未知）"}$remoteText"
                }
                forceButton?.isEnabled = !busy && !pkg.isNullOrBlank()
            }
        }.start()
    }

    // ---------------------------------------------------------------- 检查

    private fun currentUrl(): String = urlInput?.text?.toString()?.trim().orEmpty()

    private fun persistUrl(url: String) {
        if (url.isNotBlank()) KernelUpdater.setManifestUrl(this, url)
    }

    private fun doCheck() {
        if (busy) return
        val url = currentUrl()
        persistUrl(url)
        setBusy(true, "正在检查内核清单（5s 超时）…", indeterminate = true)
        resultView?.text = ""

        Thread {
            val t0 = SystemClock.elapsedRealtime()
            val r = runCatching { KernelUpdater.check(this, url) }.getOrElse {
                KernelUpdater.CheckResult(false, "", "", false, null, it.message ?: it.javaClass.simpleName)
            }
            val cost = SystemClock.elapsedRealtime() - t0
            runOnUiThread {
                if (destroyed) return@runOnUiThread
                setBusy(false, null, indeterminate = false)
                onChecked(r, url, cost)
                if (autoApply) {
                    autoApply = false
                    Log.i(KernelUpdater.TAG, "[kernel] auto-apply triggered after check")
                    doApply(force)
                }
            }
        }.start()
    }

    private fun onChecked(r: KernelUpdater.CheckResult, url: String, costMs: Long) {
        if (!r.ok) {
            checkedManifest = null
            checkedUrl = null
            Log.i(
                KernelUpdater.TAG,
                "[kernel] check installed=${r.installed} remote=- available=false error=${r.error}",
            )
            stageView?.text = "检查失败（${costMs}ms）"
            resultView?.setTextColor(0xFFFF6B6B.toInt())
            resultView?.text = "检查失败：${r.error ?: "未知错误"}\nURL：$url"
            return
        }
        val m = r.manifest
        checkedManifest = m
        checkedUrl = url
        if (m == null) {
            stageView?.text = "检查完成（${costMs}ms）"
            resultView?.text = "清单解析异常（manifest=null）"
            return
        }
        Log.i(
            KernelUpdater.TAG,
            "[kernel] check installed=${r.installed.ifBlank { "(none)" }} remote=${m.version} " +
                "available=${r.updateAvailable} error=${r.error}",
        )
        val sb = StringBuilder()
        sb.append("清单：${m.pkg} ${m.version}（schema=${m.schema}，minSdk=${m.minSdk}）\n")
        sb.append("包大小：${KernelUpdater.humanSize(m.size)}\n")
        sb.append("sha256：${m.sha256}")
        if (m.notes.isNotEmpty()) sb.append("\n说明：" + m.notes.joinToString("；"))
        resultView?.text = sb.toString()
        updateAvailable = r.updateAvailable
        applyButton?.isEnabled = !busy && updateAvailable
        if (r.updateAvailable) {
            stageView?.text = "发现内核新版本：${r.installed.ifBlank { "（未安装）" }} → ${m.version}（${costMs}ms）"
            resultView?.setTextColor(0xFF9ADF9A.toInt())
        } else {
            stageView?.text = "内核已是最新（${costMs}ms）"
            resultView?.setTextColor(0xFFAAAAAA.toInt())
        }
        refreshInstalledVersion()
        refreshInstallMode()
    }

    // ---------------------------------------------------------------- 安装

    private fun doApply(forceReinstall: Boolean) {
        if (busy) return
        val url = currentUrl()
        persistUrl(url)
        // 只有 URL 没变时才复用 check 的清单，避免用旧清单装错版本
        val remote = if (checkedUrl != null && checkedUrl == url) checkedManifest else null

        setBusy(true, "准备安装内核…", indeterminate = true)
        progressView?.progress = 0
        resultView?.text = ""
        val t0 = SystemClock.elapsedRealtime()

        Thread {
            // 不再因无 root 拒绝：root 缓存命中 / 显式 use_root 授权成功 → 静默安装；否则交系统安装器
            val r = runCatching {
                KernelUpdater.apply(
                    this,
                    onProgress = { stage, percent -> onProgress(stage, percent) },
                    manifest = remote,
                    force = forceReinstall,
                    useRoot = useRootRequest,
                )
            }.getOrElse {
                KernelUpdater.ApplyResult(
                    false, remote?.version ?: "", "", it.message ?: it.javaClass.simpleName, false,
                )
            }
            val cost = SystemClock.elapsedRealtime() - t0
            Log.i(
                KernelUpdater.TAG,
                "[kernel] apply ok=${r.ok} version=${r.version} installed=${r.installed} " +
                    "needsUserInstall=${r.needsUserInstall} unknownSources=${r.requiresUnknownSourcesPermission} " +
                    "relaunchNeeded=${r.relaunchNeeded} error=${r.error} cost=${cost}ms",
            )
            runOnUiThread {
                if (destroyed) return@runOnUiThread
                setBusy(false, null, indeterminate = false)
                applyButton?.isEnabled = false
                refreshInstalledVersion()
                when {
                    r.needsUserInstall -> onNeedsUserInstall(r, remote)
                    r.ok -> {
                        stageView?.text = "内核已就绪：${r.version}（${cost}ms）"
                        resultView?.setTextColor(0xFF9ADF9A.toInt())
                        resultView?.text = "安装成功：${r.version}\n重新打开 App 生效（App 通过 ActivityView 嵌入新内核）。"
                    }
                    else -> {
                        stageView?.text = "安装失败（${cost}ms）"
                        resultView?.setTextColor(0xFFFF6B6B.toInt())
                        resultView?.text = "失败：${r.error ?: "未知错误"}"
                    }
                }
            }
        }.start()
    }

    // ---------------------------------------------------------------- 无 root：系统安装器 / 未知来源

    /** 无 root 路径：保存挂起状态，然后启动「未知来源」设置页或系统安装器（由用户确认安装）。 */
    private fun onNeedsUserInstall(r: KernelUpdater.ApplyResult, fallback: KernelUpdater.Manifest?) {
        pendingManifest = r.manifest ?: fallback ?: checkedManifest
        pendingApkPath = r.apkPath
        pendingUnknownSources = r.requiresUnknownSourcesPermission
        if (pendingManifest == null || r.installerIntent == null) {
            clearPending()
            stageView?.text = "安装上下文缺失"
            resultView?.setTextColor(0xFFFF6B6B.toInt())
            resultView?.text = "失败：安装上下文缺失（manifest/intent 为空）"
            return
        }
        if (pendingUnknownSources) launchUnknownSourcesSettings() else launchSystemInstaller()
    }

    private fun clearPending() {
        pendingManifest = null
        pendingApkPath = null
        pendingUnknownSources = false
        launchedInstallerOrSettings = false
    }

    /** 未知来源：API 26+ 且 `canRequestPackageInstalls()==false` 时先跳设置页，用户回来自动继续。 */
    private fun launchUnknownSourcesSettings() {
        val intent = runCatching { KernelUpdater.unknownSourcesIntent(this) }.getOrElse {
            clearPending()
            stageView?.text = "构建设置页 intent 失败"
            resultView?.setTextColor(0xFFFF6B6B.toInt())
            resultView?.text = "无法构造「安装未知应用」设置页 intent：${it.message}"
            return
        }
        launchedInstallerOrSettings = true
        stageView?.text = "等待「允许安装未知应用」授权…"
        resultView?.setTextColor(0xFFFFCC66.toInt())
        resultView?.text = "本 App 需要「允许安装未知应用」才能调起系统安装器。\n" +
            "已打开系统设置，请打开该开关；回到本页会自动继续安装。"
        try {
            startActivity(intent)
            Log.i(KernelUpdater.TAG, "[kernel] 已跳转未知来源设置 action=${intent.action} data=${intent.data}")
        } catch (t: Throwable) {
            clearPending()
            stageView?.text = "跳转设置失败"
            resultView?.setTextColor(0xFFFF6B6B.toInt())
            resultView?.text = "跳转「安装未知应用」设置失败：${t.message}"
            Log.w(KernelUpdater.TAG, "[kernel] 跳转未知来源设置失败：${t.message}")
        }
    }

    /** 用 FileProvider content:// URI 打开系统安装器（无 root 安装路径的最后一跳）。 */
    private fun launchSystemInstaller() {
        val path = pendingApkPath
        val apk = if (path.isNullOrBlank()) null else File(path)
        if (apk == null || !apk.isFile) {
            clearPending()
            stageView?.text = "内核包已不在本地"
            resultView?.setTextColor(0xFFFF6B6B.toInt())
            resultView?.text = "下载的内核包已不存在（缓存被清理？），请重新点「安装内核更新」。"
            return
        }
        val intent = runCatching { KernelUpdater.installerIntent(this, apk) }.getOrElse {
            clearPending()
            stageView?.text = "构建安装 intent 失败"
            resultView?.setTextColor(0xFFFF6B6B.toInt())
            resultView?.text = "无法构造系统安装器 intent：${it.message}"
            return
        }
        launchedInstallerOrSettings = true
        stageView?.text = "已打开系统安装器，请在系统界面确认安装…"
        resultView?.setTextColor(0xFFFFCC66.toInt())
        resultView?.text = "请在系统安装器里点「安装」。\n" +
            "包：${apk.name}（${KernelUpdater.humanSize(apk.length())}）\n装完回到本页会自动校验版本。"
        try {
            startActivity(intent)
            Log.i(
                KernelUpdater.TAG,
                "[kernel] 已打开系统安装器 apk=${apk.absolutePath} action=${intent.action} data=${intent.data}",
            )
        } catch (t: Throwable) {
            clearPending()
            stageView?.text = "打开系统安装器失败"
            resultView?.setTextColor(0xFFFF6B6B.toInt())
            resultView?.text = "打开系统安装器失败：${t.message}"
            Log.w(KernelUpdater.TAG, "[kernel] 打开系统安装器失败：${t.message}")
        }
    }

    /**
     * 无 root 路径的续跑（onResume）：
     *   1) 从「未知来源」设置页回来 → 已授权就自动打开系统安装器；仍未授权则保持挂起并提示；
     *   2) 从系统安装器回来 → PackageManager 校验已装版本，匹配才写 prefs。
     */
    private fun resumePendingUserInstall() {
        val m = pendingManifest ?: return
        if (!launchedInstallerOrSettings || busy || destroyed) return
        if (pendingUnknownSources) {
            if (!KernelUpdater.canInstallPackages(this)) {
                stageView?.text = "仍在等待「允许安装未知应用」授权"
                resultView?.setTextColor(0xFFFFCC66.toInt())
                resultView?.text = "本 App 仍未被允许安装未知应用。\n" +
                    "请在系统设置里打开该开关（可再点「安装内核更新」重试）。"
                Log.i(KernelUpdater.TAG, "[kernel] 未知来源仍未授权，保持挂起待用户操作")
                return
            }
            Log.i(KernelUpdater.TAG, "[kernel] 未知来源已授权 → 自动继续打开系统安装器")
            pendingUnknownSources = false
            launchSystemInstaller()
            return
        }
        // 从系统安装器返回：改由 PackageManager 校验
        launchedInstallerOrSettings = false
        verifyAfterUserInstall(m)
    }

    /** 系统安装器装完回来：校验已装版本；不一致就报错（不静默成功）。 */
    private fun verifyAfterUserInstall(m: KernelUpdater.Manifest) {
        val apkPath = pendingApkPath
        setBusy(true, "正在校验已装内核版本…", indeterminate = true)
        Thread {
            val r = runCatching { KernelUpdater.verifyUserInstall(this, m, apkPath) }.getOrElse {
                KernelUpdater.ApplyResult(false, m.version, "", "校验异常：${it.message}", false, manifest = m)
            }
            Log.i(
                KernelUpdater.TAG,
                "[kernel] user-install verify ok=${r.ok} installed=${r.installed.ifBlank { "(none)" }} error=${r.error}",
            )
            runOnUiThread {
                if (destroyed) return@runOnUiThread
                clearPending()
                setBusy(false, null, indeterminate = false)
                refreshInstalledVersion()
                when {
                    r.ok -> {
                        stageView?.text = "系统安装器安装成功：${r.version}"
                        resultView?.setTextColor(0xFF9ADF9A.toInt())
                        resultView?.text = "安装成功：${r.version}\n重新打开 App 生效（App 通过 ActivityView 嵌入新内核）。"
                    }
                    r.installed.isNotBlank() -> {
                        // 真·版本不一致：红色 + 失败原文
                        stageView?.text = "安装后版本不一致"
                        resultView?.setTextColor(0xFFFF6B6B.toInt())
                        resultView?.text = "失败：${r.error ?: "未知错误"}"
                    }
                    else -> {
                        stageView?.text = "尚未完成安装"
                        resultView?.setTextColor(0xFFFFCC66.toInt())
                        resultView?.text = "${r.error ?: "未检测到安装完成"}\n" +
                            "（若已在安装器里取消，可再点「安装内核更新」重试）"
                    }
                }
            }
        }.start()
    }

    private fun onProgress(stage: String, percent: Int) {
        val shouldLog = stage != lastLoggedStage || percent / 5 != lastLoggedPercent / 5
        if (shouldLog) {
            lastLoggedStage = stage
            lastLoggedPercent = percent
            Log.i(KernelUpdater.TAG, "[kernel] progress ${percent}% $stage")
        }
        runOnUiThread {
            if (destroyed) return@runOnUiThread
            progressView?.progress = percent.coerceIn(0, 100)
            stageView?.text = stage
        }
    }

    private fun setBusy(value: Boolean, stage: String?, indeterminate: Boolean) {
        busy = value
        checkButton?.isEnabled = !value
        applyButton?.isEnabled = !value && updateAvailable
        forceButton?.isEnabled = !value && !KernelUpdater.installedPackage(this).isNullOrBlank()
        urlInput?.isEnabled = !value
        if (stage != null) stageView?.text = stage
        progressView?.isIndeterminate = indeterminate
        if (indeterminate) progressView?.progress = 0
    }

    override fun onResume() {
        super.onResume()
        refreshInstallMode()
        resumePendingUserInstall()
    }

    override fun onDestroy() {
        destroyed = true
        super.onDestroy()
    }

    private companion object {
        const val EXTRA_ACTION = "action"
        const val EXTRA_MANIFEST_URL = "manifest_url"
        const val EXTRA_FORCE = "force"
        const val EXTRA_USE_ROOT = "use_root"
        const val EXTRA_FORCE_NO_ROOT = "force_no_root"
        const val ACTION_CHECK = "kernel_check"
        const val ACTION_APPLY = "kernel_apply"
    }
}
