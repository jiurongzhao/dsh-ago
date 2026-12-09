package com.dshago

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.content.pm.ProviderInfo
import android.content.res.XmlResourceParser
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException
import java.util.Locale
import org.xmlpull.v1.XmlPullParser

/**
 * 极简 FileProvider（**本工程手工构建链没有 androidx**，`androidx.core.content.FileProvider` 不可用）。
 *
 * 用途只有一个：无 root 安装内核 APK 时把 `file://` 换成 `content://`。
 * API 24+ 给系统安装器传 `file://` 会抛 FileUriExposedException，所以必须
 * ContentProvider + `FLAG_GRANT_READ_URI_PERMISSION`。
 *
 * 与 androidx FileProvider 对齐的语义：
 *   - authority 由清单注册（`AndroidManifest.xml`：`com.dshago.fileprovider`，exported=false、
 *     grantUriPermissions=true）；运行时 authority 由 [KernelUpdater.providerAuthority] 从
 *     ProviderInfo 读真实值（手工 aapt2 不展开 `${applicationId}`，见 control/kernel-noroot-report.md）；
 *   - 可访问路径来自 provider meta-data `android.support.FILE_PROVIDER_PATHS` 指向的
 *     `@xml/file_paths`（支持 cache-path / files-path / external-path / external-files-path /
 *     external-cache-path，与 androidx 同名同义）；
 *   - URI 形态 `content://<authority>/<pathName>/<相对路径>`，每一段 `Uri.encode`；
 *   - 只读：`openFile` 仅接受 `mode="r"`；路径必须落在声明的根目录内
 *     （canonical 前缀校验，防 `..` 越界）。
 *
 * 故意不做：不实现 insert/update/delete（抛 UnsupportedOperationException），不提供写能力。
 */
class KernelFileProvider : ContentProvider() {

    /** file_paths.xml 声明的一个根目录：URI 的第一段 = [name]，[dir] 是它对应的绝对目录。 */
    private data class Root(val name: String, val dir: File)

    /** onCreate 时解析一次的根目录表（进程内缓存）。 */
    @Volatile
    private var roots: List<Root>? = null

    override fun onCreate(): Boolean {
        val ctx = context ?: return false
        val loaded = runCatching { loadRoots(ctx, null) }.getOrElse {
            Log.w(TAG, "[kernel] FileProvider 解析 file_paths.xml 失败：${it.message}")
            emptyList()
        }
        roots = loaded
        if (loaded.isEmpty()) {
            Log.w(TAG, "[kernel] FileProvider 未解析到任何路径（检查 AndroidManifest provider meta-data 与 res/xml/file_paths.xml）")
        } else {
            Log.i(TAG, "[kernel] KernelFileProvider 就绪：" + loaded.joinToString { "${it.name}=${it.dir.absolutePath}" })
        }
        return true
    }

    // ---------------------------------------------------------------- ContentProvider 实现

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        // 只读提供：系统安装器只需要读
        if (mode != "r") throw FileNotFoundException("KernelFileProvider 只支持只读（mode=$mode）")
        val f = resolve(uri)
        if (!f.isFile) throw FileNotFoundException("不是文件：${f.absolutePath}")
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor {
        val f = resolve(uri)
        val cols = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        val cursor = MatrixCursor(cols, 1)
        val row = cursor.newRow()
        for (col in cols) {
            when (col) {
                OpenableColumns.DISPLAY_NAME -> row.add(f.name)
                OpenableColumns.SIZE -> row.add(f.length())
                else -> row.add(null)
            }
        }
        return cursor
    }

    override fun getType(uri: Uri): String? {
        val f = runCatching { resolve(uri) }.getOrNull() ?: return null
        val ext = f.extension.lowercase(Locale.US)
        if (ext == "apk") return APK_MIME
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? =
        throw UnsupportedOperationException("KernelFileProvider 不支持写入")

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int =
        throw UnsupportedOperationException("KernelFileProvider 不支持删除")

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?,
    ): Int = throw UnsupportedOperationException("KernelFileProvider 不支持更新")

    /** 把 content:// URI 还原成 File，并做 canonical 越界校验。 */
    private fun resolve(uri: Uri): File {
        val ctx = context ?: throw FileNotFoundException("KernelFileProvider 未初始化")
        val table = roots?.takeIf { it.isNotEmpty() }
            ?: loadRoots(ctx, uri.authority).also { roots = it }
        val segments = uri.pathSegments
        if (segments.isEmpty()) throw FileNotFoundException("URI 缺路径段：$uri")
        val root = table.firstOrNull { it.name == segments[0] }
            ?: throw FileNotFoundException("未知的文件根目录：${segments[0]}（$uri）")
        var f = root.dir
        for (i in 1 until segments.size) f = File(f, segments[i])
        val canonical = f.canonicalFile
        val rootCanonical = root.dir.canonicalFile
        if (canonical.path != rootCanonical.path &&
            !canonical.path.startsWith(rootCanonical.path + File.separator)
        ) {
            throw SecurityException("URI 越界（不在声明的路径内）：$uri")
        }
        return canonical
    }

    companion object {

        private const val TAG = "dshago"

        /** 与 androidx FileProvider 相同的 meta-data key（将来换成 androidx 时无需改清单）。 */
        const val META_PATHS = "android.support.FILE_PROVIDER_PATHS"

        const val APK_MIME = "application/vnd.android.package-archive"

        /**
         * 与 `androidx.core.content.FileProvider.getUriForFile` 等价的静态入口。
         *
         * @throws IllegalArgumentException 文件不存在，或不在 `@xml/file_paths` 声明的路径内
         */
        @JvmStatic
        fun getUriForFile(ctx: Context, authority: String, file: File): Uri {
            val canonical = file.canonicalFile
            if (!canonical.isFile) throw IllegalArgumentException("不是已存在的文件：${file.absolutePath}")
            val table = loadRoots(ctx, authority)
            if (table.isEmpty()) {
                throw IllegalArgumentException("FileProvider 未注册任何可用路径（检查 AndroidManifest.xml 的 provider 与 res/xml/file_paths.xml）")
            }
            for (root in table) {
                val rootCanonical = root.dir.canonicalFile
                if (canonical.path != rootCanonical.path &&
                    !canonical.path.startsWith(rootCanonical.path + File.separator)
                ) {
                    continue
                }
                val relative = canonical.path.substring(rootCanonical.path.length).trimStart(File.separatorChar)
                val sb = StringBuilder("content://").append(authority).append('/').append(root.name)
                for (seg in relative.split(File.separatorChar)) {
                    if (seg.isEmpty()) continue
                    sb.append('/').append(Uri.encode(seg))
                }
                return Uri.parse(sb.toString())
            }
            throw IllegalArgumentException(
                "文件不在 FileProvider 允许的路径内（检查 res/xml/file_paths.xml）：${file.absolutePath}",
            )
        }

        /** 查注册信息（优先按 authority，其次按类名）。 */
        private fun providerInfo(ctx: Context, authority: String?): ProviderInfo? {
            val pm = ctx.packageManager
            if (!authority.isNullOrBlank()) {
                runCatching { pm.resolveContentProvider(authority, PackageManager.GET_META_DATA) }
                    .getOrNull()?.let { return it }
            }
            return runCatching {
                pm.getPackageInfo(
                    ctx.packageName,
                    PackageManager.GET_PROVIDERS or PackageManager.GET_META_DATA,
                ).providers?.firstOrNull { it.name == KernelFileProvider::class.java.name }
            }.getOrNull()
        }

        /** 从 meta-data 指向的 `@xml/file_paths` 解析根目录（与 androidx 同一套标签名）。 */
        private fun loadRoots(ctx: Context, authority: String?): List<Root> {
            val info = providerInfo(ctx, authority)
            if (info == null) {
                Log.w(TAG, "[kernel] 未找到 KernelFileProvider 注册（authority=${authority ?: "(按类名查找)"}）")
                return emptyList()
            }
            val resid = info.metaData?.getInt(META_PATHS, 0) ?: 0
            if (resid == 0) {
                Log.w(TAG, "[kernel] provider 缺 meta-data $META_PATHS（@xml/file_paths）")
                return emptyList()
            }
            val parser: XmlResourceParser = ctx.resources.getXml(resid)
            val out = mutableListOf<Root>()
            try {
                var event = parser.eventType
                while (event != XmlPullParser.END_DOCUMENT) {
                    if (event == XmlPullParser.START_TAG) {
                        var name: String? = null
                        var path: String? = null
                        for (i in 0 until parser.attributeCount) {
                            when (parser.getAttributeName(i)) {
                                "name" -> name = parser.getAttributeValue(i)
                                "path" -> path = parser.getAttributeValue(i)
                            }
                        }
                        val dir = rootDirFor(ctx, parser.name, path.orEmpty())
                        if (dir != null && !name.isNullOrBlank()) out.add(Root(name, dir))
                    }
                    event = parser.next()
                }
            } finally {
                runCatching { parser.close() }
            }
            return out
        }

        private fun rootDirFor(ctx: Context, tag: String, sub: String): File? = when (tag) {
            "cache-path" -> File(ctx.cacheDir, sub)
            "files-path" -> File(ctx.filesDir, sub)
            "external-path" -> File(Environment.getExternalStorageDirectory(), sub)
            "external-files-path" -> ctx.getExternalFilesDir(null)?.let { File(it, sub) }
            "external-cache-path" -> ctx.externalCacheDir?.let { File(it, sub) }
            else -> null
        }
    }
}
