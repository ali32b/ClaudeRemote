package com.clauderemote.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/**
 * The tiny side of the app that must answer an http(s) link before any key
 * exists: the QR pairing handshake. It shares the app's OkHttp pool with
 * [Net] but writes its own protocol on purpose — pairing is how the pairing
 * token is obtained, so it cannot require that token.
 *
 * Address safety lives here rather than at the call site: [redeem] only ever
 * POSTs to `/pair/redeem`, built from an [HttpUrl] rather than string
 * concatenation, so a crafted link cannot turn it into a request anywhere else.
 */
internal object PairNet {

    private val http = Net.probe
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    /** True when the address is one [Discovery.isPairOrigin] accepts. */
    private fun trusted(origin: String): Boolean = Discovery.isPairOrigin(origin)

    /**
     * Exchanges the ticket. The success body is the token in plain JSON; the
     * bridge never seals this one because at this point no key is shared yet.
     * Returns null on any failure, with no distinction — the caller shows one
     * friendly message and the user rescans a fresh code.
     */
    suspend fun redeem(origin: String, json: String): JSONObject? =
        withContext(Dispatchers.IO) {
            val url = pairUrl(origin, "pair", "redeem") ?: return@withContext null
            runCatching {
                val request = Request.Builder()
                    .url(url)
                    .post(json.toRequestBody(jsonMedia))
                    .build()
                http.newCall(request).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) return@withContext null
                    runCatching { JSONObject(text) }.getOrNull()
                }
            }.getOrNull()
        }

    /**
     * The URL for an address, rebuilt from an `HttpUrl` so the host check in
     * [Discovery.isPairOrigin] runs on exactly the bytes OkHttp will send — no
     * user-info tricks, no path or query carried over from the link.
     */
    private fun pairUrl(origin: String, vararg segments: String): okhttp3.HttpUrl? {
        if (!trusted(origin)) return null
        val parsed = origin.toHttpUrlOrNull() ?: return null
        if (!Discovery.isPairOrigin(parsed.toString())) return null
        val base = okhttp3.HttpUrl.Builder()
            .scheme(parsed.scheme)
            .host(parsed.host)
            .port(parsed.port)
        for (segment in segments) base.addPathSegment(segment)
        return base.build()
    }
}
