package com.dshago

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import org.json.JSONObject
import java.io.File

/**
 * 登录首页（launcher）：把首启等待时间变成「DeepSeek 账号登录」首页。
 *
 * 设计：
 *   - WebView 加载纯本地 `file:///android_asset/login/index.html`（毫秒级可交互，
 *     内联 CSS/JS，不发任何外部请求），不依赖 node。
 *   - 后台线程复用 [FirstRunInitializer.run] 解压/启动 runtime，进度经
 *     `evaluateJavascript("window.__setProgress(step, percent)")` 注入页面；
 *     用户填写凭据的同时解压并行进行。
 *   - 凭据写入 `filesDir/credentials.json`（MODE_PRIVATE，0600）；同时尽力把
 *     `DEEPSEEK_API_KEY` 写入 DSH 凭据文件 `$DSH_HOME/.credentials.yaml`（version 1），
 *     供 node/dsh 进程读取（`FirstRunInitializer.startService` 设置 DSH_HOME=…/.dsh，
 *     dsh 经 `dsh-credentials-local` 读取该文件，缺失时回退环境变量 / `.env`）。
 *   - 两者就绪（runtime 8080 就绪）→ startActivity(MainActivity)。
 *   - 未就绪 → 页面底部显示兜底：重试 / 复制启动命令 / 打开容器终端。
 *
 * 无 androidx：纯 android.app.Activity + android.webkit.WebView。
 */
@SuppressLint("SetJavaScriptEnabled")
class LoginActivity : Activity() {

    private var webView: WebView? = null

    /** 初始化是否已完成（用于避免重复进入 MainActivity）。 */
    @Volatile
    private var initFinished = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 仅做静默的 root 初始化（异步、无 UI）。权限层的运行时弹窗/设置页跳转
        // （PermissionGate.init / requestRuntimePermissions）延迟到 MainActivity 再执行，
        // 避免首屏登录页被「忽略电池优化 / 无障碍设置」等系统页面盖住，保证毫秒级可见。
        RootBootstrap.init(this)

        setupWebView()
        startInit()
    }

    // ---------------------------------------------------------------- WebView
    private fun setupWebView() {
        val web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        // file:///android_asset 与 file:///android_res 不受 allowFileAccess=false 影响
        web.settings.allowFileAccess = false
        web.setBackgroundColor(0xFF0B0F14.toInt())
        web.addJavascriptInterface(DshBridge(), "DshBridge")
        web.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                injectInitialState()
            }
        }
        setContentView(web)
        webView = web
        web.loadUrl(ASSET_URL)
        Log.i(TAG, "[login] 加载登录页 $ASSET_URL")
    }

    /** 页面加载完成后：回填「记住」的凭据，并把当前进度/状态同步一次。 */
    private fun injectInitialState() {
        val saved = loadCredential()
        if (saved != null) {
            runJs("window.__prefill(${quote(saved.first)}, true);")
        }
    }

    // ---------------------------------------------------------------- 初始化
    private fun startInit() {
        Thread {
            val result = FirstRunInitializer.run(this) { step, progress ->
                runOnUiThread { injectProgress(step, progress) }
            }
            runOnUiThread { onInitDone(result) }
        }.start()
    }

    private fun injectProgress(step: String, progress: Int) {
        val js = "window.__setProgress(${quote(step)}, $progress);" +
            "window.__setStatus(${quote(bottomStatus(step))});"
        runJs(js)
    }

    /** 把 FirstRunInitializer 的步骤文案压缩成底部状态区短文案。 */
    private fun bottomStatus(step: String): String {
        val entries = Regex("（(\\d+) 个条目）").find(step)?.groupValues?.get(1)
        return when {
            step.contains("解压") -> if (entries != null) "解压中 $entries 个条目" else "解压中…"
            step.contains("同步") -> "正在同步运行环境…"
            step.contains("启动") -> "启动服务…"
            step.contains("等待") -> "等待服务就绪…"
            step.contains("标记") -> "正在写入初始化标记…"
            step.contains("就绪") -> "就绪，正在进入…"
            step.contains("失败") || step.contains("超时") || step.contains("未就绪") -> "未就绪"
            else -> step
        }
    }

    private fun onInitDone(result: FirstRunInitializer.Result) {
        initFinished = true
        if (result.started) {
            Log.i(TAG, "[login] runtime 就绪（detail=${result.detail}），进入 WebView")
            runJs("window.__setProgress('服务已就绪', 100);window.__setStatus('就绪，正在进入…');")
            enterMain()
        } else {
            Log.i(TAG, "[login] 未就绪 detail=${result.detail}，显示兜底")
            runJs("window.__setFailed(true);")
        }
    }

    private fun enterMain() {
        runCatching {
            startActivity(Intent(this, MainActivity::class.java))
        }.onFailure {
            Log.w(TAG, "[login] 跳转 MainActivity 失败：${it.message}")
        }
        finish()
    }

    // ---------------------------------------------------------------- 凭据
    /**
     * 收到 JS 提交的凭据：写 `filesDir/credentials.json`（记住时）+ 尽力写入 DSH 凭据文件。
     * 全程不打印明文，仅打印脱敏后（前后各 4 位）。
     */
    private fun onCredential(key: String, remember: Boolean) {
        val k = key.trim()
        if (k.isEmpty()) {
            toast("请输入 API Key")
            return
        }
        Log.i(TAG, "[login] 收到凭据 key=${mask(k)} remember=$remember")

        if (remember) {
            writeCredential(k)
        } else {
            clearCredential()
        }
        writeDshCredential(k)

        runJs("window.__setStatus('已收到凭据，等待运行环境就绪…');")
        maybeEnterNow()
    }

    /** 跳过：本会话不注入凭据，等 runtime 就绪后照常进入（稍后在 DSH 内配置）。 */
    private fun onSkip() {
        Log.i(TAG, "[login] 用户选择跳过，稍后在 DSH 内配置凭据")
        runJs("window.__setStatus('已跳过，稍后在 DSH 内配置凭据…');")
        maybeEnterNow()
    }

    /** 若 runtime 已经就绪但页面还没切走，立即补一次进入（兜底竞态）。 */
    private fun maybeEnterNow() {
        if (initFinished && probeReady()) {
            runJs("window.__setStatus('就绪，正在进入…');")
            enterMain()
        }
    }

    /** 轻量探测 8080（与 FirstRunInitializer.waitReady 同源）。 */
    private fun probeReady(): Boolean = runCatching {
        val conn = java.net.URL(FirstRunInitializer.PROXY_URL)
            .openConnection() as java.net.HttpURLConnection
        conn.connectTimeout = 1500
        conn.readTimeout = 1500
        conn.requestMethod = "GET"
        conn.instanceFollowRedirects = false
        conn.responseCode in 200..399
    }.getOrDefault(false)

    /** 写 filesDir/credentials.json（MODE_PRIVATE，0600）。 */
    private fun writeCredential(key: String) {
        runCatching {
            val json = JSONObject()
                .put("apiKey", key)
                .put("remember", true)
                .toString()
            openFileOutput(CRED_FILE, Context.MODE_PRIVATE).use { it.write(json.toByteArray()) }
            // 显式收紧为 0600（owner 读+写，group/other 无权限）
            val f = File(filesDir, CRED_FILE)
            f.setReadable(true, true)
            f.setWritable(true, true)
            f.setExecutable(false)
            Log.i(TAG, "[login] 已写凭据文件 ${f.absolutePath}")
        }.onFailure {
            Log.w(TAG, "[login] 写凭据文件失败：${it.message}")
        }
    }

    private fun clearCredential() {
        runCatching {
            val f = File(filesDir, CRED_FILE)
            if (f.exists() && !f.delete()) {
                Log.w(TAG, "[login] 清除凭据文件失败")
            }
        }.onFailure {
            Log.w(TAG, "[login] 清除凭据文件异常：${it.message}")
        }
    }

    /** 读取「记住」的凭据用于回填（仅 remember=true 时返回）。 */
    private fun loadCredential(): Pair<String, Boolean>? = runCatching {
        val f = File(filesDir, CRED_FILE)
        if (!f.exists()) return null
        val jo = JSONObject(f.readText())
        val key = jo.optString("apiKey", "")
        val remember = jo.optBoolean("remember", false)
        if (key.isNotEmpty() && remember) key to true else null
    }.getOrNull()

    /**
     * 尽力把 DEEPSEEK_API_KEY 写入 DSH 凭据文件（$DSH_HOME/.credentials.yaml，version 1），
     * 同时写 $DSH_HOME/.env 作为无 credentials 服务时的回退。走 root（su）；无 root 时失败
     * 并如实记日志（此时凭据仍保存在 filesDir/credentials.json，由后续用户/容器流程使用）。
     */
    private fun writeDshCredential(key: String) {
        val home = "${FirstRunInitializer.ROOT_DIR}/.dsh"
        val yaml = "version: 1\nrefs:\n  DEEPSEEK_API_KEY: $key\n"
        val env = "DEEPSEEK_API_KEY=$key\n"
        val yamlOk = writeViaRoot(home, ".credentials.yaml", yaml)
        val envOk = writeViaRoot(home, ".env", env)
        Log.i(TAG, "[login] 写入 DSH 凭据文件：yaml=$yamlOk env=$envOk")
    }

    /** 用 su 把内容 base64 后写入目标文件（避免 shell 特殊字符问题），并收紧 600。 */
    private fun writeViaRoot(dir: String, name: String, content: String): Boolean {
        val b64 = Base64.encodeToString(content.toByteArray(), Base64.NO_WRAP)
        return RootBootstrap.su(
            "mkdir -p '$dir' && echo '$b64' | base64 -d > '$dir/$name' && chmod 600 '$dir/$name'"
        )
    }

    // ---------------------------------------------------------------- 兜底操作
    private fun onRetry() {
        runJs("window.__setFailed(false);window.__setProgress('正在重试…', 0);")
        initFinished = false
        startInit()
    }

    private fun copyBootstrapCommand() {
        runCatching {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("dsh-ago bootstrap", FirstRunInitializer.BOOTSTRAP_CMD))
            toast("已复制启动命令")
        }.onFailure {
            toast("复制失败：${it.message}")
        }
    }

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

    // ---------------------------------------------------------------- 工具
    /** JS 桥：页面 `DshBridge.*` 回调原生。方法在 WebView 桥线程被调，切回 UI 线程处理。 */
    private inner class DshBridge {
        @JavascriptInterface
        fun submitCredential(key: String, remember: Boolean) {
            runOnUiThread { onCredential(key, remember) }
        }

        @JavascriptInterface
        fun skip() {
            runOnUiThread { onSkip() }
        }

        @JavascriptInterface
        fun retry() {
            runOnUiThread { onRetry() }
        }

        @JavascriptInterface
        fun copyBootstrap() {
            runOnUiThread { copyBootstrapCommand() }
        }

        @JavascriptInterface
        fun openTerminal() {
            runOnUiThread { openContainerTerminal() }
        }
    }

    /** 把字符串 JSON 转义后返回（含双引号），用于拼进 evaluateJavascript 参数。 */
    private fun quote(s: String): String = JSONObject.quote(s)

    private fun runJs(js: String) {
        webView?.evaluateJavascript(js, null)
    }

    private fun toast(msg: String) {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
    }

    /** 脱敏：只保留前后各 4 位，中间打码。 */
    private fun mask(key: String): String {
        if (key.length <= 8) return "****"
        return key.take(4) + "…" + key.takeLast(4)
    }

    override fun onDestroy() {
        webView?.destroy()
        webView = null
        super.onDestroy()
    }

    private companion object {
        const val TAG = "dshago"
        const val ASSET_URL = "file:///android_asset/login/index.html"
        const val CRED_FILE = "credentials.json"
    }
}
