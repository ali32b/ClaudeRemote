package com.clauderemote.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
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

class BridgeClient(baseUrl: String, private val token: String) {

    private val root = baseUrl.trim().trimEnd('/')
    private val http = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private fun request(path: String): Request.Builder =
        Request.Builder().url("$root$path").header("Authorization", "Bearer $token")

    suspend fun ping(): Boolean = withContext(Dispatchers.IO) {
        runCatching {
            http.newCall(request("/api/health").get().build()).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }

    suspend fun sessions(): List<Session> = withContext(Dispatchers.IO) {
        http.newCall(request("/api/sessions").get().build()).execute().use { resp ->
            if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
            val arr = JSONObject(resp.body?.string() ?: "{}").optJSONArray("sessions") ?: JSONArray()
            buildList {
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
    }

    data class TranscriptPage(val entries: List<TranscriptEntry>, val nextOffset: Long)

    suspend fun transcript(sessionId: String, offset: Long): TranscriptPage = withContext(Dispatchers.IO) {
        http.newCall(
            request("/api/sessions/$sessionId/transcript?offset=$offset&limit=300").get().build()
        ).execute().use { resp ->
            if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
            val o = JSONObject(resp.body?.string() ?: "{}")
            val arr = o.optJSONArray("entries") ?: JSONArray()
            val list = buildList {
                for (i in 0 until arr.length()) {
                    val e = arr.optJSONObject(i) ?: continue
                    val text = e.optString("text")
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
                        if (text.isNotBlank()) listOf(TranscriptBlock("text", null, text)) else emptyList()
                    }
                    add(
                        TranscriptEntry(
                            uuid = e.optString("uuid"),
                            role = e.optString("role", "assistant"),
                            text = text,
                            blocks = blocks,
                            ts = e.optString("ts").ifBlank { null },
                            isMeta = e.optBoolean("isMeta"),
                        )
                    )
                }
            }
            TranscriptPage(list, o.optLong("nextOffset"))
        }
    }

    suspend fun send(sessionId: String, text: String): Unit = withContext(Dispatchers.IO) {
        val payload = JSONObject().put("text", text).toString().toRequestBody(jsonMedia)
        http.newCall(request("/api/sessions/$sessionId/message").post(payload).build()).execute()
            .use { resp ->
                if (!resp.isSuccessful) {
                    val detail = resp.body?.string()?.let { body ->
                        runCatching { JSONObject(body).optString("error") }.getOrNull()
                    }
                    throw IllegalStateException(detail?.takeIf { it.isNotBlank() } ?: "HTTP ${resp.code}")
                }
            }
    }
}
