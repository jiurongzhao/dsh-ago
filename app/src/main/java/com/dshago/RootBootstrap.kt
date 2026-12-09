package com.dshago

import android.Manifest
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import java.io.ByteArrayOutputStream
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Root 能力封装 + 三态状态机 + 「按需单次 su」（**启动/resume/后台永不探测、永不调用 su**）。
 *
 * ## 三态状态机（最终口径）
 * ```
 *                用户/agent 触发需要 root 的操作
 *   ┌──────────┐ ─────────────────────────────────────────────┐
 *   │ UNKNOWN  │                                              ▼
 *   │ (默认值) │                                    尝试 1 次 su（合并脚本，可能弹 1 次授权框）
 *   └──────────┘                                       │              │
 *        ▲                                          成功 │              │ 失败/被拒
 *        │ 原本 GRANTED 但操作失败                            ▼              ▼
 *        │ （疑似 root 被撤销）→ 恢复 UNKNOWN          ┌──────────┐   ┌──────────┐
 *        └───────────────────────────────────────────│ GRANTED  │   │  DENIED  │
 *                                                     └──────────┘   └──────────┘
 *                                                     后续 root       下次触发
 *                                                     操作用缓存      再尝试一次
 *                                                     （不再弹）
 * ```
 * - **UNKNOWN**（默认）：永不主动探测。任何启动/resume/后台代码都不读 state、不调 su。
 * - **GRANTED**：某次**用户/agent 触发**的操作里 su 成功过 → 记住；后续 root 操作直接用缓存。
 *   若实际已被撤销导致 su 失败 → [invalidate] 恢复成 **UNKNOWN**（不主动探测、不立即重试），
 *   本次操作失败并提示；下次用户再要求 root 操作时才再尝试/再弹。
 * - **DENIED**：用户触发但拒绝/失败 → 记住；**不封死**，下次触发再试一次。
 *
 * ## 单次 su 化
 * 一次 root 初始化把 setenforce / mkdir+chmod / pm grant / appops / 无障碍 / deviceidle whitelist
 * 合并成**一个** `su -c` 脚本（[buildEnsureScript]），一次执行；成败以脚本末尾 marker 判定。
 * 每次真实 su 打 `[root] su#<n>: <cmd>`（真机直接数次数）。
 *
 * 风险（必须知道）：合并脚本会关闭 SELinux 并静默授予存储/悬浮窗等权限，属于降低系统安全性的操作。
 * 仅在可随时重置的云手机/自用设备上使用。
 */
object RootBootstrap {

    private const val TAG = "dshago"

    /** root 状态 SharedPreferences 文件名。 */
    const val PREFS = "dshago_root"

    /** 合并脚本的 schema 版本；**改动脚本内容必须 +1**，否则老设备不会重跑。 */
    const val SCHEMA = 2

    /** 三态。 */
    enum class State { UNKNOWN, GRANTED, DENIED }

    private const val V_UNKNOWN = "unknown"
    private const val V_GRANTED = "granted"
    private const val V_DENIED = "denied"

    private const val KEY_STATE = "root.state"
    private const val KEY_DONE = "root.done" // GRANTED 的镜像（便于 grep/兼容）
    private const val KEY_SCHEMA = "root.schema"
    private const val KEY_AT = "root.at"
    private const val KEY_DENIED_AT = "root.deniedAt"
    private const val KEY_FAILED_AT = "root.failedAt"

    /** 默认 su 超时（毫秒），与原语义一致：15s 强制返回 false。 */
    private const val DEFAULT_SU_TIMEOUT_MS = 15_000L

    /** 单次 ensure 脚本的超时：必须覆盖 Magisk 授权弹框的等待用户点击时间。 */
    private const val ENSURE_TIMEOUT_MS = 30_000L

    /** 同一次用户触发动作内的去重窗口：避免一个动作里连弹两次 su（不是永久门禁）。 */
    private const val FLOW_DEDUPE_MS = 30_000L

    /** 合并脚本成功标记（同时证明 su 真的执行了，而非被 Magisk 拒绝）。 */
    private const val MARKER = "__DSH_ROOT_OK__"

    /** root 工作目录（RootNodeLauncher 共用）。 */
    const val DIR = "/data/local/tmp/dsh-ago"

    /** su 调用计数（每次真实 spawn `su` 递增）。 */
    private val suSeq = AtomicInteger(0)

    /** 进程内状态镜像（null = 本进程还没读过/写过状态）。 */
    @Volatile
    private var memoryState: State? = null

    /** 进程内「本次触发动作内上次 root 失败时刻」（elapsedRealtime，0 = 无）。 */
    @Volatile
    private var flowFailAt = 0L

    /** application context（供 su 成功时落盘 GRANTED）。 */
    @Volatile
    private var appCtx: Context? = null

    private val ensureLock = Any()
    private val mainHandler = Handler(Looper.getMainLooper())

    fun suAttempts(): Int = suSeq.get()

    /** 绑定 application context（Activity/Service 流程里调用；不读状态、不 su）。 */
    fun attach(ctx: Context) {
        if (appCtx == null) appCtx = ctx.applicationContext
    }

    /** 新的前台流程开始（onCreate/onResume）：只重置「本次触发动作」的去重窗口。 */
    fun noteFlowStart() {
        flowFailAt = 0L
    }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun oneLine(text: String, max: Int = 160): String {
        val t = text.replace('\n', ' ').replace('\t', ' ').trim()
        return if (t.length <= max) t else t.substring(0, max) + "…"
    }

    // ------------------------------------------------------------------ 三态读取（零 su，只在触发点调用）

    /**
     * 读当前状态（**只读 prefs，零 su、零探测**）。
     * 只在「用户/agent 触发需要 root 的操作」的路径里调用；启动/resume/后台不得调用。
     */
    fun state(ctx: Context): State {
        memoryState?.let { return it }
        val p = prefs(ctx)
        val st = when (p.getString(KEY_STATE, null)) {
            V_GRANTED -> State.GRANTED
            V_DENIED -> State.DENIED
            V_UNKNOWN -> State.UNKNOWN
            // 迁移：老版本只有 root.done；schema 匹配即视为 GRANTED
            else -> if (p.getBoolean(KEY_DONE, false) && p.getInt(KEY_SCHEMA, 0) == SCHEMA) {
                State.GRANTED
            } else {
                State.UNKNOWN
            }
        }
        memoryState = st
        return st
    }

    /** 是否已 GRANTED（读缓存，零 su）。 */
    fun isDoneCached(ctx: Context): Boolean = state(ctx) == State.GRANTED

    /** 同 [isDoneCached]，语义化别名。 */
    fun hasRootCached(ctx: Context): Boolean = isDoneCached(ctx)

    /** 兼容无 ctx 的旧签名（进程内镜像；本进程未读写过时返回 false）。零 su。 */
    fun rootCachedInMemory(): Boolean = memoryState == State.GRANTED

    /** 是否已知道状态（GRANTED/DENIED 都算「已知」，UNKNOWN 不算；也看 prefs 里有没有落过盘）。 */
    fun isRootKnown(ctx: Context): Boolean {
        if (state(ctx) != State.UNKNOWN) return true
        val p = prefs(ctx)
        return p.contains(KEY_STATE) || p.contains(KEY_DONE)
    }

    /** 诊断：是否 DENIED（**不做门禁**，下次触发仍会再试一次）。 */
    fun isRootDenied(ctx: Context): Boolean = state(ctx) == State.DENIED

    /**
     * 状态名（`GRANTED` / `DENIED` / `UNKNOWN`），用于给 start.js 传 env
     * `DSHAGO_ROOT_STATE`。**只读缓存，零 su、零弹窗、不探测**——这是唯一允许在启动 node
     * 时读状态的地方（深控 cgroup 据此自动降级，不提示用户）。
     */
    fun cachedStateName(ctx: Context): String = state(ctx).name

    /** 诊断：上一次 root 失败时间（毫秒）。 */
    fun lastFailureAt(ctx: Context): Long = prefs(ctx).getLong(KEY_FAILED_AT, 0)

    // ------------------------------------------------------------------ su 执行层

    /**
     * 执行 `su -c cmd`，返回 (exitCode, 合并的 stdout+stderr)。
     *
     * - 每次真实调用打 `[root] su#<n>: <cmd>`；
     * - stdout/stderr 合并、独立线程读：`su` 停在授权弹框时不会无限阻塞（旧实现会一直挂住）；
     * - 退出码 0 → [noteSuSuccess]（状态置 GRANTED，后续直接用缓存）；
     * - 非 0 → 只记 `root.failedAt` 与本次触发动作的去重窗口（**不改状态**：命令失败 ≠ 无 root）。
     */
    private fun suExec(cmd: String, timeoutMs: Long): Pair<Int, String> {
        val n = suSeq.incrementAndGet()
        Log.i(TAG, "[root] su#$n: ${oneLine(cmd)}")
        val result = runCatching {
            val p = ProcessBuilder("su", "-c", cmd).redirectErrorStream(true).start()
            val buf = ByteArrayOutputStream()
            val reader = Thread { runCatching { p.inputStream.copyTo(buf) } }.apply {
                name = "su-reader"
                isDaemon = true
                start()
            }
            val finished = p.waitFor(timeoutMs, TimeUnit.MILLISECONDS)
            if (!finished) {
                Log.w(TAG, "[root] su#$n 超时（${timeoutMs}ms），强制结束")
                runCatching { p.destroyForcibly() }
                runCatching { reader.join(300L) }
                return@runCatching (-1 to buf.toString("UTF-8").trim())
            }
            runCatching { reader.join(300L) }
            p.exitValue() to buf.toString("UTF-8").trim()
        }.getOrElse {
            Log.w(TAG, "[root] su#$n 异常（无 su/被拒？）：${it.message}")
            -1 to ""
        }

        if (result.first == 0) noteSuSuccess() else noteSuFailure(result.second)
        return result
    }

    /** su 成功 = root 可用：状态置 GRANTED（本次成功，后续 root 操作直接用、不再弹）。 */
    private fun noteSuSuccess() {
        flowFailAt = 0L
        if (memoryState == State.GRANTED) return
        val ctx = appCtx ?: return
        markGranted(ctx, System.currentTimeMillis())
    }

    /** su 失败：只记诊断 + 本次触发动作的去重窗口（不永久记死）。 */
    private fun noteSuFailure(out: String) {
        val ctx = appCtx
        if (ctx != null) {
            prefs(ctx).edit().putLong(KEY_FAILED_AT, System.currentTimeMillis()).apply()
        }
        if (memoryState != State.GRANTED) {
            flowFailAt = SystemClock.elapsedRealtime()
            if (out.isNotBlank()) Log.d(TAG, "[root] su 输出：${oneLine(out, 200)}")
        }
    }

    /** 执行 su 命令，返回是否成功（退出码 0）。超时 15s 强制返回 false。 */
    fun su(cmd: String): Boolean = su(cmd, DEFAULT_SU_TIMEOUT_MS)

    /** 同上，但可指定超时（毫秒）。 */
    fun su(cmd: String, timeoutMs: Long): Boolean = suExec(cmd, timeoutMs).first == 0

    /** 执行 su 命令并读取 stdout（失败时返回已读到的内容，可能为空）。 */
    fun suOut(cmd: String): String = suOut(cmd, DEFAULT_SU_TIMEOUT_MS)

    /** 同上，但可指定超时（毫秒）。 */
    fun suOut(cmd: String, timeoutMs: Long): String = suExec(cmd, timeoutMs).second

    // ------------------------------------------------------------------ 单次 ensure（触发点）

    /**
     * 一次 root 初始化（合并脚本，可能 0 次 su）——**只在触发点调用**：
     * - GRANTED → 读缓存，**0 次 su**，返回 true；
     * - UNKNOWN / DENIED → 尝试**一次** su（可能弹一次授权框）：成功 → GRANTED；失败 → DENIED；
     * - 同一次触发动作内刚失败过（[FLOW_DEDUPE_MS] 内）且 `force=false` → 不重复弹，返回 false。
     *
     * @param force true = 用户显式重试（忽略缓存与去重窗口）
     */
    fun ensure(ctx: Context, force: Boolean = false): Boolean {
        attach(ctx)
        if (!force) {
            if (state(ctx) == State.GRANTED) {
                Log.i(TAG, "[root] ensure: GRANTED 缓存命中（schema=$SCHEMA），不调用 su")
                return true
            }
            if (flowFailAt > 0L && SystemClock.elapsedRealtime() - flowFailAt < FLOW_DEDUPE_MS) {
                Log.i(TAG, "[root] ensure: 本次触发动作内刚失败过，跳过 su（下次触发/手动重试再试）")
                return false
            }
        }

        synchronized(ensureLock) {
            if (state(ctx) == State.GRANTED) return true // 等锁期间别的线程已成功
            Log.i(
                TAG,
                "[root] ensure: 尝试 1 次 su（state=${state(ctx).name}, force=$force, schema=$SCHEMA, 序号=${suSeq.get() + 1}）",
            )
            val out = suExec(buildEnsureScript(ctx), ENSURE_TIMEOUT_MS).second
            val ok = out.contains(MARKER)
            val now = System.currentTimeMillis()
            if (ok) {
                markGranted(ctx, now)
                Log.i(TAG, "[root] ensure: 成功 → GRANTED（累计 su=${suSeq.get()} 次）")
            } else {
                markDenied(ctx, now)
                Log.w(TAG, "[root] ensure: 失败/被拒 → DENIED（本次操作失败并提示；下次触发再试一次）")
            }
            return ok
        }
    }

    /** 异步跑 [ensure]；回调发生在**主线程**。 */
    fun ensureAsync(ctx: Context, force: Boolean = false, onDone: ((Boolean) -> Unit)? = null): Thread {
        val t = Thread {
            val ok = runCatching { ensure(ctx, force) }.getOrDefault(false)
            if (onDone != null) mainHandler.post { runCatching { onDone(ok) } }
        }
        t.name = "root-ensure"
        t.isDaemon = true
        t.start()
        return t
    }

    /** 手动「重试 root 授权」入口（用户显式触发）：强制一次 su，忽略缓存与去重窗口。 */
    fun retryRoot(ctx: Context): Boolean {
        attach(ctx)
        Log.i(TAG, "[root] retryRoot: 手动重试 root 授权（强制一次 su）")
        flowFailAt = 0L
        return ensure(ctx, force = true)
    }

    /**
     * 检测到 root 已失效（原本 GRANTED 但 su 失败）→ **恢复 UNKNOWN**：
     * 不主动探测、不立即重试；下次用户再要求 root 操作时才再尝试/再弹。
     */
    fun invalidate(ctx: Context, reason: String = "") {
        markUnknown(ctx)
        Log.w(TAG, "[root] invalidate: GRANTED→UNKNOWN（$reason；下次触发 root 操作时再试）")
    }

    /** 额外的手动恢复入口（等价 [retryRoot]，保留给兼容调用方；自动流程不再调用）。 */
    fun recover(ctx: Context, reason: String = ""): Boolean {
        attach(ctx)
        Log.i(TAG, "[root] recover: 强制重跑一次 su（$reason）")
        flowFailAt = 0L
        return ensure(ctx, force = true)
    }

    // ------------------------------------------------------------------ 必须 root 的操作（触发点）

    /**
     * 必须 root 的操作统一入口（**用户/agent 触发的操作内部调用**）：
     * 1) state == GRANTED → 直接用缓存执行（不再弹）；
     * 2) state == UNKNOWN / DENIED → 先尝试一次 [ensure]（合并脚本，可能弹一次）；
     *    失败 → 返回 false（本次操作失败并提示，**不立即重试**）；
     * 3) 原本 GRANTED 但命令 su 失败（疑似被撤销）→ [invalidate] 恢复 UNKNOWN，返回 false，
     *    **不主动探测、不立即重试**；下次触发时才再试。
     */
    fun runAsRoot(ctx: Context, cmd: String, timeoutMs: Long = DEFAULT_SU_TIMEOUT_MS): Boolean {
        attach(ctx)
        val wasGranted = state(ctx) == State.GRANTED
        if (!wasGranted && !ensure(ctx)) {
            Log.w(TAG, "[root] root-only 操作未执行（UNKNOWN/DENIED，本次未授权）：${oneLine(cmd)}")
            return false
        }
        if (su(cmd, timeoutMs)) return true
        if (wasGranted) invalidate(ctx, "GRANTED 下操作失败，疑似 root 被撤销")
        else Log.w(TAG, "[root] root-only 操作失败（su 可用但命令失败）：${oneLine(cmd)}")
        return false
    }

    /** 同 [runAsRoot]，但返回 stdout（按退出码判成败：无输出的成功命令不会误判为失败）。 */
    fun runAsRootOut(ctx: Context, cmd: String, timeoutMs: Long = DEFAULT_SU_TIMEOUT_MS): String {
        attach(ctx)
        val wasGranted = state(ctx) == State.GRANTED
        if (!wasGranted && !ensure(ctx)) {
            Log.w(TAG, "[root] root-only 操作未执行（UNKNOWN/DENIED，本次未授权）：${oneLine(cmd)}")
            return ""
        }
        val r = suExec(cmd, timeoutMs)
        if (r.first == 0) return r.second
        if (wasGranted) invalidate(ctx, "GRANTED 下操作失败，疑似 root 被撤销")
        else Log.w(TAG, "[root] root-only 操作失败（su 可用但命令失败）：${oneLine(cmd)}")
        return r.second
    }

    // ------------------------------------------------------------------ 合并脚本

    /**
     * 无障碍静默启用命令（ensure 合并脚本与「按需申请」共用）。
     * 会**合并**已有服务列表，不覆盖系统/其它 App 的无障碍服务。
     */
    fun accessibilityGrantCmd(pkg: String): String {
        val acc = "$pkg/.DshAccessibilityService"
        return "cur=\$(settings get secure enabled_accessibility_services 2>/dev/null); " +
            "if printf '%s' \"\$cur\" | grep -qF '$acc'; then :; " +
            "elif [ -z \"\$cur\" ] || [ \"\$cur\" = null ]; then " +
            "settings put secure enabled_accessibility_services '$acc' 2>/dev/null; " +
            "else settings put secure enabled_accessibility_services \"\$cur:$acc\" 2>/dev/null; fi; " +
            "settings put secure accessibility_enabled 1 2>/dev/null"
    }

    /**
     * 把一次 root 初始化合并成**一个** shell 脚本（一次 `su -c`）。
     * 每条命令独立容错（`;` 串联 + `2>/dev/null`），最后 echo [MARKER]：
     * 有 marker = su 真的跑起来了（root 可用）；无 marker = su 被拒/不可用。
     */
    private fun buildEnsureScript(ctx: Context): String {
        val pkg = ctx.packageName
        val lines = mutableListOf<String>()

        // 1) 关 SELinux（尽力而为；部分设备无该策略时忽略错误）
        lines += "setenforce 0 2>/dev/null"
        // 2) 工作目录
        lines += "mkdir -p $DIR 2>/dev/null; chmod 777 $DIR 2>/dev/null"
        // 3) 存储权限（全版本旧模型）
        lines += "pm grant $pkg ${Manifest.permission.READ_EXTERNAL_STORAGE} 2>/dev/null"
        lines += "pm grant $pkg ${Manifest.permission.WRITE_EXTERNAL_STORAGE} 2>/dev/null"
        // 4) 全文件访问：仅 API 30+ 存在该 op（API 29 报 Unknown operation string）
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            lines += "appops set $pkg MANAGE_EXTERNAL_STORAGE allow 2>/dev/null"
        }
        // 5) 通知：仅 API 33+ 需要 POST_NOTIFICATIONS
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            lines += "pm grant $pkg ${Manifest.permission.POST_NOTIFICATIONS} 2>/dev/null"
            lines += "appops set $pkg POST_NOTIFICATION allow 2>/dev/null"
        }
        // 6) 悬浮窗（全版本 appops）
        lines += "appops set $pkg SYSTEM_ALERT_WINDOW allow 2>/dev/null"
        // 7) 电池白名单（防后台被清理，尽力而为）
        lines += "cmd deviceidle whitelist +$pkg 2>/dev/null"
        // 8) 无障碍：合并已有服务列表
        lines += accessibilityGrantCmd(pkg)
        // 9) 成功标记
        lines += "echo $MARKER"

        return lines.joinToString("; ")
    }

    // ------------------------------------------------------------------ 状态落盘

    private fun markGranted(ctx: Context, at: Long) {
        memoryState = State.GRANTED
        prefs(ctx).edit()
            .putString(KEY_STATE, V_GRANTED)
            .putBoolean(KEY_DONE, true)
            .putInt(KEY_SCHEMA, SCHEMA)
            .putLong(KEY_AT, at)
            .putLong(KEY_DENIED_AT, 0)
            .apply()
    }

    private fun markDenied(ctx: Context, at: Long) {
        memoryState = State.DENIED
        flowFailAt = SystemClock.elapsedRealtime()
        prefs(ctx).edit()
            .putString(KEY_STATE, V_DENIED)
            .putBoolean(KEY_DONE, false)
            .putInt(KEY_SCHEMA, SCHEMA)
            .putLong(KEY_AT, 0) // root.at 语义 = 上次**成功**时间
            .putLong(KEY_DENIED_AT, at)
            .putLong(KEY_FAILED_AT, at)
            .apply()
    }

    /** GRANTED 失效（疑似被撤销）→ UNKNOWN；下次触发时才再试。 */
    private fun markUnknown(ctx: Context) {
        memoryState = State.UNKNOWN
        flowFailAt = 0L
        prefs(ctx).edit()
            .putString(KEY_STATE, V_UNKNOWN)
            .putBoolean(KEY_DONE, false)
            .apply()
    }
}
