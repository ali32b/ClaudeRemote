package com.clauderemote.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/**
 * Finds the current quick-tunnel URL through a DuckDNS TXT record.
 *
 * The bridge publishes an AES-256-GCM envelope encrypted with a key derived
 * from the pairing token. DNS is only a bulletin board: a forged or stale
 * record fails authentication, and the URL is never used unless it is a
 * Cloudflare tunnel host.
 */
object Discovery {

    private val http = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()

    private val resolvers = listOf(
        "https://dns.google/resolve",
        "https://cloudflare-dns.com/dns-query",
    )

    private const val NTFY_BASE = "https://ntfy.sh"

    /** Accepts `cr-ali` or `cr-ali.duckdns.org`; returns the full name or null. */
    fun normalizeName(input: String): String? {
        var name = input.trim().lowercase()
        if (name.isBlank()) return null
        name = name.removePrefix("https://").removePrefix("http://")
        name = name.substringBefore('/')
        if (name.endsWith(".duckdns.org")) name = name.dropLast(".duckdns.org".length)
        if (!Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$").matches(name)) return null
        return "$name.duckdns.org"
    }

    suspend fun resolve(token: String, nameInput: String): String = withContext(Dispatchers.IO) {
        val host = normalizeName(nameInput) ?: throw IllegalArgumentException("Invalid DuckDNS name")
        val aad = "rdv-v1|$host"
        val transport = Transport(token)
        var lastError: Exception? = null

        for (resolver in resolvers) {
            try {
                for (record in txtRecords(resolver, host)) {
                    val url = runCatching { transport.openRendezvous(aad, record) }.getOrNull()
                        ?: continue
                    if (isTunnelUrl(url)) return@withContext url
                }
                lastError = IllegalStateException("No current tunnel URL is published for $host")
            } catch (e: Exception) {
                lastError = e
            }
        }
        throw lastError ?: IllegalStateException("Could not look up $host")
    }

    /**
     * The bridge also publishes the URL to a private ntfy.sh topic derived
     * from the pairing token. This needs no account; the free server keeps
     * messages for about 12 hours and the bridge refreshes every 6 hours.
     * Entries are authenticated with the same GCM envelope as DuckDNS, so
     * junk on the topic is ignored.
     */
    suspend fun resolveNtfy(token: String): String = withContext(Dispatchers.IO) {
        val transport = Transport(token)
        val topic = transport.ntfyTopic()
        val aad = "rdv-v1|ntfy|$topic"
        val request = Request.Builder()
            .url("$NTFY_BASE/$topic/raw?poll=1&since=all")
            .header("Accept", "text/plain")
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) error("ntfy lookup failed (HTTP ${response.code})")
            val lines = response.body?.string().orEmpty()
                .lineSequence()
                .map { it.trim() }
                .filter { it.startsWith("v1.") }
                .toList()
            // The newest cached message is last; older ones may be stale.
            for (line in lines.asReversed()) {
                val url = runCatching { transport.openRendezvous(aad, line) }.getOrNull()
                    ?: continue
                if (isTunnelUrl(url)) return@withContext url
            }
        }
        throw IllegalStateException("No current tunnel URL is published on ntfy.sh")
    }

    private fun txtRecords(resolver: String, host: String): List<String> {
        val url = "$resolver?name=${URLEncoder.encode(host, "UTF-8")}&type=TXT"
        val request = Request.Builder()
            .url(url)
            .header("Accept", "application/dns-json")
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) error("DNS lookup failed (HTTP ${response.code})")
            val json = JSONObject(response.body?.string().orEmpty())
            val answers = json.optJSONArray("Answer") ?: return emptyList()
            val records = ArrayList<String>()
            for (i in 0 until answers.length()) {
                val answer = answers.optJSONObject(i) ?: continue
                if (answer.optInt("type", -1) != 16) continue
                records += unquote(answer.optString("data"))
            }
            return records
        }
    }

    /** DoH may return `"part1" "part2"`; join the quoted parts. */
    private fun unquote(data: String): String {
        if (!data.contains('"')) return data.trim()
        return data.split('"')
            .filterIndexed { index, _ -> index % 2 == 1 }
            .joinToString("")
    }

    private fun isTunnelUrl(url: String): Boolean {
        val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return false
        return uri.scheme.equals("https", ignoreCase = true) &&
            uri.userInfo == null &&
            uri.host?.lowercase()?.endsWith(".trycloudflare.com") == true
    }
}
