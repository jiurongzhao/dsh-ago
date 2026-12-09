package com.dshago

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import java.net.HttpURLConnection
import java.net.URL

/**
 * 启动页：首次启动自动初始化 + 进度展示 + 就绪后切 WebView。
 *
 * 流程：
 *   1. 后台线程跑 [FirstRunInitializer.run]，进度回调实时刷新本页文案；
 *   2. 轮询 http://127.0.0.1:8080/（最多 60s）→ 就绪后启动 [MainActivity]（WebView）并 finish；
 *   3. 超时 / 未就绪时显示可操作兜底：复制启动命令 / 重试 / 打开容器终端 / 按需授权入口。
 *
 * 无 androidx：纯 android.app.Activity + 程序化布局，避免引入额外依赖与 R 资源。
 */
@SuppressLint("SetJavaScriptEnabled")
class InitActivity : Activity() {

    private var stepView: TextView? = null
    private var progressView: ProgressBar? = null
    private var fallbackLayout: LinearLayout? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val t0 = SystemClock.elapsedRealtime()

        // 只做最高权限初始化（异步，不阻塞 UI）。
        // 2026-12-10 修正：**启动页不再调用 su、不再预申请任何权限**（避免开机连弹 Magisk 框）。
        // 只标记「新流程开始」（清 attempted），root/权限改为功能真正需要时按需触发。
        PermissionGate.onFlowStart(this)

        // 本机更新控制服务（127.0.0.1 + token，供设置页插件检查/更新运行环境与内核）。
        // 幂等，内部自己 catch，失败只记日志，绝不能影响启动流程。
        runCatching { UpdateControlServer.start(this) }

        setContentView(buildUi())

        // 秒开：后台线程做 50ms 轻量探测 8080。
        // 注意：网络操作不能放在主线程（否则 NetworkOnMainThreadException），必须开线程探测。
        Thread {
            val ready = probeReady(PROBE_MS)
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                if (ready) {
                    Log.i(FirstRunInitializer.TAG, "[warm] 8080 已就绪（${SystemClock.elapsedRealtime() - t0}ms），直接进 MainActivity")
                    keepServerAlive()
                    openMain()
                } else {
                    Log.i(FirstRunInitializer.TAG, "[warm] 8080 未就绪（${SystemClock.elapsedRealtime() - t0}ms），走完整初始化")

                    // 已初始化（runtime 就位）但服务没跑：先拉起常驻服务恢复 node，避免 60s 空等。
                    // 真·首启（未初始化）不在这里起服务，交给 FirstRunInitializer 解压完成后统一拉起（避免双份解压）。
                    if (FirstRunInitializer.isInitialized(this)) {
                        Log.i(FirstRunInitializer.TAG, "[warm] 已初始化但 8080 未就绪，先拉起常驻服务恢复 node")
                        keepServerAlive()
                    }

                    startInit()
                }
            }
        }.start()
    }

    private fun buildUi(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(48, 48, 48, 48)
            setBackgroundColor(0xFF101010.toInt())
        }

        val title = TextView(this).apply {
            text = "DSH AGO"
            textSize = 24f
            setTextColor(0xFFEEEEEE.toInt())
            gravity = Gravity.CENTER
        }
        root.addView(title, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ))

        val step = TextView(this).apply {
            text = "正在检查运行环境…"
            textSize = 16f
            setTextColor(0xFFBBBBBB.toInt())
            gravity = Gravity.CENTER
            setPadding(0, 24, 0, 12)
        }
        root.addView(step, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ))
        stepView = step

        val bar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
            isIndeterminate = false
        }
        root.addView(bar, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ))
        progressView = bar

        // 兜底按钮区：默认隐藏，超时/未就绪时显示（不含任何 root 入口）
        val fallback = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            visibility = View.GONE
            setPadding(0, 32, 0, 0)
        }
        fallbackLayout = fallback

        fallback.addView(makeButton("复制启动命令") { copyBootstrapCommand() })
        fallback.addView(makeButton("打开容器终端") { openContainerTerminal() })
        // 按需授权入口（**只有点这些按钮才会申请/弹框**；启动与后台永远 0 请求）
        // 注：本页**没有任何 root 相关入口/文案**——默认完全按无 root，App 不主动提、不引导、不检查。
        fallback.addView(makeButton("开启悬浮终端") { enableFloatingTerminal() })
        fallback.addView(makeButton("启用无障碍服务") { enableAccessibility() })
        fallback.addView(makeButton("忽略电池优化（保活）") { requestBatteryWhitelist() })
        fallback.addView(makeButton("重试") { retry() })

        root.addView(fallback, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ))

        return root
    }

    private fun makeButton(label: String, onClick: () -> Unit): Button {
        val b = Button(this).apply {
            text = label
            setOnClickListener { onClick() }
        }
        val lp = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = 16 }
        b.layoutParams = lp
        return b
    }

    private fun startInit() {
        Thread {
            val result = FirstRunInitializer.run(this) { step, progress ->
                runOnUiThread { updateProgress(step, progress) }
            }
            runOnUiThread { onInitDone(result) }
        }.start()
    }

    private fun updateProgress(step: String, progress: Int) {
        stepView?.text = step
        progressView?.progress = progress
    }

    private fun onInitDone(result: FirstRunInitializer.Result) {
        if (result.started) {
            Log.i(FirstRunInitializer.TAG, "[init] 就绪，进入 WebView")
            keepServerAlive()
            openMain()
        } else {
            Log.i(FirstRunInitializer.TAG, "[init] 未就绪，显示兜底交互 detail=${result.detail}")
            stepView?.text = "服务未就绪，请选择一个操作："
            fallbackLayout?.visibility = View.VISIBLE
        }
    }

    /** 把 node 守护挂到常驻前台服务上（幂等，重复调用无害）。 */
    private fun keepServerAlive() {
        DshServerService.start(this)
    }

    /**
     * 轻量探测 8080（50ms 超时）；返回非 5xx 视为服务就绪。
     * 必须在后台线程调用（网络操作），同 [FirstRunInitializer] 的探活方式。
     */
    private fun probeReady(timeoutMs: Int): Boolean = runCatching {
        val conn = URL("http://127.0.0.1:8080/").openConnection() as HttpURLConnection
        conn.connectTimeout = timeoutMs
        conn.readTimeout = timeoutMs
        conn.requestMethod = "GET"
        conn.instanceFollowRedirects = false
        val code = conn.responseCode
        runCatching { conn.disconnect() }
        code in 200..399
    }.getOrDefault(false)

    /** 就绪后切到主容器（WebView）。 */
    private fun openMain() {
        runCatching {
            startActivity(Intent(this, MainActivity::class.java))
        }.onFailure {
            Log.w(FirstRunInitializer.TAG, "跳转 MainActivity 失败：${it.message}")
        }
        finish()
    }

    /** 复制启动命令到剪贴板。 */
    private fun copyBootstrapCommand() {
        runCatching {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("dsh-ago bootstrap", FirstRunInitializer.BOOTSTRAP_CMD))
            toast("已复制启动命令")
        }.onFailure {
            toast("复制失败：${it.message}")
        }
    }

    /** 打开容器终端（Cortex）；失败提示手动打开。 */
    private fun openContainerTerminal() {
        val intent = packageManager.getLaunchIntentForPackage(FirstRunInitializer.CONTAINER_PKG)
        if (intent != null) {
            runCatching {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(intent)
            }.onFailure {
                toast("打开终端失败：${it.message}")
            }
        } else {
            toast("未安装 ${FirstRunInitializer.CONTAINER_PKG}，请手动打开容器终端并粘贴命令")
        }
    }

    /** 重试初始化（重新跑一遍流程）。 */
    private fun retry() {
        fallbackLayout?.visibility = View.GONE
        progressView?.progress = 0
        stepView?.text = "正在重试…"
        startInit()
    }

    /**
     * 用户点「开启悬浮终端」→ 缺悬浮窗权限才申请一次；33+ 前台通知需要 POST_NOTIFICATIONS 也顺带申请一次。
     * 首次点击通常只完成「弹一次/跳设置页」，授权后再点一次即真正开启。
     */
    private fun enableFloatingTerminal() {
        if (!PermissionGate.require(this, PermissionGate.Need.OVERLAY)) {
            stepView?.text = "已提示/跳转「显示在其他应用上层」，授权后再点一次即可开启"
            return
        }
        // API 33+：悬浮终端是前台服务，通知权限只影响「通知是否可见」，缺了也照样能开
        PermissionGate.require(this, PermissionGate.Need.NOTIFICATIONS)
        FloatingTerminalService.start(this)
        toast("悬浮终端已开启（可拖动小按钮）")
    }

    /** 用户点「启用无障碍服务」→ GRANTED 时静默 settings put；否则跳无障碍设置页 + Toast。 */
    private fun enableAccessibility() {
        val ok = PermissionGate.require(this, PermissionGate.Need.ACCESSIBILITY)
        stepView?.text = if (ok) "无障碍服务已启用" else "已跳转「无障碍」设置页，请手动开启 DSH AGO"
        if (ok) toast("无障碍服务已启用")
    }

    /** 用户点「忽略电池优化」→ GRANTED 时静默 deviceidle whitelist；否则跳设置页 + Toast。 */
    private fun requestBatteryWhitelist() {
        val ok = PermissionGate.require(this, PermissionGate.Need.BATTERY)
        stepView?.text = if (ok) "已加入电池优化白名单" else "已跳转设置页，请允许「忽略电池优化」"
        if (ok) toast("已加入电池优化白名单（后台不易被清理）")
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        PermissionGate.onRequestResult(this, requestCode)
    }

    /** 回到前台：只清流程标记（不申请、不跳设置页、不调用 su）。 */
    override fun onResume() {
        super.onResume()
        PermissionGate.onFlowStart(this)
    }

    private fun toast(msg: String) {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
    }

    override fun onDestroy() {
        stepView = null
        progressView = null
        fallbackLayout = null
        super.onDestroy()
    }

    private companion object {
        /** 秒开探测 8080 的超时（ms）。 */
        const val PROBE_MS = 50
    }
}
