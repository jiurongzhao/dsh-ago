package com.dshago

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.KeyEvent
import android.view.View
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * 主容器：全屏加载本地 DSH Web 界面。
 *
 * 双轨：
 * - 主路径（API 29+）：ActivityView 把内置 Chromium 渲染进我们的窗口（最新内核、无系统 WebView 依赖）；
 * - 降级路径：系统 WebView（仅在 ActivityView 不可用/黑屏时）。
 *
 * 注意：android.app.ActivityView 是 @hide API，不在公开 android.jar 里（Gradle 也无法直接 import），
 * 因此这里通过反射访问，失败时自动降级到系统 WebView。
 *
 * 快捷键：不拦截任何按键（onKeyDown 只做透传判断），由 Chromium/WebView 自行处理。
 */
class MainActivity : Activity() {

    private var activityView: View? = null
    private var fallbackWebView: WebView? = null
    private var externalOpened = false

    @SuppressLint("NewApi", "PrivateApi")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val t0 = SystemClock.elapsedRealtime()

        // 本机更新控制服务（127.0.0.1 + token，供设置页插件检查/更新运行环境与内核）。
        // 放在最前面：不影响首帧；幂等，内部自己 catch，失败只记日志。
        runCatching { UpdateControlServer.start(this) }

        // 秒开：先起渲染容器（WebView/ActivityView 提前创建 + loadUrl），
        // 权限/服务初始化延后异步执行，不阻塞首帧。
        // 关键：内置 Chromium 未安装时直接走 WebView，避免 ActivityView 3s 降级黑屏等待。
        //
        // 2026-12-10 修正（最终口径：默认按无 root）：**启动期不做任何 root 操作**——
        // 原 `ChromiumProvisioner.prepareSync()`（写内核 FRE prefs，需 su）已从启动流程移除。
        // 内核预置改为「用户/agent 明确触发 root 后」补做（见 InitActivity 的重试 root 成功分支）；
        // 未预置时 ActivityView 可能停在 Cromite 首次运行页。
        // 兼容优先：Android 11（ColorOS 等）系统 WebView 可能过旧/渲染空白，因此有 Cromite
        // 内核时仍用 ActivityView；WebView 仅作为降级路径（带等待/错误提示）。
        if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q && EmbeddedChromium.isAvailable(this)) {
            // Android 10：ActivityView 实测稳定（云手机）。
            setupActivityView()
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // Android 11+：系统 WebView 可能白屏、ActivityView 可能停在 Cromite 首次运行页；
            // 直接交给外部浏览器（Cromite/系统浏览器），App 内显示可返回的入口，避免白屏。
            setupExternalBrowser()
        } else {
            setupWebView()
        }
        Log.i(TAG, "[warm] MainActivity 容器已启动（${SystemClock.elapsedRealtime() - t0}ms）")

        // 后台服务（异步，不阻塞 UI）。RootNodeLauncher.ensure 只走 App-uid/无 su 路径；
        // ChromiumProvisioner.ensure 同样不再在启动期调用。
        RootNodeLauncher.ensure(this)

        // 2026-12-10 修正：启动不再调用 su、不再预申请权限（只在功能需要时按需触发）。
        // 这里只标记「新流程开始」（清 attempted + 重置 root 流程去重窗口）。
        PermissionGate.onFlowStart(this)
    }

    /** 回到前台：只清流程标记（不申请、不跳设置页、不调用 su）。 */
    override fun onResume() {
        super.onResume()
        PermissionGate.onFlowStart(this)
    }

    /** 系统权限框结果转发：清 attempted → 拒绝后「下次需要」仍可再弹一次。 */
    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        PermissionGate.onRequestResult(this, requestCode)
    }

    /** 反射构造 @hide 的 android.app.ActivityView；任何异常都降级到 WebView。 */
    @SuppressLint("NewApi", "PrivateApi")
    private fun setupActivityView() {
        try {
            val cls = Class.forName("android.app.ActivityView")
            val view = cls.getConstructor(android.content.Context::class.java)
                .newInstance(this) as View
            val root = android.widget.FrameLayout(this)
            val hint = android.widget.TextView(this).apply {
                text = "正在启动 DSH…\n首次启动需要解压 runtime，请稍候"
                setTextColor(0xFFBBBBBB.toInt())
                textSize = 16f
                gravity = android.view.Gravity.CENTER
                setBackgroundColor(0xFF101010.toInt())
            }
            root.addView(view, android.widget.FrameLayout.LayoutParams(-1, -1))
            root.addView(hint, android.widget.FrameLayout.LayoutParams(-1, -1))
            setContentView(root)
            activityView = view

            // VirtualDisplay 就绪后再拉起 Chromium，否则 displayId 无效
            view.post {
                val displayId = runCatching {
                    val vd = cls.getMethod("getVirtualDisplay").invoke(view)
                        as android.hardware.display.VirtualDisplay
                    vd.display.displayId
                }.getOrDefault(0)

                if (EmbeddedChromium.isAvailable(this)) {
                    EmbeddedChromium.launch(this, displayId, URL)
                    waitForProxyThenHide(hint)
                } else {
                    // Chromium 尚未装好：稍后重试一次，仍失败则降级
                    view.postDelayed({
                        if (EmbeddedChromium.isAvailable(this)) {
                            EmbeddedChromium.launch(this, displayId, URL)
                            waitForProxyThenHide(hint)
                        } else {
                            releaseActivityView()
                            activityView = null
                            setupWebView()
                        }
                    }, 3000)
                }
            }
        } catch (t: Throwable) {
            // ActivityView 是 @hide API，普通应用常抛 SecurityException / ClassNotFoundException
            releaseActivityView()
            activityView = null
            setupWebView()
        }
    }

    /** Android 11+：用外部浏览器承载 DSH（App 内只做启动器），避免 WebView/ActivityView 白屏。 */
    private fun setupExternalBrowser() {
        val root = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER
            setBackgroundColor(0xFF101010.toInt())
            setPadding(48, 48, 48, 48)
        }
        val hint = android.widget.TextView(this).apply {
            text = "DSH AGO\n\nAndroid 11+ 使用系统浏览器承载界面（当前设备 WebView 兼容性差）。\n点击下方按钮打开；返回 App 可再次打开。"
            setTextColor(0xFFBBBBBB.toInt())
            textSize = 16f
            gravity = android.view.Gravity.CENTER
        }
        val button = android.widget.Button(this).apply {
            text = "在浏览器中打开 DSH"
            setOnClickListener { openInBrowser() }
        }
        root.addView(hint)
        root.addView(button)
        setContentView(root)
        // 首次进入自动打开一次；用户返回后停在入口页，不重复弹。
        if (!externalOpened) {
            externalOpened = true
            root.postDelayed({ openInBrowser() }, 300)
        }
    }

    private fun openInBrowser() {
        runCatching {
            startActivity(
                android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(URL))
                    .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }
    }

    /** ActivityView 没有页面加载回调：轮询 8080 就绪后隐藏等待层（超时提示重试）。 */
    private fun waitForProxyThenHide(hint: android.widget.TextView) {
        Thread {
            val deadline = SystemClock.elapsedRealtime() + 90_000L
            var ready = false
            while (SystemClock.elapsedRealtime() < deadline) {
                ready = runCatching {
                    val c = java.net.URL(URL).openConnection() as java.net.HttpURLConnection
                    c.connectTimeout = 1500; c.readTimeout = 1500
                    val code = c.responseCode; c.disconnect(); code in 200..499
                }.getOrDefault(false)
                if (ready) break
                try { Thread.sleep(500) } catch (_: InterruptedException) { break }
            }
            runOnUiThread {
                if (ready) hint.visibility = android.view.View.GONE
                else {
                    hint.text = "启动超时：请检查网络/登录，点此重试"
                    hint.setOnClickListener { hint.visibility = android.view.View.GONE }
                }
            }
        }.start()
    }

    private fun releaseActivityView() {
        val v = activityView ?: return
        runCatching {
            Class.forName("android.app.ActivityView")
                .getMethod("release").invoke(v)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        val t0 = SystemClock.elapsedRealtime()
        val web = WebView(this)
        lateinit var hint: android.widget.TextView
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.setBackgroundColor(0xFF101010.toInt())
        web.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                Log.i(TAG, "[warm] WebView onPageStarted（${SystemClock.elapsedRealtime() - t0}ms）")
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                Log.i(TAG, "[warm] WebView onPageCommitVisible（${SystemClock.elapsedRealtime() - t0}ms）")
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                Log.i(TAG, "[warm] WebView onPageFinished（${SystemClock.elapsedRealtime() - t0}ms）")
                if (url != null && url.startsWith("about:")) {
                    hint.text = "页面加载失败：点此重试"
                    hint.visibility = android.view.View.VISIBLE
                }
            }

            override fun onReceivedError(view: WebView?, request: android.webkit.WebResourceRequest?, error: android.webkit.WebResourceError?) {
                Log.w(TAG, "[warm] WebView onReceivedError ${error?.errorCode}")
                runOnUiThread {
                    hint.text = "加载失败（${error?.errorCode}）：点此重试"
                    hint.visibility = android.view.View.VISIBLE
                }
            }
        }
        // 冷启动时 node 还没就绪：先显示等待层，轮询 8080 通后再 loadUrl，
        // 避免 Android 11+（默认 WebView）出现长时间白屏。
        val root = android.widget.FrameLayout(this)
        hint = android.widget.TextView(this).apply {
            text = "正在启动 DSH…\n首次启动需要解压 runtime，请稍候"
            setTextColor(0xFFBBBBBB.toInt())
            textSize = 16f
            gravity = android.view.Gravity.CENTER
            setBackgroundColor(0xFF101010.toInt())
        }
        root.addView(web, android.widget.FrameLayout.LayoutParams(-1, -1))
        root.addView(hint, android.widget.FrameLayout.LayoutParams(-1, -1))
        setContentView(root)
        fallbackWebView = web
        Thread {
            val deadline = SystemClock.elapsedRealtime() + 90_000L
            var ready = false
            while (SystemClock.elapsedRealtime() < deadline) {
                ready = runCatching {
                    val c = java.net.URL(URL).openConnection() as java.net.HttpURLConnection
                    c.connectTimeout = 1500
                    c.readTimeout = 1500
                    c.requestMethod = "GET"
                    val code = c.responseCode
                    c.disconnect()
                    code in 200..499
                }.getOrDefault(false)
                if (ready) break
                try { Thread.sleep(500) } catch (_: InterruptedException) { break }
            }
            runOnUiThread {
                if (ready) {
                    hint.visibility = android.view.View.GONE
                    web.loadUrl(URL)
                } else {
                    hint.text = "启动超时：请检查是否已登录/网络权限，点此重试"
                    hint.setOnClickListener {
                        hint.visibility = android.view.View.GONE
                        web.loadUrl(URL)
                    }
                }
            }
        }.start()
    }

    /** 不拦截按键：交给 Chromium/WebView（外接键盘的 Ctrl/Cmd 由前端 JS 处理）。 */
    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean = super.onKeyDown(keyCode, event)

    override fun onDestroy() {
        releaseActivityView()
        activityView = null
        fallbackWebView?.destroy()
        fallbackWebView = null
        super.onDestroy()
    }

    private companion object {
        const val TAG = "dshago"

        /** 反向代理监听地址（server/start.js 的 8080）。 */
        const val URL = "http://127.0.0.1:8080"
    }
}
