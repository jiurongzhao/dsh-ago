package com.dshago

import android.annotation.SuppressLint
import android.app.ActivityView
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity

/**
 * 主容器：全屏加载本地 DSH Web 界面。
 *
 * 双轨：
 * - 主路径（API 29+）：ActivityView 把内置 Chromium 渲染进我们的窗口（最新内核、无系统 WebView 依赖）；
 * - 降级路径：系统 WebView（仅在 ActivityView 不可用/黑屏时）。
 *
 * 快捷键：不拦截任何按键（onKeyDown 只做透传判断），由 Chromium/WebView 自行处理。
 */
class MainActivity : AppCompatActivity() {

    private var activityView: ActivityView? = null
    private var fallbackWebView: WebView? = null

    @SuppressLint("NewApi")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 最高权限初始化 + 后台服务（异步，不阻塞 UI）
        RootBootstrap.init(this)
        RootNodeLauncher.ensure(this)
        ChromiumProvisioner.ensure(this)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            setupActivityView()
        } else {
            setupWebView()
        }
    }

    @SuppressLint("NewApi")
    private fun setupActivityView() {
        val view = ActivityView(this)
        setContentView(view)
        activityView = view
        // VirtualDisplay 就绪后再拉起 Chromium，否则 displayId 无效
        view.post {
            val displayId = view.virtualDisplay.display.displayId
            if (EmbeddedChromium.isAvailable(this)) {
                EmbeddedChromium.launch(this, displayId, URL)
            } else {
                // Chromium 尚未装好：稍后重试一次，仍失败则降级
                view.postDelayed({
                    if (EmbeddedChromium.isAvailable(this)) {
                        EmbeddedChromium.launch(this, displayId, URL)
                    } else {
                        activityView?.release()
                        activityView = null
                        setupWebView()
                    }
                }, 3000)
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        val web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.setBackgroundColor(0xFF101010.toInt())
        setContentView(web)
        fallbackWebView = web
        web.loadUrl(URL)
    }

    /** 不拦截按键：交给 Chromium/WebView（外接键盘的 Ctrl/Cmd 由前端 JS 处理）。 */
    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean = super.onKeyDown(keyCode, event)

    override fun onDestroy() {
        activityView?.release()
        activityView = null
        fallbackWebView?.destroy()
        fallbackWebView = null
        super.onDestroy()
    }

    private companion object {
        /** 反向代理监听地址（server/start.js 的 8080）。 */
        const val URL = "http://127.0.0.1:8080"
    }
}
