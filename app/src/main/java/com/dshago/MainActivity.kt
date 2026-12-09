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
        // 已装内核（如 update-kernel.sh 装的 Cromite）时，先预置「跳过首次运行」的 prefs：
        // 只在第一次见到该包时做（~百毫秒 su），之后启动零开销；不做的话 ActivityView 会停在 FRE。
        ChromiumProvisioner.prepareSync(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && EmbeddedChromium.isAvailable(this)) {
            setupActivityView()
        } else {
            setupWebView()
        }
        Log.i(TAG, "[warm] MainActivity 容器已启动（${SystemClock.elapsedRealtime() - t0}ms）")

        // 最高权限初始化 + 后台服务（异步，不阻塞 UI）
        RootBootstrap.init(this)
        RootNodeLauncher.ensure(this)
        ChromiumProvisioner.ensure(this)

        // 权限层：root 静默授权 / 无 root 跳设置页 + 运行时权限
        PermissionGate.init(this)
        PermissionGate.requestRuntimePermissions(this)
    }

    /** 反射构造 @hide 的 android.app.ActivityView；任何异常都降级到 WebView。 */
    @SuppressLint("NewApi", "PrivateApi")
    private fun setupActivityView() {
        try {
            val cls = Class.forName("android.app.ActivityView")
            val view = cls.getConstructor(android.content.Context::class.java)
                .newInstance(this) as View
            setContentView(view)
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
                } else {
                    // Chromium 尚未装好：稍后重试一次，仍失败则降级
                    view.postDelayed({
                        if (EmbeddedChromium.isAvailable(this)) {
                            EmbeddedChromium.launch(this, displayId, URL)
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
            }
        }
        setContentView(web)
        fallbackWebView = web
        web.loadUrl(URL)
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
