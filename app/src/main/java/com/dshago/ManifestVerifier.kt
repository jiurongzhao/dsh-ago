package com.dshago

import android.util.Base64
import java.security.KeyFactory
import java.security.PublicKey
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

/**
 * runtime 清单验签（P0-2）。
 *
 * 清单与 sha256 同源等于没有签名链：谁能改清单，谁就能改校验值。所以清单随发布
 * 一起用 ECDSA P-256 私钥签名，App 内置公钥、启动检查时验签，**失败即拒**。
 *
 * 签名对象是清单文件的**原始字节**（不是重新序列化的 JSON），避免 canonical JSON
 * 实现差异导致验签失败。签名文件是 manifest.json.sig（DER 签名的 base64）。
 */
object ManifestVerifier {

    // 公钥（X.509/SPKI，DER 的 base64）。私钥只在发布侧，见 scripts/sign-runtime-manifest.sh
    private const val PUBLIC_KEY_B64 = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEsWHDpOf1ZHfZWVIsEP8dMTaN8S/RNj9pyFPLp41lS+yXJ0DehG5PMPY6HM/5rJ47vEoi/4hZ3L9SkDn29uGEeA=="

    private val publicKey: PublicKey? by lazy {
        runCatching {
            val der = Base64.decode(PUBLIC_KEY_B64, Base64.DEFAULT)
            KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(der))
        }.getOrNull()
    }

    /** 校验清单原始字节；sigB64 是 manifest.json.sig 的内容。 */
    fun verify(manifest: ByteArray, sigB64: String): Boolean {
        val key = publicKey ?: return false
        val sig = runCatching { Base64.decode(sigB64.trim(), Base64.DEFAULT) }.getOrNull() ?: return false
        return runCatching {
            val verifier = Signature.getInstance("SHA256withECDSA")
            verifier.initVerify(key)
            verifier.update(manifest)
            verifier.verify(sig)
        }.getOrDefault(false)
    }
}
