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
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast

/**
 * 运行环境更新入口 —— [RuntimeUpdater] 的唯一 UI（此前该类零调用方）。
 *
 * 能力：
 *   - 显示本地当前 runtime 版本（[RuntimeUpdater.localVersion]，未初始化时明确显示「未初始化」）；
 *   - 清单 URL 可编辑并持久化到 SharedPreferences（"dshago" / "runtime.manifest.url"，
 *     读写统一走 [RuntimeUpdater.manifestUrl] / [RuntimeUpdater.setManifestUrl]）；
 *   - 「检查更新」→ 后台线程 [RuntimeUpdater.check]，主线程展示当前/远端版本、大小、notes；
 *   - 「开始更新」→ 后台线程 [RuntimeUpdater.apply]（传入本次 check 的清单，避免重复拉取），
 *     进度回调 `(stage, percent)` 实时刷进度条 + 阶段文案；结束后展示真实结果：
 *     成功 / 失败（含 error 原文）/ 已回滚（rolledBack）/ 需在容器终端重启（restartNeeded）。
 *
 * 约束（与 InitActivity 保持一致）：
 *   - 无 androidx：纯 android.app.Activity + 程序化布局，不引第三方库；
 *   - targetSdk 28：网络 / 解压 / pm 等阻塞操作**一律后台线程**，UI 只用 runOnUiThread；
 *   - 更新很重（约 330MB 下载 + 1GB 解压），页面明确提示耗时，并在运行中禁用输入与按钮。
 *
 * 入口：AndroidManifest 注册 `.UpdateActivity`（exported=true，便于 `am start -n com.dshago/.UpdateActivity`
 * 测试）；另有静态快捷方式 res/xml/shortcuts.xml（长按图标 →「检查运行环境更新」）。
 */
class UpdateActivity : Activity() {

    private var urlInput: EditText? = null
    private var versionView: TextView? = null
    private var stageView: TextView? = null
    private var resultView: TextView? = null
    private var progressView: ProgressBar? = null
    private var checkButton: Button? = null
    private var apkCheckButton: Button? = null
    private var apkInstallButton: Button? = null
    @Volatile private var apkInfo: AppUpdater.Info? = null
    private var applyButton: Button? = null

    /** 最近一次 check() 拿到的远端清单；仅在「检查时的 URL == 当前输入的 URL」时才传给 apply()。 */
    private var checkedManifest: RuntimeUpdater.RemoteManifest? = null

    /** 本次 check 使用的清单 URL（用于判断能否复用 [checkedManifest]）。 */
    private var checkedUrl: String? = null

    /** 是否有后台任务在跑：跑的时候禁用输入/按钮，避免并发触发 apply（它本身也有锁，会立即失败）。 */
    private var busy = false

    /** 页面是否已销毁：后台线程回来时不再碰 View。 */
    private var destroyed = false

    /** intent `--es action apply`：check 完成后自动触发 apply（真机无触摸注入时的自动化入口）。 */
    private var autoApply = false

    /** 进度日志节流：上次打印的阶段与 5% 桶（阶段变化或跨 5% 才再打一条）。 */
    private var lastLoggedStage: String? = null
    private var lastLoggedPercent: Int = -1

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildUi())

        urlInput?.setText(RuntimeUpdater.manifestUrlOverride(this).orEmpty())
        refreshLocalVersion()
        handleIntentExtras()
    }

    /** 复用已打开的页面时重新处理 intent（与 KernelActivity 同理，自动化二次触发必须生效）。 */
    override fun onNewIntent(intent: android.content.Intent?) {
        super.onNewIntent(intent)
        if (intent != null) setIntent(intent)
        handleIntentExtras()
    }

    // ---------------------------------------------------------------- intent 自动化入口
    /**
     * 本机**无法注入触摸**（实测 input tap/swipe/keyevent 全无效），因此更新必须能被 intent 触发：
     *
     *   am start -n com.dshago/.UpdateActivity --es action check
     *   am start -n com.dshago/.UpdateActivity --es action apply
     *   am start -n com.dshago/.UpdateActivity --es action check \
     *       --es manifest_url http://<host>:<port>/runtime/manifest.json
     *
     * `manifest_url` 等价于 UI 里改 EditText：覆盖并持久化到 SharedPreferences（"dshago"）。
     * 结果一律用固定前缀写 logcat（tag=dshago）：`[update] check ...` / `[update] apply ...` /
     * `[update] progress <pct>% <stage>`；完成后**不 finish**，留在界面显示结果，靠 logcat 判定。
     */
    private fun handleIntentExtras() {
        val i = intent
        val action = i?.getStringExtra(EXTRA_ACTION)?.trim().orEmpty()
        val urlExtra = i?.getStringExtra(EXTRA_MANIFEST_URL)?.trim().orEmpty()
        Log.i(
            RuntimeUpdater.TAG,
            "[update] intent action=${action.ifBlank { "(none)" }} manifest_url=${urlExtra.ifBlank { "(none)" }}",
        )
        if (urlExtra.isNotBlank()) {
            persistUrl(urlExtra)
            urlInput?.setText(urlExtra)
            Log.i(RuntimeUpdater.TAG, "[update] manifest_url overridden=$urlExtra")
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
        val root = ScrollView(this).setBackgroundColorCompat(0xFF101010.toInt())

        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(24), dp(20), dp(24))
        }
        root.addView(content, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
        ))

        content.addView(text("DSH AGO · 运行环境更新", 22f, 0xFFEEEEEE.toInt(), Gravity.START))
        content.addView(text(
            "免重装 APK：从远端清单拉取新的 node + server + vendor 落盘并切换。",
            13f, 0xFF999999.toInt(), Gravity.START, top = 6,
        ))

        // 当前 / 远端版本
        val version = text("当前版本：读取中…", 15f, 0xFFBBBBBB.toInt(), Gravity.START, top = 18)
        versionView = version
        content.addView(version)

        // 清单 URL
        content.addView(text("清单 URL", 13f, 0xFF888888.toInt(), Gravity.START, top = 18))
        val input = EditText(this).apply {
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            textSize = 13f
            setTextColor(0xFFEEEEEE.toInt())
            setHintTextColor(0xFF666666.toInt())
            hint = RuntimeUpdater.DEFAULT_MANIFEST_URL
        }
        urlInput = input
        content.addView(input, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ))

        // 按钮行
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(0, dp(12), 0, 0)
        }
        val check = button("检查更新") { doCheck() }
        val apply = button("开始更新") { doApply() }.apply { isEnabled = false }
        checkButton = check
        applyButton = apply
        row.addView(check, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(apply, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        content.addView(row, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ))

        // APK 自更新（借鉴 dsh-Go #86）：检查 GitHub Release → 下载 → 系统安装器。
        val apkRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(0, dp(10), 0, 0)
        }
        val apkCheck = button("检查 APK 更新") { doApkCheck() }
        val apkInstall = button("下载并安装 APK") { doApkInstall() }.apply { isEnabled = false }
        apkCheckButton = apkCheck
        apkInstallButton = apkInstall
        apkRow.addView(apkCheck, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        apkRow.addView(apkInstall, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        content.addView(apkRow, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ))

        // 进度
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

        // 结果（真实 error / rolledBack 原文）
        val result = text("", 13f, 0xFFAAAAAA.toInt(), Gravity.START, top = 12)
        resultView = result
        content.addView(result)

        // 内核是独立组件（单独的浏览器 APK），入口单独一页；同样只在用户点击时才动作。
        content.addView(button("内核（浏览器）更新…") {
            startActivity(Intent(this, KernelActivity::class.java))
        }, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(18) })

        content.addView(text(
            "提示：更新会下载约 330MB 并解压约 1GB，耗时较长；无 root 时切换后需在容器终端重启服务。",
            12f, 0xFF777777.toInt(), Gravity.START, top = 18,
        ))

        return root
    }

    private fun text(
        value: String,
        sizeSp: Float,
        color: Int,
        gravity: Int,
        top: Int = 0,
    ): TextView = TextView(this).apply {
        text = value
        textSize = sizeSp
        setTextColor(color)
        this.gravity = gravity
        setPadding(0, dp(top), 0, 0)
    }

    private fun doApkCheck() {
        setApkBusy("正在查询 GitHub Release…")
        Thread {
            val r = AppUpdater.check()
            runOnUiThread {
                if (r.isFailure) {
                    setApkBusy(null)
                    apkInstallButton?.isEnabled = false
                    stageView?.text = "APK 检查失败：${r.exceptionOrNull()?.message}"
                    Log.w(RuntimeUpdater.TAG, "[apk] check failed: ${r.exceptionOrNull()?.message}")
                    return@runOnUiThread
                }
                val info = r.getOrThrow()
                apkInfo = info
                val installed = AppUpdater.installedVersion(this)
                val newer = AppUpdater.isNewer(installed, info.version)
                setApkBusy(null)
                apkInstallButton?.isEnabled = newer && info.size >= AppUpdater.MIN_APK_BYTES
                stageView?.text = "APK：已装 $installed，最新 ${info.version}，大小 ${info.size / 1024 / 1024}MB"
                resultView?.text = if (!newer) "APK 已是最新（或本地版本更新）" else if (info.size < AppUpdater.MIN_APK_BYTES) "Release 资产疑似残片（${info.size}B），拒绝安装；请等发布修复" else "可安装新 APK"
                Log.i(RuntimeUpdater.TAG, "[apk] check installed=$installed latest=${info.version} size=${info.size} newer=$newer")
            }
        }.start()
    }

    private fun doApkInstall() {
        val info = apkInfo ?: return
        setApkBusy("开始下载 APK…")
        Thread {
            try {
                val apk = AppUpdater.download(this, info) { pct ->
                    runOnUiThread { progressView?.progress = pct; stageView?.text = "下载 APK… $pct%" }
                }
                runOnUiThread {
                    setApkBusy(null)
                    stageView?.text = "已下载：${apk.name}（${apk.length()}B），打开系统安装器…"
                    runCatching { startActivity(AppUpdater.install(this, apk)) }
                        .onFailure { stageView?.text = "打开安装器失败：${it.message}" }
                }
            } catch (t: Throwable) {
                runOnUiThread {
                    setApkBusy(null)
                    stageView?.text = "APK 下载/安装失败：${t.message}"
                    Log.w(RuntimeUpdater.TAG, "[apk] install failed: ${t.message}")
                }
            }
        }.start()
    }

    private fun setApkBusy(text: String?) {
        apkCheckButton?.isEnabled = text == null
        apkInstallButton?.isEnabled = text == null && apkInfo != null && AppUpdater.isNewer(
            AppUpdater.installedVersion(this), apkInfo?.version ?: "0")
        if (text != null) {
            progressView?.isIndeterminate = true
            stageView?.text = text
        } else {
            progressView?.isIndeterminate = false
        }
    }

    private fun button(label: String, onClick: () -> Unit): Button = Button(this).apply {
        text = label
        setOnClickListener { onClick() }
    }

    private inline fun <T : View> T.setBackgroundColorCompat(color: Int): T {
        setBackgroundColor(color)
        return this
    }

    private fun dp(v: Int): Int =
        (v * resources.displayMetrics.density + 0.5f).toInt()

    // ---------------------------------------------------------------- 当前版本

    /** 后台线程读本地版本（文件 IO + 可能的 package.json 解析），主线程回填。 */
    private fun refreshLocalVersion() {
        Thread {
            val current = runCatching { RuntimeUpdater.localVersion(this) }.getOrDefault("")
            val dir = runCatching { RuntimeUpdater.activeRuntimeDir(this)?.name }.getOrNull()
            val remote = checkedManifest?.version
            runOnUiThread {
                if (destroyed) return@runOnUiThread
                val cur = current.ifBlank { "（未初始化，先完成首启）" }
                val dirText = if (dir.isNullOrBlank()) "" else "，active=${dir}"
                val remoteText = if (remote.isNullOrBlank()) "" else "  远端：${remote}"
                versionView?.text = "当前版本：$cur$dirText$remoteText"
            }
        }.start()
    }

    // ---------------------------------------------------------------- 检查

    private fun doCheck() {
        if (busy) return
        val url = currentUrl()
        persistUrl(url)
        setBusy(true, "正在检查更新清单（5s 超时）…", indeterminate = true)
        resultView?.text = ""

        Thread {
            val t0 = SystemClock.elapsedRealtime()
            val r = runCatching { RuntimeUpdater.check(this, url) }
                .getOrElse { RuntimeUpdater.CheckResult(false, "", false, null, it.message ?: it.javaClass.simpleName) }
            val cost = SystemClock.elapsedRealtime() - t0
            runOnUiThread {
                if (destroyed) return@runOnUiThread
                setBusy(false, null, indeterminate = false)
                onChecked(r, url, cost)
                if (autoApply) {
                    autoApply = false
                    Log.i(RuntimeUpdater.TAG, "[update] auto-apply triggered after check")
                    doApply()
                }
            }
        }.start()
    }

    private fun onChecked(r: RuntimeUpdater.CheckResult, url: String, costMs: Long) {
        if (!r.ok) {
            checkedManifest = null
            checkedUrl = null
            Log.i(
                RuntimeUpdater.TAG,
                "[update] check current=${r.currentVersion} remote=- available=false error=${r.error}",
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
            Log.i(
                RuntimeUpdater.TAG,
                "[update] check current=${r.currentVersion} remote=- available=${r.updateAvailable} error=manifest-null",
            )
            stageView?.text = "检查完成（${costMs}ms）"
            resultView?.setTextColor(0xFFFFCC66.toInt())
            resultView?.text = "清单解析异常（manifest=null），请稍后重试"
            return
        }

        Log.i(
            RuntimeUpdater.TAG,
            "[update] check current=${r.currentVersion} remote=${m.version} " +
                "available=${r.updateAvailable} error=${r.error}",
        )

        val sb = StringBuilder()
        sb.append("远端版本：${m.version}（schema=${m.schema}，minSdk=${m.minSdk}）\n")
        sb.append("包大小：${humanSize(m.size)}")
        if (m.unpackedBytes > 0L) sb.append("，解压后约 ${humanSize(m.unpackedBytes)}")
        sb.append("\nsha256：${m.sha256}")
        if (m.notes.isNotEmpty()) sb.append("\n更新说明：" + m.notes.joinToString("；"))
        resultView?.text = sb.toString()

        val updateAvailable = r.updateAvailable
        applyButton?.isEnabled = updateAvailable
        if (updateAvailable) {
            stageView?.text = "发现新版本：${r.currentVersion.ifBlank { "（未初始化）" }} → ${m.version}（${costMs}ms）"
            resultView?.setTextColor(0xFF9ADF9A.toInt())
        } else {
            stageView?.text = "已是最新（${costMs}ms）"
            resultView?.setTextColor(0xFFAAAAAA.toInt())
        }
        refreshLocalVersion()
    }

    // ---------------------------------------------------------------- 更新

    private fun doApply() {
        if (busy) return
        // 用户触发的「读写运行环境文件」操作：缺存储权限才申请一次（GRANTED 时静默 pm grant）。
        // 兼容旧版中转路径（新路径写 App 私有目录，不需要存储权限）。
        // 首次点击通常只完成「弹一次系统框」；授权后再点一次即可真正开始下载。
        if (!PermissionGate.require(this, PermissionGate.Need.STORAGE)) {
            resultView?.setTextColor(0xFFFFBB33.toInt())
            resultView?.text = "需要存储权限才能读写运行环境文件：已申请/跳转设置，授权后再点一次「开始更新」。"
            return
        }
        val url = currentUrl()
        persistUrl(url)
        // 只有 URL 没变时才复用 check 的清单；否则让 apply 自己按新 URL 拉一次，避免用旧清单装错版本。
        val remote = if (checkedUrl != null && checkedUrl == url) checkedManifest else null

        setBusy(true, "准备更新…", indeterminate = true)
        progressView?.progress = 0
        resultView?.text = ""
        val t0 = SystemClock.elapsedRealtime()

        Thread {
            val r = runCatching {
                RuntimeUpdater.apply(this, { stage, percent ->
                    runOnUiThread {
                        if (destroyed) return@runOnUiThread
                        onProgress(stage, percent)
                    }
                }, remote)
            }.getOrElse {
                RuntimeUpdater.ApplyResult(false, null, false, false, "异常：${it.message ?: it.javaClass.simpleName}")
            }
            val cost = SystemClock.elapsedRealtime() - t0
            runOnUiThread {
                if (destroyed) return@runOnUiThread
                setBusy(false, null, indeterminate = false)
                onApplied(r, cost)
            }
        }.start()
    }

    private fun onProgress(stage: String, percent: Int) {
        stageView?.text = stage
        val p = percent.coerceIn(0, 100)
        progressView?.isIndeterminate = false
        progressView?.progress = p
        // 日志节流：阶段变化或跨 5% 才打一条（下载进度回调很密，避免刷爆 logcat）
        if (stage != lastLoggedStage || lastLoggedPercent < 0 || p / 5 != lastLoggedPercent / 5) {
            lastLoggedStage = stage
            lastLoggedPercent = p
            Log.i(RuntimeUpdater.TAG, "[update] progress $p% $stage")
        }
    }

    private fun onApplied(r: RuntimeUpdater.ApplyResult, costMs: Long) {
        // 结束后必须重新 check 才能再次 apply（版本状态已变）
        applyButton?.isEnabled = false
        checkedManifest = null
        checkedUrl = null
        lastLoggedStage = null
        lastLoggedPercent = -1

        val secs = (costMs / 1000).toString()
        val sb = StringBuilder()
        sb.append(if (r.ok) "✅ 更新成功" else "❌ 更新失败")
        r.version?.let { sb.append("：目标版本 $it") }
        sb.append("（耗时 ${secs}s）")
        if (r.rolledBack) sb.append("\n↩ 已自动回滚到上一版（新版本健康检查未通过）")
        if (r.restartNeeded) sb.append("\n↻ 需要重启服务：无 root 时请在容器终端执行启动脚本；有 root 时本页已尝试重启")
        r.error?.let { sb.append("\n错误详情：$it") }

        progressView?.isIndeterminate = false
        if (r.ok) {
            progressView?.progress = 100
            resultView?.setTextColor(0xFF9ADF9A.toInt())
            stageView?.text = "更新完成"
        } else {
            resultView?.setTextColor(0xFFFF6B6B.toInt())
            stageView?.text = if (r.rolledBack) "更新失败，已回滚" else "更新失败"
        }
        resultView?.text = sb.toString()
        Log.i(
            RuntimeUpdater.TAG,
            "[update] apply ok=${r.ok} version=${r.version} rolledBack=${r.rolledBack} " +
                "restartNeeded=${r.restartNeeded} error=${r.error}",
        )
        Log.i(RuntimeUpdater.TAG, "[update] apply cost=${costMs}ms")
        refreshLocalVersion()
    }

    // ---------------------------------------------------------------- 工具

    /** busy 期间禁用输入与按钮；stage 非空时刷新阶段文案。 */
    private fun setBusy(value: Boolean, stage: String?, indeterminate: Boolean) {
        busy = value
        urlInput?.isEnabled = !value
        checkButton?.isEnabled = !value
        applyButton?.isEnabled = !value && checkedManifest != null && checkedUrl == currentUrl()
        progressView?.isIndeterminate = value && indeterminate
        if (stage != null) stageView?.text = stage
    }

    private fun currentUrl(): String = urlInput?.text?.toString()?.trim().orEmpty()

    /** 持久化清单 URL（空串恢复默认；由 RuntimeUpdater.setManifestUrl 统一处理）。 */
    private fun persistUrl(url: String) {
        runCatching { RuntimeUpdater.setManifestUrl(this, url) }
            .onFailure { Log.w(RuntimeUpdater.TAG, "[update-ui] 保存清单 URL 失败：${it.message}") }
    }

    private fun humanSize(bytes: Long): String {
        if (bytes <= 0L) return "0 B"
        val kb = 1024.0
        return when {
            bytes < 1024L -> "$bytes B"
            bytes < 1024L * 1024 -> String.format(java.util.Locale.US, "%.1f KB", bytes / kb)
            bytes < 1024L * 1024 * 1024 -> String.format(java.util.Locale.US, "%.1f MB", bytes / (kb * kb))
            else -> String.format(java.util.Locale.US, "%.2f GB", bytes / (kb * kb * kb))
        }
    }

    private fun toast(msg: String) {
        runCatching { Toast.makeText(this, msg, Toast.LENGTH_SHORT).show() }
    }

    /** 系统权限框结果转发：回来即清 attempted，**下次再点「开始更新」还能再弹一次**。 */
    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        PermissionGate.onRequestResult(this, requestCode)
    }

    /** 每次进入前台只清流程标记（零申请、零 su）。 */
    override fun onResume() {
        super.onResume()
        PermissionGate.onFlowStart(this)
    }

    override fun onDestroy() {
        destroyed = true
        urlInput = null
        versionView = null
        stageView = null
        resultView = null
        progressView = null
        checkButton = null
        applyButton = null
        super.onDestroy()
    }

    private companion object {
        /** intent extra：动作（check / apply）。 */
        const val EXTRA_ACTION = "action"

        /** intent extra：覆盖清单地址（等价于 UI 改 EditText，会持久化）。 */
        const val EXTRA_MANIFEST_URL = "manifest_url"

        const val ACTION_CHECK = "check"
        const val ACTION_APPLY = "apply"
    }
}
