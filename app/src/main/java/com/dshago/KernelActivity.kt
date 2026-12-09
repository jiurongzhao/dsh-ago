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
 *   - 「安装内核更新」才下载（约 300MB）→ 校验 sha256 → root `pm install -r --user 0`
 *     → 校验已装版本 → 预置「跳过首次运行」prefs；安装后重新打开 App 生效；
 *   - 失败一律展示真实 error（不把「安装失败」说成成功）。
 *
 * 自动化入口（本机无法注入触摸）：intent extras
 *   am start -n com.dshago/.KernelActivity --es action kernel_check
 *   am start -n com.dshago/.KernelActivity --es action kernel_apply \
 *       --es manifest_url http://127.0.0.1:18080/manifest.json [--ez force true]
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
        Log.i(
            KernelUpdater.TAG,
            "[kernel] intent action=${action.ifBlank { "(none)" }} manifest_url=${urlExtra.ifBlank { "(none)" }} force=$force",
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
            "内核 = 独立浏览器 APK（Cromite）。只在你点一下时检查/安装，不会自动更新；安装需要 root。",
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
        val apply = button("安装内核更新") { doApply(false) }.apply { isEnabled = false }
        checkButton = check
        applyButton = apply
        row.addView(check, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(apply, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        content.addView(row)

        val forceBtn = button("重装已装版本（强制）") { doApply(true) }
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
            "提示：安装包约 300MB，下载 + 安装期需要约 2× 空间；安装后重新打开 App 生效，" +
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
            if (!RootBootstrap.su("id")) {
                runOnUiThread {
                    if (destroyed) return@runOnUiThread
                    setBusy(false, "需要 root", indeterminate = false)
                    resultView?.setTextColor(0xFFFF6B6B.toInt())
                    resultView?.text = "需要 root 才能静默安装内核。请先在 root 管理器里授权本 App（或改用 scripts/update-kernel.sh --apply）。"
                    Log.i(KernelUpdater.TAG, "[kernel] apply ok=false error=no-root")
                }
                return@Thread
            }
            val r = KernelUpdater.apply(
                this,
                onProgress = { stage, percent -> onProgress(stage, percent) },
                manifest = remote,
                force = forceReinstall,
            )
            val cost = SystemClock.elapsedRealtime() - t0
            Log.i(
                KernelUpdater.TAG,
                "[kernel] apply ok=${r.ok} version=${r.version} installed=${r.installed} " +
                    "relaunchNeeded=${r.relaunchNeeded} error=${r.error} cost=${cost}ms",
            )
            runOnUiThread {
                if (destroyed) return@runOnUiThread
                setBusy(false, null, indeterminate = false)
                applyButton?.isEnabled = false
                refreshInstalledVersion()
                if (r.ok) {
                    stageView?.text = "内核已就绪：${r.version}（${cost}ms）"
                    resultView?.setTextColor(0xFF9ADF9A.toInt())
                    resultView?.text = "安装成功：${r.version}\n重新打开 App 生效（App 通过 ActivityView 嵌入新内核）。"
                } else {
                    stageView?.text = "安装失败（${cost}ms）"
                    resultView?.setTextColor(0xFFFF6B6B.toInt())
                    resultView?.text = "失败：${r.error ?: "未知错误"}"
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

    override fun onDestroy() {
        destroyed = true
        super.onDestroy()
    }

    private companion object {
        const val EXTRA_ACTION = "action"
        const val EXTRA_MANIFEST_URL = "manifest_url"
        const val EXTRA_FORCE = "force"
        const val ACTION_CHECK = "kernel_check"
        const val ACTION_APPLY = "kernel_apply"
    }
}
