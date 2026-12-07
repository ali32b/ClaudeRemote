package com.clauderemote.app.data

import android.util.Base64
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * End-to-end transport for the public (https) path. Mirrors
 * `bridge/src/secure.mjs`: the pairing token is a pre-shared key, requests are
 * signed with an HKDF-derived HMAC key, and bodies travel as AES-256-GCM
 * envelopes. The tunnel edge never sees the token or the transcript.
 */
class Transport(private val token: String) {

    private val authKey = hkdf(token, "auth-v1")
    private val encKey = hkdf(token, "enc-v1")
    private val rdvKey = hkdf(token, "rdv-v1")
    private val random = SecureRandom()

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    private fun hkdf(token: String, info: String): ByteArray {
        val prk = hmac("claude-remote".toByteArray(Charsets.UTF_8), token.toByteArray(Charsets.UTF_8))
        return hmac(prk, info.toByteArray(Charsets.UTF_8) + byteArrayOf(1))
    }

    /** `v1.<unix-seconds>.<nonce>.<hmac-hex>` over ts, nonce, method and target. */
    fun authHeader(method: String, target: String): String {
        val ts = System.currentTimeMillis() / 1000
        val nonce = ByteArray(16).also(random::nextBytes).toHex()
        val signature = hmac(
            authKey,
            "$ts\n$nonce\n$method\n$target".toByteArray(Charsets.UTF_8),
        ).toHex()
        return "v1.$ts.$nonce.$signature"
    }

    fun seal(aad: String, plaintext: String): String {
        val nonce = ByteArray(12).also(random::nextBytes)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(encKey, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(nonce + ciphertext, Base64.NO_WRAP)
    }

    fun open(aad: String, envelope: String): String {
        val buffer = Base64.decode(envelope, Base64.NO_WRAP)
        require(buffer.size > 12 + 16) { "ciphertext too short" }
        val nonce = buffer.copyOfRange(0, 12)
        val ciphertext = buffer.copyOfRange(12, buffer.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(encKey, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    /**
     * Open the encrypted TXT value used for DuckDNS discovery. It uses its own
     * HKDF-derived key, base64url without padding, and a `v1.` prefix.
     */
    fun openRendezvous(aad: String, envelope: String): String {
        val raw = envelope.trim()
        require(raw.startsWith("v1.")) { "unsupported envelope version" }
        val buffer = java.util.Base64.getUrlDecoder().decode(raw.substring(3))
        require(buffer.size > 12 + 16) { "ciphertext too short" }
        val nonce = buffer.copyOfRange(0, 12)
        val ciphertext = buffer.copyOfRange(12, buffer.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(rdvKey, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    /**
     * Private ntfy.sh topic derived from the pairing token, matching
     * `deriveNtfyTopic` in `bridge/src/rendezvous.mjs`. It is never displayed
     * or stored; both ends derive it from the same secret.
     */
    fun ntfyTopic(): String {
        val key = hkdf(token, "rdv-topic-v1").copyOf(12)
        return "cr-" + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(key)
    }

    private fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it) }
}
