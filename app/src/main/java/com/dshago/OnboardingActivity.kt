package com.dshago

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.util.Base64
import android.util.Log
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject
import java.io.File

/**
 * 原生欢迎/登录页（launcher）：代替 WebView 版登录页，承担同样的职责——
 * 首启时收集 DeepSeek API Key（可跳过），后台复用现有 [FirstRunInitializer] 跑初始化，
 * 运行环境就绪后进入 [MainActivity]。
 *
 * 设计借鉴 dsh-Go 登录界面的「布局结构 / 字段设计 / 交互方式」，代码独立编写（参考项目 AGPL-3.0，
 * 只借鉴不可版权化的设计思想，不复制其源码）。关键交互：
 *   - API Key：去空白 → 校验 `sk-` 前缀 + 长度 ≥ 20 → 掩码显示 `sk-…a3f9`；
 *   - 「账号登录」置灰（需运行环境就绪后可用），本版先支持 API Key；
 *   - 「稍后配置」跳过，凭据保存后进入现有「初始化 → MainActivity」流程；
 *   - 无多步骤、无底部胶囊、无步骤持久化——流程与 FirstRunInitializer 均保持现状。
 *
 * 无 androidx：纯 android.app.Activity + 系统控件 + XML 布局，圆角用 GradientDrawable。
 */
class OnboardingActivity : Activity() {

    /** 运行环境（8080）是否就绪 / 是否失败；初始化线程是否在跑。 */
    @Volatile private var runtimeReady = false
    @Volatile private var runtimeFailed = false
    private var initRunning = false

    /** 用户是否已完成登录页（保存 key 或跳过）。已初始化过视为已完成（回访自动放行）。 */
    private var userChose = false

    private var saving = false

    private lateinit var editApiKey: EditText
    private lateinit var apiKeyHint: TextView
    private lateinit var apiKeyMask: TextView
    private lateinit var btnSave: Button
    private lateinit var statusText: TextView
    private lateinit var statusProgress: ProgressBar
    private lateinit var fallbackLayout: View

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 只做 root 静默初始化；**不要**在这里申请权限。
        // PermissionGate.requestRuntimePermissions 在无 root 设备上会跳「忽略电池优化 /
        // 无障碍」设置页，把登录页整个盖住（实测：LoginActivity 踩过这个坑）。
        // 权限申请推迟到登录完成、进入 MainActivity 时再做。
        RootBootstrap.init(this)

        window.statusBarColor = getColor(R.color.onboarding_bg)
        window.navigationBarColor = getColor(R.color.onboarding_bg)
        window.decorView.setBackgroundColor(getColor(R.color.onboarding_bg))

        setContentView(R.layout.activity_onboarding)
        bindViews()
        styleViews()

        // 回填已保存的 key（只读，用于展示已记住）
        val saved = loadCredential()
        if (saved != null) editApiKey.setText(saved)

        // 已初始化过 → 视为已完成登录页；初始化就绪后自动放行（首次启动为 false）
        userChose = FirstRunInitializer.isInitialized(this)

        startInit()
        renderStatus()
    }

    // ---------------------------------------------------------------- 视图装配
    private fun bindViews() {
        editApiKey = findViewById(R.id.editApiKey)
        apiKeyHint = findViewById(R.id.apiKeyHint)
        apiKeyMask = findViewById(R.id.apiKeyMask)
        btnSave = findViewById(R.id.btnSave)
        statusText = findViewById(R.id.statusText)
        statusProgress = findViewById(R.id.statusProgress)
        fallbackLayout = findViewById(R.id.fallbackLayout)
    }

    private fun styleViews() {
        val radiusCard = dp(16f)
        val radiusBtn = dp(12f)
        val radiusField = dp(10f)

        findViewById<View>(R.id.loginBadge).background =
            roundedFill(getColor(R.color.onboarding_primary), radiusCard)

        findViewById<View>(R.id.connectCard).background =
            roundedStroke(getColor(R.color.onboarding_card), getColor(R.color.onboarding_card_stroke), radiusCard, dp(1f))

        // 主按钮（保存并继续 / 重试 / 复制 / 打开终端）
        listOf(R.id.btnSave, R.id.btnRetry, R.id.btnCopyCmd, R.id.btnOpenTerminal).forEach {
            val b = findViewById<Button>(it)
            b.background = roundedFill(getColor(R.color.onboarding_primary), radiusBtn)
            b.setTextColor(getColor(R.color.onboarding_text_primary))
            b.setAllCaps(false)
        }

        // 账号登录：置灰（需运行环境就绪后可用）
        val account = findViewById<Button>(R.id.btnAccountLogin)
        account.background = roundedFill(getColor(R.color.onboarding_disabled), radiusBtn)
        account.setTextColor(getColor(R.color.onboarding_disabled_text))
        account.setAllCaps(false)
        account.isEnabled = false

        // 稍后配置：次级文字按钮
        val skip = findViewById<Button>(R.id.btnSkip)
        skip.background = roundedStroke(
            getColor(android.R.color.transparent), getColor(R.color.onboarding_divider), radiusBtn, dp(1f),
        )
        skip.setTextColor(getColor(R.color.onboarding_text_secondary))
        skip.setAllCaps(false)

        // API Key 输入框
        editApiKey.background = roundedStroke(
            getColor(android.R.color.transparent), getColor(R.color.onboarding_divider), radiusField, dp(1f),
        )
        editApiKey.setPadding(dp(14f), dp(12f), dp(14f), dp(12f))

        statusProgress.progressTintList = ColorStateList.valueOf(getColor(R.color.onboarding_primary))

        // 事件
        btnSave.setOnClickListener { onSave() }
        skip.setOnClickListener { onSkip() }
        findViewById<Button>(R.id.btnRetry).setOnClickListener { onRetry() }
        findViewById<Button>(R.id.btnCopyCmd).setOnClickListener { copyBootstrapCommand() }
        findViewById<Button>(R.id.btnOpenTerminal).setOnClickListener { openContainerTerminal() }

        editApiKey.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun afterTextChanged(s: Editable?) { updateKeyHint() }
        })
        editApiKey.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) { onSave(); true } else false
        }

        updateKeyHint()
    }

    // ---------------------------------------------------------------- 运行环境（只调用 FirstRunInitializer）
    private fun startInit() {
        if (initRunning || runtimeReady) return
        initRunning = true
        Thread {
            val result = FirstRunInitializer.run(this) { step, pct ->
                runOnUiThread { onProgress(step, pct) }
            }
            runOnUiThread { onInitDone(result) }
        }.start()
    }

    private fun onProgress(step: String, pct: Int) {
        statusText.text = step
        statusProgress.progress = pct
    }

    private fun onInitDone(result: FirstRunInitializer.Result) {
        initRunning = false
        runtimeReady = result.started
        runtimeFailed = !result.started
        if (result.started) {
            Log.i(TAG, "[onboarding] 运行环境就绪 detail=${result.detail}")
            statusProgress.progress = 100
            maybeEnter()
        } else {
            Log.i(TAG, "[onboarding] 运行环境未就绪 detail=${result.detail}，显示兜底")
            statusText.text = getString(R.string.status_not_ready)
            fallbackLayout.visibility = View.VISIBLE
        }
    }

    private fun maybeEnter() {
        if (runtimeReady && userChose) {
            Log.i(TAG, "[onboarding] 凭据已处理且运行环境就绪，进入 MainActivity")
            statusText.text = getString(R.string.status_ready_enter)
            enterMain()
        } else if (runtimeReady) {
            statusText.text = getString(R.string.status_waiting_choice)
        }
    }

    private fun enterMain() {
        runCatching {
            startActivity(Intent(this, MainActivity::class.java))
        }.onFailure {
            Log.w(TAG, "跳转 MainActivity 失败：${it.message}")
        }
        finish()
    }

    // ---------------------------------------------------------------- API Key
    /** 去空白：粘贴可能带入空格/换行，key 本身不含空白。 */
    private fun stripWhitespace(raw: String): String = raw.replace(Regex("\\s"), "")

    /** 轻量校验：DeepSeek key 以 sk- 开头且长度 ≥ 20；空串不提示。 */
    private fun validateKey(key: String): String? {
        if (key.isEmpty()) return null
        if (!key.startsWith("sk-")) return getString(R.string.key_prefix_warning)
        if (key.length < 20) return getString(R.string.key_short_warning)
        return null
    }

    /** 掩码显示：`sk-…a3f9`（仅对合法 key 调用）。 */
    private fun maskKey(key: String): String {
        val k = key.trim()
        if (k.length <= 8) return "••••"
        return "sk-…${k.takeLast(4)}"
    }

    private fun updateKeyHint() {
        val key = stripWhitespace(editApiKey.text.toString())
        val warning = validateKey(key)
        when {
            warning != null -> {
                apiKeyHint.text = warning
                apiKeyHint.setTextColor(getColor(R.color.onboarding_warning))
                apiKeyMask.text = ""
                apiKeyMask.visibility = View.GONE
            }
            key.isEmpty() -> {
                apiKeyHint.text = getString(R.string.key_encrypted)
                apiKeyHint.setTextColor(getColor(R.color.onboarding_text_tertiary))
                apiKeyMask.text = ""
                apiKeyMask.visibility = View.GONE
            }
            else -> {
                apiKeyHint.text = getString(R.string.key_valid)
                apiKeyHint.setTextColor(getColor(R.color.onboarding_text_tertiary))
                apiKeyMask.text = maskKey(key)
                apiKeyMask.visibility = View.VISIBLE
            }
        }
        val valid = key.isNotEmpty() && warning == null && !saving
        btnSave.isEnabled = valid
        btnSave.text = if (saving) getString(R.string.saving) else getString(R.string.save_continue)
    }

    private fun onSave() {
        val key = stripWhitespace(editApiKey.text.toString())
        if (key.isEmpty()) {
            toast(getString(R.string.toast_key_empty))
            return
        }
        val warning = validateKey(key)
        if (warning != null) {
            toast(warning)
            return
        }
        saving = true
        updateKeyHint()
        Log.i(TAG, "[onboarding] 保存 API Key key=${maskKey(key)}")
        // 写凭据（filesDir + DSH 凭据文件，经 root）放后台线程，避免卡 UI
        Thread {
            writeCredential(key)
            writeDshCredential(key)
            runOnUiThread { onChoiceDone() }
        }.start()
    }

    private fun onSkip() {
        Log.i(TAG, "[onboarding] 用户选择稍后配置")
        onChoiceDone()
    }

    private fun onChoiceDone() {
        userChose = true
        maybeEnter()
    }

    /** 写 filesDir/credentials.json（MODE_PRIVATE，0600）。 */
    private fun writeCredential(key: String) {
        runCatching {
            val json = JSONObject().put("apiKey", key).put("remember", true).toString()
            openFileOutput(CRED_FILE, Context.MODE_PRIVATE).use { it.write(json.toByteArray()) }
            val f = File(filesDir, CRED_FILE)
            f.setReadable(true, true)
            f.setWritable(true, true)
            f.setExecutable(false)
            Log.i(TAG, "[onboarding] 已写凭据文件 ${f.absolutePath}")
        }.onFailure {
            Log.w(TAG, "[onboarding] 写凭据文件失败：${it.message}")
        }
    }

    /** 尽力把 DEEPSEEK_API_KEY 写入 DSH 凭据文件（$DSH_HOME/.credentials.yaml + .env）。 */
    private fun writeDshCredential(key: String) {
        val home = "${FirstRunInitializer.ROOT_DIR}/.dsh"
        val yaml = "version: 1\nrefs:\n  DEEPSEEK_API_KEY: $key\n"
        val env = "DEEPSEEK_API_KEY=$key\n"
        val yamlOk = writeViaRoot(home, ".credentials.yaml", yaml)
        val envOk = writeViaRoot(home, ".env", env)
        Log.i(TAG, "[onboarding] 写入 DSH 凭据文件：yaml=$yamlOk env=$envOk")
    }

    private fun writeViaRoot(dir: String, name: String, content: String): Boolean {
        val b64 = Base64.encodeToString(content.toByteArray(), Base64.NO_WRAP)
        return RootBootstrap.su(
            "mkdir -p '$dir' && echo '$b64' | base64 -d > '$dir/$name' && chmod 600 '$dir/$name'",
        )
    }

    /** 读取「记住」的凭据用于回填（仅 remember=true 时返回）。 */
    private fun loadCredential(): String? = runCatching {
        val f = File(filesDir, CRED_FILE)
        if (!f.exists()) return null
        val jo = JSONObject(f.readText())
        val key = jo.optString("apiKey", "")
        if (jo.optBoolean("remember", false) && key.isNotEmpty()) key else null
    }.getOrNull()

    // ---------------------------------------------------------------- 兜底操作
    private fun onRetry() {
        fallbackLayout.visibility = View.GONE
        runtimeFailed = false
        statusProgress.progress = 0
        statusText.text = ""
        startInit()
    }

    private fun copyBootstrapCommand() {
        runCatching {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("dsh-ago bootstrap", FirstRunInitializer.BOOTSTRAP_CMD))
            toast(getString(R.string.toast_copied))
        }.onFailure {
            toast(getString(R.string.toast_copy_failed, it.message ?: ""))
        }
    }

    private fun openContainerTerminal() {
        val intent = packageManager.getLaunchIntentForPackage(FirstRunInitializer.CONTAINER_PKG)
        if (intent != null) {
            runCatching {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(intent)
            }.onFailure {
                toast(getString(R.string.toast_open_terminal_failed, it.message ?: ""))
            }
        } else {
            toast(getString(R.string.toast_no_terminal))
        }
    }

    // ---------------------------------------------------------------- 工具
    private fun renderStatus() {
        if (runtimeReady) {
            statusText.text = if (userChose) getString(R.string.status_ready_enter)
            else getString(R.string.status_waiting_choice)
        }
    }

    private fun dp(v: Float): Int = (v * resources.displayMetrics.density + 0.5f).toInt()

    private fun roundedFill(color: Int, radiusPx: Int): GradientDrawable =
        GradientDrawable().apply { setColor(color); cornerRadius = radiusPx.toFloat() }

    private fun roundedStroke(color: Int, strokeColor: Int, radiusPx: Int, strokeWidth: Int): GradientDrawable =
        GradientDrawable().apply { setColor(color); cornerRadius = radiusPx.toFloat(); setStroke(strokeWidth, strokeColor) }

    private fun toast(msg: String) {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
    }

    private companion object {
        const val TAG = "dshago"
        const val CRED_FILE = "credentials.json"
    }
}
