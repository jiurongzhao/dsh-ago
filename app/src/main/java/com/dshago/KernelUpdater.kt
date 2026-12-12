package com.dshago

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.StatFs
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale

/**
 * App 内「内核（Chromium / Cromite）更新」。
 *
 * 定位：内核是**独立于 runtime** 的组件（一个单独的浏览器 APK，包名以清单为准，
 * 本机实测为 org.cromite.cromite）。它不随 App 内 runtime 更新，也不随 APK 内资产变化；
 * 以前只能跑 `scripts/update-kernel.sh --apply`（root + 命令行），本类把它做成 App 内可点的流程。
 *
 * 触发规则（用户定调）：**只有用户点一下才更新**。本类没有任何后台/定时入口；
 * 唯一调用方是 [KernelActivity]（按钮或显式 intent）。`server/start.js` 的启动检查只写
 * update-check.json，不下载、不安装。
 *
 * 安全约束（与 RuntimeUpdater 一致）：
 *   - 清单必须给 64 位 sha256；校验不通过一律中止并删除下载分片；
 *   - 校验通过后**两条安装路径**（2026-12-10 起支持无 root）：
 *       1. root 可用（已缓存 GRANTED，或显式 `useRoot` 授权成功）→ `pm install -r --user 0` 静默安装；
 *       2. 无 root（默认）→ [KernelFileProvider] 的 `content://` URI + 系统安装器
 *          （`ACTION_VIEW`，兜底 `ACTION_INSTALL_PACKAGE`，带 `FLAG_GRANT_READ_URI_PERMISSION`），
 *          安装由用户在系统 UI 里确认（不再拒绝无 root）；
 *   - 未知来源未授权（API 26+ `canRequestPackageInstalls()==false`）→ 先跳
 *     `ACTION_MANAGE_UNKNOWN_APP_SOURCES`（带包名），用户回来自动继续；
 *   - 安装后校验已装 versionName 必须等于清单版本，否则报错（不静默成功）；
 *     静默路径在 [apply] 内查，系统安装器路径由 KernelActivity.onResume 调 [verifyUserInstall] 查；
 *   - 安装成功后记录内核包名，并预置「跳过首次运行」prefs（否则 ActivityView 会停在 Welcome 页）。
 *
 * 清单格式见 `kernel/manifest.json`（schema 1）：
 *   { schema, channel, version, package, url, size, sha256, mirrors[], minSdk, notes[] }
 */
object KernelUpdater {

    const val TAG = "dshago"

    private const val PREFS = "dshago"
    private const val KEY_MANIFEST_URL = "kernel.manifest.url"
    const val KEY_PKG = "kernel.browser.package"

    /** 强制走无 root（系统安装器）分支：`DSHAGO_FORCE_NO_ROOT=1` / `dshago.forceNoRoot=1` / prefs。
     *  prefs 由 KernelActivity 的 `--ez force_no_root true|false` 写入，用于真机走无 root 分支验证。 */
    private const val KEY_FORCE_NO_ROOT = "kernel.forceNoRoot"

    /** 系统安装器 MIME（APK）。 */
    const val APK_MIME = KernelFileProvider.APK_MIME

    /** FileProvider authority 后缀（清单注册值 = `${applicationId}.fileprovider`）。 */
    const val FILE_PROVIDER_SUFFIX = ".fileprovider"

    /** 需替换成你自己的仓库 raw 地址；未配置时 check 会明确报错（不会静默用错源）。 */
    const val DEFAULT_MANIFEST_URL =
        "https://gitee.com/REPLACE_ME/dsh-ago/raw/main/kernel/manifest.json"

    private const val MAX_SCHEMA = 1
    private const val BUF_SIZE = 256 * 1024
    private const val CONNECT_TIMEOUT_MS = 5_000
    private const val READ_TIMEOUT_MS = 5_000
    private const val DOWNLOAD_CONNECT_TIMEOUT_MS = 10_000
    private const val DOWNLOAD_READ_TIMEOUT_MS = 30_000

    data class Manifest(
        val schema: Int,
        val version: String,
        val pkg: String,
        val url: String,
        val size: Long,
        val sha256: String,
        val minSdk: Int,
        val notes: List<String>,
    )

    data class CheckResult(
        val ok: Boolean,
        val installed: String,
        val latest: String,
        val updateAvailable: Boolean,
        val manifest: Manifest?,
        val error: String?,
    )

    data class ApplyResult(
        val ok: Boolean,
        val version: String,
        val installed: String,
        val error: String?,
        val relaunchNeeded: Boolean,
        /** 安装改由用户在系统安装器里确认（无 root 路径）；[installerIntent] 必须由 Activity 启动。 */
        val needsUserInstall: Boolean = false,
        /** 交给 Activity 启动的 intent：系统安装器；[requiresUnknownSourcesPermission]=true 时是未知来源设置页。 */
        val installerIntent: Intent? = null,
        /** 已下载且 sha256 校验通过的 APK 绝对路径（onResume 校验 / 重开安装器用）。 */
        val apkPath: String? = null,
        /** true = 先要用户授权「安装未知应用」（API 26+ `canRequestPackageInstalls()` 为 false）。 */
        val requiresUnknownSourcesPermission: Boolean = false,
        /** 本次使用的清单（无 root 路径下 Activity 需要它做安装后校验）。 */
        val manifest: Manifest? = null,
    )

    // ---------------------------------------------------------------- 清单 URL / prefs

    fun manifestUrl(ctx: Context): String =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(KEY_MANIFEST_URL, DEFAULT_MANIFEST_URL)
            ?.takeIf { it.isNotBlank() } ?: DEFAULT_MANIFEST_URL

    fun setManifestUrl(ctx: Context, url: String) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_MANIFEST_URL, url.trim())
            .apply()
    }

    // ---------------------------------------------------------------- 已装内核

    /** 当前已装内核包名（prefs 覆盖 → 已知候选），找不到返回 null。 */
    fun installedPackage(ctx: Context): String? = ChromiumProvisioner.installedPackage(ctx)

    /** 已装内核的 versionName；未安装/读不到返回 null。 */
    fun installedVersion(ctx: Context, pkg: String?): String? {
        if (pkg.isNullOrBlank()) return null
        return try {
            val info = ctx.packageManager.getPackageInfo(pkg, 0)
            info.versionName
        } catch (t: Throwable) {
            null
        }
    }

    // ---------------------------------------------------------------- 无 root 降级（系统安装器）

    /** 是否被强制当成无 root（测试开关：env / system property / prefs，任一为 1/true 即生效）。 */
    fun forceNoRoot(ctx: Context): Boolean {
        val env = System.getenv("DSHAGO_FORCE_NO_ROOT")
        val prop = System.getProperty("dshago.forceNoRoot")
        return env == "1" || prop == "1" ||
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_FORCE_NO_ROOT, false)
    }

    /** 写入强制无 root 开关（KernelActivity 的 `--ez force_no_root true|false` 用它做真机走分支验证）。 */
    fun setForceNoRoot(ctx: Context, enabled: Boolean) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_FORCE_NO_ROOT, enabled)
            .apply()
    }

    /**
     * FileProvider authority：优先读清单里**真正注册**的值。
     * 手工构建链的 aapt2 不展开 `${applicationId}`（实测 dump 出来仍是字面量），
     * 所以这里查 ProviderInfo，查不到才回落 `packageName + ".fileprovider"`。
     */
    fun providerAuthority(ctx: Context): String {
        runCatching {
            val info = ctx.packageManager.getPackageInfo(
                ctx.packageName,
                PackageManager.GET_PROVIDERS or PackageManager.GET_META_DATA,
            )
            info.providers?.firstOrNull { it.name == KernelFileProvider::class.java.name }?.authority
        }.getOrNull()?.takeIf { it.isNotBlank() }?.let { return it }
        return ctx.packageName + FILE_PROVIDER_SUFFIX
    }

    /** 系统安装器是否可用：API 26+ 需要用户已允许本 App「安装未知应用」。 */
    fun canInstallPackages(ctx: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || ctx.packageManager.canRequestPackageInstalls()

    /** 「允许安装未知应用」设置页（带包名；用户回来自动继续安装）。 */
    fun unknownSourcesIntent(ctx: Context): Intent =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // 注意：ACTION_MANAGE_UNKNOWN_APP_SOURCES 定义在 android.provider.Settings，不在 Intent
            Intent(
                android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${ctx.packageName}"),
            )
        } else {
            Intent(android.provider.Settings.ACTION_SECURITY_SETTINGS)
        }

    /**
     * 无 root 安装 intent：FileProvider `content://` URI + `ACTION_VIEW`（APK MIME），
     * 带 `FLAG_GRANT_READ_URI_PERMISSION`；无安装器响应时兜底 `ACTION_INSTALL_PACKAGE`。
     *
     * 注意：返回的 intent 必须由 Activity（前台）`startActivity`；不要从后台服务直接启动。
     */
    fun installerIntent(ctx: Context, apk: File): Intent {
        val uri = KernelFileProvider.getUriForFile(ctx, providerAuthority(ctx), apk)
        val view = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, APK_MIME)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (ctx.packageManager.queryIntentActivities(view, 0).isNotEmpty()) return view
        Log.w(TAG, "[kernel] 无 Activity 响应 ACTION_VIEW($APK_MIME)，兜底 ACTION_INSTALL_PACKAGE")
        return Intent(Intent.ACTION_INSTALL_PACKAGE).apply {
            data = uri
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            putExtra(Intent.EXTRA_RETURN_RESULT, true)
        }
    }

    /**
     * 用户在系统安装器里装完回来（KernelActivity.onResume）调用：
     * 用 PackageManager 校验已装 versionName 必须等于清单版本；匹配才写 prefs + 预置 FRE。
     */
    fun verifyUserInstall(ctx: Context, m: Manifest, apkPath: String? = null): ApplyResult {
        val now = installedVersion(ctx, m.pkg) ?: ""
        if (versionCmp(now, m.version) != 0) {
            val err = if (now.isBlank()) {
                "尚未检测到已装的 ${m.pkg}（可能还没装完，或用户在安装器里取消了）"
            } else {
                "安装后版本不一致：期望 ${m.version}，实际 $now"
            }
            Log.i(TAG, "[kernel] user-install 校验未通过 pkg=${m.pkg} now=${now.ifBlank { "(none)" }}")
            return ApplyResult(false, m.version, now, err, false, manifest = m, apkPath = apkPath)
        }
        markInstalled(ctx, m)
        Log.i(TAG, "[kernel] user-install 校验通过：${m.pkg} ${now}（系统安装器路径）")
        return ApplyResult(true, m.version, now, null, true, manifest = m)
    }

    /** 记录内核包名 + 预置「跳过首次运行」（否则 ActivityView 会停在 Welcome 页）。 */
    private fun markInstalled(ctx: Context, m: Manifest) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_PKG, m.pkg)
            .apply()
        val seeded = ChromiumProvisioner.prepareSync(ctx)
        Log.i(TAG, "[kernel] 已记录内核包名 ${m.pkg}，FRE 预置=$seeded")
    }

    // ---------------------------------------------------------------- check

    fun check(ctx: Context, url: String = manifestUrl(ctx)): CheckResult {
        return try {
            val m = fetchManifest(url)
            val v = installedVersion(ctx, m.pkg)
            val available = v.isNullOrBlank() || versionCmp(v, m.version) < 0
            CheckResult(true, v ?: "", m.version, available, m, null)
        } catch (t: Throwable) {
            Log.w(TAG, "[kernel] check 失败：${t.message}")
            CheckResult(false, "", "", false, null, t.message ?: t.javaClass.simpleName)
        }
    }

    fun fetchManifest(url: String): Manifest {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = CONNECT_TIMEOUT_MS
            conn.readTimeout = READ_TIMEOUT_MS
            conn.instanceFollowRedirects = true
            conn.requestMethod = "GET"
            conn.setRequestProperty("Accept", "application/json")
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("清单拉取失败 HTTP $code（$url）")
            val text = conn.inputStream.bufferedReader().use { it.readText() }
            return parseManifest(text)
        } finally {
            runCatching { conn.disconnect() }
        }
    }

    internal fun parseManifest(text: String): Manifest {
        val o = JSONObject(text)
        val schema = o.optInt("schema", 0)
        if (schema !in 1..MAX_SCHEMA) throw IOException("清单 schema=$schema 不受支持（本版支持 1..$MAX_SCHEMA）")
        val version = o.optString("version").trim()
        if (version.isBlank()) throw IOException("清单缺 version")
        val pkg = o.optString("package").trim()
        if (pkg.isBlank()) throw IOException("清单缺 package")
        val url = o.optString("url").trim()
        if (!url.startsWith("http://") && !url.startsWith("https://")) throw IOException("清单 url 不是 http(s)：$url")
        val size = o.optLong("size", -1L)
        if (size <= 0L) throw IOException("清单缺 size（必须 > 0）")
        val sha = o.optString("sha256").trim().lowercase(Locale.US)
        // 安全底线：没有 sha256 就没有供应链校验，直接拒绝（与 RuntimeUpdater 同策略）
        if (sha.length != 64 || !sha.all { it in "0123456789abcdef" }) {
            throw IOException("清单 sha256 非法（必须是 64 位十六进制），拒绝更新")
        }
        val notes = mutableListOf<String>()
        o.optJSONArray("notes")?.let { arr ->
            for (i in 0 until arr.length()) {
                val s = arr.optString(i)
                if (s.isNotBlank()) notes.add(s)
            }
        }
        return Manifest(
            schema = schema,
            version = version,
            pkg = pkg,
            url = url,
            size = size,
            sha256 = sha,
            minSdk = o.optInt("minSdk", 29),
            notes = notes,
        )
    }

    // ---------------------------------------------------------------- apply

    /**
     * 执行内核更新（阻塞，必须后台线程）。manifest 为 null 时按 [manifestUrl] 自行拉取。
     *
     * 安装路径（2026-12-10 起支持无 root）：
     *   - root 可用（已缓存 GRANTED，或 [useRoot]=true 且这次 su 授权成功）→ 静默 `pm install -r --user 0`；
     *   - 无 root（默认）→ 下载 + sha256 校验后返回 `needsUserInstall=true` + [ApplyResult.installerIntent]
     *     （FileProvider content:// + 系统安装器），由 Activity 启动；安装后由 Activity onResume 校验版本；
     *   - 未知来源未授权 → `installerIntent` 是 `ACTION_MANAGE_UNKNOWN_APP_SOURCES`（带包名），
     *     `requiresUnknownSourcesPermission=true`，用户回来自动继续安装。
     *
     * @param force true 时即使已是最新也重装（用于验收/修复损坏安装）
     * @param useRoot true = 用户显式要求静默安装（会尝试一次 su 授权；失败则回落系统安装器）
     */
    fun apply(
        ctx: Context,
        onProgress: (stage: String, percent: Int) -> Unit = { _, _ -> },
        manifest: Manifest? = null,
        force: Boolean = false,
        useRoot: Boolean = false,
    ): ApplyResult {
        return try {
            val m = manifest ?: fetchManifest(manifestUrl(ctx))
            val current = installedVersion(ctx, m.pkg) ?: ""
            if (!force && current.isNotBlank() && versionCmp(current, m.version) >= 0) {
                onProgress("已是最新内核，无需更新", 100)
                return ApplyResult(true, m.version, current, null, false)
            }
            if (ctx.applicationInfo.targetSdkVersion >= 0 && m.minSdk > android.os.Build.VERSION.SDK_INT) {
                return ApplyResult(false, m.version, current, "清单要求 Android API ${m.minSdk}，本机 ${android.os.Build.VERSION.SDK_INT}", false)
            }

            // 磁盘预检：下载包 + 安装期双份 + 余量
            val free = StatFs(ctx.cacheDir.absolutePath).availableBytes
            val need = m.size * 2 + 256L * 1024 * 1024
            if (free < need) {
                return ApplyResult(
                    false, m.version, current,
                    "磁盘空间不足：需要约 ${humanSize(need)}，可用 ${humanSize(free)}", false,
                )
            }
            onProgress("磁盘预检通过（需要约 ${humanSize(need)}，可用 ${humanSize(free)}）", 3)

            // 下载 + 校验
            val apk = download(ctx, m, onProgress)

            // 安装路径决策：root 缓存命中 / 显式 useRoot 且 su 授权成功 → 静默；否则 → 系统安装器
            val forcedNoRoot = forceNoRoot(ctx)
            val rootCached = RootBootstrap.hasRootCached(ctx)
            val rootReady = !forcedNoRoot && (rootCached || (useRoot && RootBootstrap.ensure(ctx, force = true)))
            Log.i(TAG, "[kernel] 安装路径 root=$rootReady（forceNoRoot=$forcedNoRoot useRoot=$useRoot rootCached=$rootCached）")

            if (!rootReady) {
                // 无 root：FileProvider content:// + 系统安装器（不再拒绝无 root）
                // 注：progress/stage 文案会显示在 KernelActivity 上，故只说「系统安装器」；细节写 logcat
                onProgress("正在准备系统安装器…", 86)
                if (!canInstallPackages(ctx)) {
                    Log.i(TAG, "[kernel] 未知来源未授权（API ${Build.VERSION.SDK_INT}）→ 跳 ACTION_MANAGE_UNKNOWN_APP_SOURCES")
                    return ApplyResult(
                        false, m.version, current,
                        "已下载并校验内核包，但需要先允许本 App「安装未知应用」；已打开该设置，回来自动继续安装",
                        false,
                        needsUserInstall = true,
                        installerIntent = unknownSourcesIntent(ctx),
                        apkPath = apk.absolutePath,
                        requiresUnknownSourcesPermission = true,
                        manifest = m,
                    )
                }
                return ApplyResult(
                    false, m.version, current,
                    "已下载并 sha256 校验通过（${humanSize(m.size)}），请在弹出的系统安装器里确认安装；装完回到本页会自动校验版本",
                    false,
                    needsUserInstall = true,
                    installerIntent = installerIntent(ctx, apk),
                    apkPath = apk.absolutePath,
                    manifest = m,
                )
            }

            // 静默安装（root）
            onProgress("正在静默安装…", 86)
            Log.i(TAG, "[kernel] 静默安装（root 缓存命中）：pm install -r --user 0 '${apk.absolutePath}'")
            val out = RootBootstrap.runAsRootOut(ctx, "pm install -r --user 0 '${apk.absolutePath}' 2>&1", 180_000L)
            if (!out.contains("Success")) {
                return ApplyResult(
                    false, m.version, current, "pm install 未返回 Success：${out.takeLast(600)}", false, manifest = m,
                )
            }

            // 安装后校验版本（PackageManager 缓存有时滞后，再兜底 dumpsys）
            onProgress("安装完成，正在校验已装版本…", 95)
            var now = installedVersion(ctx, m.pkg) ?: ""
            if (versionCmp(now, m.version) != 0) {
                val dumped = RootBootstrap.runAsRootOut(ctx, "dumpsys package '${m.pkg}' 2>/dev/null | grep -m1 versionName")
                val v = dumped.substringAfter("versionName=", "").trim()
                if (v.isNotBlank()) now = v
            }
            if (versionCmp(now, m.version) != 0) {
                return ApplyResult(
                    false, m.version, now,
                    "安装后版本不一致：期望 ${m.version}，实际 ${now.ifBlank { "（未检测到）" }}", false, manifest = m,
                )
            }

            markInstalled(ctx, m)

            onProgress("内核已更新到 ${m.version}；重新打开 App 生效", 100)
            ApplyResult(true, m.version, now, null, true, manifest = m)
        } catch (t: Throwable) {
            Log.w(TAG, "[kernel] apply 失败：${t.message}")
            onProgress("更新失败：${t.message}", 100)
            ApplyResult(false, manifest?.version ?: "", "", t.message ?: t.javaClass.simpleName, false)
        }
    }

    // ---------------------------------------------------------------- 下载 / 校验

    /**
     * 下载 APK 到 cacheDir/kernel/，支持 Range 断点续传；下载完做 size + sha256 校验。
     * 已存在且校验通过的成品直接复用（避免重复下 300MB）。
     */
    private fun download(
        ctx: Context,
        m: Manifest,
        onProgress: (String, Int) -> Unit,
    ): File {
        val dir = File(ctx.cacheDir, "kernel")
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("无法创建下载目录 ${dir.absolutePath}")
        val safeVer = m.version.replace(Regex("[^A-Za-z0-9._-]"), "_")
        val dest = File(dir, "${m.pkg}-$safeVer.apk")
        val part = File(dir, "${dest.name}.part")

        if (dest.isFile && dest.length() == m.size) {
            onProgress("发现已下载的内核包，正在校验 sha256…", 70)
            if (sha256(dest) == m.sha256) {
                onProgress("已下载的包校验通过，跳过下载", 80)
                return dest
            }
            Log.w(TAG, "[kernel] 已有 APK sha256 不匹配，删除重下")
            dest.delete()
        }

        var have = if (part.isFile) part.length() else 0L
        if (have > m.size) {
            part.delete()
            have = 0L
        }
        if (have == m.size) {
            onProgress("发现完整分片，直接校验", 70)
        } else {
            if (have > 0L) onProgress("发现未完成分片（${humanSize(have)}），尝试断点续传…", 6)
            onProgress("正在下载内核 ${humanSize(m.size)}…", 6)

            val conn = URL(m.url).openConnection() as HttpURLConnection
            try {
                conn.connectTimeout = DOWNLOAD_CONNECT_TIMEOUT_MS
                conn.readTimeout = DOWNLOAD_READ_TIMEOUT_MS
                conn.instanceFollowRedirects = true
                conn.requestMethod = "GET"
                conn.setRequestProperty("Accept-Encoding", "identity")
                if (have > 0L) conn.setRequestProperty("Range", "bytes=$have-")
                val code = conn.responseCode
                val append = when {
                    code == HttpURLConnection.HTTP_PARTIAL -> true
                    code == HttpURLConnection.HTTP_OK -> {
                        if (have > 0L) {
                            have = 0L
                            part.delete()
                        }
                        false
                    }
                    code == 416 -> {
                        part.delete()
                        throw IOException("服务器拒绝断点续传（HTTP 416），已丢弃残缺分片，请重试")
                    }
                    code in 200..299 -> false
                    else -> throw IOException("下载失败 HTTP $code（${m.url}）")
                }
                RandomAccessFile(part, "rw").use { raf ->
                    if (!append) raf.setLength(0L)
                    raf.seek(have)
                    var written = have
                    var lastPct = -1
                    val buf = ByteArray(BUF_SIZE)
                    conn.inputStream.use { input ->
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            raf.write(buf, 0, n)
                            written += n
                            val pct = (written * 100 / m.size).toInt().coerceIn(0, 100)
                            if (pct != lastPct) {
                                lastPct = pct
                                onProgress(
                                    "正在下载内核 $pct%（${humanSize(written)} / ${humanSize(m.size)}）",
                                    6 + pct * 62 / 100,
                                )
                            }
                        }
                    }
                    raf.fd.sync()
                }
            } finally {
                runCatching { conn.disconnect() }
            }
        }

        if (part.length() != m.size) {
            throw IOException("下载体积不符：实际 ${part.length()} / 清单 ${m.size}（保留分片，可重试续传）")
        }
        onProgress("正在校验 sha256…", 72)
        val sha = sha256(part)
        if (!sha.equals(m.sha256, ignoreCase = true)) {
            part.delete()
            throw IOException("sha256 不一致：实际 $sha / 清单 ${m.sha256}（已删除损坏分片）")
        }
        if (dest.exists()) dest.delete()
        if (!part.renameTo(dest)) {
            // 极端情况下 rename 失败：复制后删除
            part.copyTo(dest, overwrite = true)
            part.delete()
        }
        onProgress("下载 + 校验完成（${humanSize(m.size)}）", 80)
        return dest
    }

    internal fun sha256(f: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(f).use { input ->
            val buf = ByteArray(BUF_SIZE)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        val d = md.digest()
        val sb = StringBuilder(d.size * 2)
        for (b in d) {
            val v = b.toInt() and 0xFF
            sb.append(HEX[v ushr 4]).append(HEX[v and 0x0F])
        }
        return sb.toString()
    }

    private val HEX = "0123456789abcdef".toCharArray()

    internal fun humanSize(bytes: Long): String = when {
        bytes >= 1L shl 30 -> String.format(Locale.US, "%.2f GB", bytes.toDouble() / (1L shl 30))
        bytes >= 1L shl 20 -> String.format(Locale.US, "%.1f MB", bytes.toDouble() / (1L shl 20))
        bytes >= 1L shl 10 -> String.format(Locale.US, "%.1f KB", bytes.toDouble() / (1L shl 10))
        else -> "$bytes B"
    }

    // ---------------------------------------------------------------- 版本比较

    /** 语义化近似比较：按非字母数字切段，数字段按数值比。返回 -1/0/1。 */
    internal fun versionCmp(a: String?, b: String?): Int {
        val pa = splitVersion(a)
        val pb = splitVersion(b)
        val n = maxOf(pa.size, pb.size)
        for (i in 0 until n) {
            val x = pa.getOrNull(i)
            val y = pb.getOrNull(i)
            // 预发布段必须比同版本正式版小：1.2.3-alpha < 1.2.3。
            // 原先 x==null 一律判 -1，会把 1.2.3-alpha 当成比 1.2.3 新。
            if (x == null) return if (hasPrerelease(pb, i)) 1 else -1
            if (y == null) return if (hasPrerelease(pa, i)) -1 else 1
            val nx = x.all { it.isDigit() }
            val ny = y.all { it.isDigit() }
            val r = if (nx && ny) {
                x.toLong().compareTo(y.toLong())
            } else {
                x.compareTo(y)
            }
            if (r != 0) return if (r < 0) -1 else 1
        }
        return 0
    }

    private fun splitVersion(v: String?): List<String> =
        (v ?: "").split(Regex("[^0-9A-Za-z]+")).filter { it.isNotBlank() }

    /** from 之后是否还有非纯数字段（即预发布标记，如 alpha/beta/rc）。 */
    private fun hasPrerelease(parts: List<String>, from: Int): Boolean =
        parts.drop(from).any { p -> p.any { !it.isDigit() } }
}
