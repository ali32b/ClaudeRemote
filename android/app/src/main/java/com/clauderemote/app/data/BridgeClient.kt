package com.clauderemote.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class Session(
    val sessionId: String,
    val name: String,
    val cwd: String,
    val status: String,
    val kind: String,
    val startedAt: Long,
)

data class TranscriptBlock(
    val type: String,
    val name: String?,
    val text: String,
)

data class TranscriptEntry(
    val uuid: String,
    val role: String,
    val text: String,
    val blocks: List<TranscriptBlock>,
    val ts: String?,
    val isMeta: Boolean,
)

enum class ProbeResult { Ok, Unauthorized, Unreachable }

class BridgeClient(baseUrl: String, private val token: String) {

    private val root = baseUrl.trim().trimEnd('/')
    private val http = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    // Candidate probes fail fast: several LAN and tunnel addresses may be
    // tried in a row while the app is looking for the bridge.
    private val probeHttp = OkHttpClient.Builder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(4, TimeUnit.SECONDS)
        .build()
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    /**
     * The token is a pre-shared key: every authenticated request is HMAC-signed
     * and its body sealed with AES-256-GCM, on the LAN as well as through the
     * tunnel. A bridge started with --tunnel refuses plain bearer auth even on
     * the LAN, so signing everywhere keeps one client for both paths.
     */
    private val transport = Transport(token)

    private suspend fun call(method: String, path: String, bodyJson: String? = null): String =
        withContext(Dispatchers.IO) {
            val aad = "$method $path"
            val builder = Request.Builder()
                .url("$root$path")
                .header("X-CR-Enc", "v1")
                .header("X-CR-Auth", transport.authHeader(method, path))
            val body: RequestBody? = bodyJson?.let { json ->
                JSONObject().put("enc", transport.seal(aad, json)).toString()
                    .toRequestBody(jsonMedia)
            }
            builder.method(method, body)
            http.newCall(builder.build()).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                val text = decryptIfNeeded(raw, aad)
                if (!resp.isSuccessful) {
                    val detail = runCatching { JSONObject(text).optString("error") }.getOrNull()
                    throw IllegalStateException(detail?.takeIf { it.isNotBlank() } ?: "HTTP ${resp.code}")
                }
                text
            }
        }

    private fun decryptIfNeeded(raw: String, aad: String): String {
        if (raw.isBlank()) return raw
        val envelope = runCatching { JSONObject(raw) }.getOrNull() ?: return raw
        val enc = envelope.optString("enc")
        if (enc.isBlank()) return raw
        return transport.open(aad, enc)
    }

    /**
     * Cheap authenticated check used to choose between LAN and tunnel
     * candidates. It proves the endpoint answers and accepts the token, so a
     * stale address or another device on the network is rejected.
     */
    suspend fun probe(): ProbeResult = withContext(Dispatchers.IO) {
        runCatching {
            val request = Request.Builder()
                .url("$root/api/ping")
                .header("X-CR-Auth", transport.authHeader("GET", "/api/ping"))
                .get()
                .build()
            probeHttp.newCall(request).execute().use { resp ->
                when {
                    resp.isSuccessful -> ProbeResult.Ok
                    resp.code == 401 -> ProbeResult.Unauthorized
                    else -> ProbeResult.Unreachable
                }
            }
        }.getOrDefault(ProbeResult.Unreachable)
    }

    suspend fun sessions(): List<Session> {
        val text = call("GET", "/api/sessions")
        val arr = JSONObject(text).optJSONArray("sessions") ?: JSONArray()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(
                    Session(
                        sessionId = o.optString("sessionId"),
                        name = o.optString("name").ifBlank { "Untitled session" },
                        cwd = o.optString("cwd"),
                        status = o.optString("status", "idle"),
                        kind = o.optString("kind"),
                        startedAt = o.optLong("startedAt"),
                    )
                )
            }
        }
    }

    data class TranscriptPage(val entries: List<TranscriptEntry>, val nextOffset: Long)

    suspend fun transcript(sessionId: String, offset: Long): TranscriptPage {
        val text = call("GET", "/api/sessions/$sessionId/transcript?offset=$offset&limit=300")
        val o = JSONObject(text)
        val arr = o.optJSONArray("entries") ?: JSONArray()
        val entries = buildList {
            for (i in 0 until arr.length()) {
                val e = arr.optJSONObject(i) ?: continue
                val flat = e.optString("text")
                val blocksArr = e.optJSONArray("blocks")
                val blocks = buildList {
                    if (blocksArr != null) {
                        for (j in 0 until blocksArr.length()) {
                            val b = blocksArr.optJSONObject(j) ?: continue
                            val type = b.optString("type")
                            if (type.isBlank()) continue
                            add(
                                TranscriptBlock(
                                    type = type,
                                    name = b.optString("name").ifBlank { null },
                                    text = b.optString("text"),
                                )
                            )
                        }
                    }
                }.ifEmpty {
                    if (flat.isNotBlank()) listOf(TranscriptBlock("text", null, flat)) else emptyList()
                }
                add(
                    TranscriptEntry(
                        uuid = e.optString("uuid"),
                        role = e.optString("role", "assistant"),
                        text = flat,
                        blocks = blocks,
                        ts = e.optString("ts").ifBlank { null },
                        isMeta = e.optBoolean("isMeta"),
                    )
                )
            }
        }
        return TranscriptPage(entries, o.optLong("nextOffset"))
    }

    suspend fun send(sessionId: String, text: String) {
        call(
            "POST",
            "/api/sessions/$sessionId/message",
            JSONObject().put("text", text).toString(),
        )
    }
}
