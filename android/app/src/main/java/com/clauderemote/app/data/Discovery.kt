package com.clauderemote.app.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Finds the bridge through the encrypted rendezvous record.
 *
 * The bridge publishes `{v, ts, url, lan}` sealed with a key derived from the
 * pairing token, at a DuckDNS TXT record and/or a private ntfy.sh topic. DNS
 * and ntfy are only bulletin boards: a forged or stale record fails
 * authentication, and nothing is used unless it decrypts and carries a
 * public tunnel host (`url`) or a private LAN address (`lan`).
 */
object Discovery {

    /**
     * One published payload. `lan` is the direct path at home, `url` the
     * tunnel for everywhere else, `ts` picks the newest record when a cache
     * still serves an older one.
     */
    data class Rendezvous(
        val url: String,
        val lan: List<String>,
        val ts: Long,
    )

    private val http = Net.discovery

    // Cloudflare first: on the networks this app targets, dns.google is often
    // unreachable while Cloudflare's DoH endpoint works.
    private val resolvers = listOf(
        "https://cloudflare-dns.com/dns-query",
        "https://dns.google/resolve",
    )

    private const val NTFY_BASE = "https://ntfy.sh"

    /** Accepts `my-claude` or `my-claude.duckdns.org`; returns the full name or null. */
    fun normalizeName(input: String): String? {
        var name = input.trim().lowercase()
        if (name.isBlank()) return null
        name = name.removePrefix("https://").removePrefix("http://")
        name = name.substringBefore('/')
        if (name.endsWith(".duckdns.org")) name = name.dropLast(".duckdns.org".length)
        if (!Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$").matches(name)) return null
        return "$name.duckdns.org"
    }

    /** True for the bridge's plain-HTTP addresses on the local network. */
    fun isLanUrl(url: String): Boolean {
        val uri = runCatching { java.net.URI(url.trim()) }.getOrNull() ?: return false
        if (uri.userInfo != null) return false
        if (!uri.scheme.equals("http", ignoreCase = true)) return false
        val host = uri.host?.lowercase() ?: return false
        if (host == "localhost") return true
        val octets = host.split('.').map { it.toIntOrNull()?.takeIf { n -> n in 0..255 } }
        if (octets.size != 4 || octets.any { it == null }) return false
        val first = octets[0]!!
        val second = octets[1]!!
        return first == 10 ||
            (first == 192 && second == 168) ||
            (first == 172 && second in 16..31)
    }

    /**
     * True for a host the bridge can publish as its public tunnel: a Cloudflare
     * quick tunnel or a tunnl.gg SSH tunnel.
     */
    private fun isTunnelHost(host: String): Boolean {
        return host.endsWith(".trycloudflare.com") || host.endsWith(".tunnl.gg")
    }

    /**
     * True for an address the app will redeem a QR pairing ticket against: a
     * plain-HTTP LAN bridge or a public tunnel host. A hand-crafted
     * `clauderemote://` link cannot point the redemption at an arbitrary host.
     */
    fun isPairOrigin(url: String): Boolean {
        val uri = runCatching { java.net.URI(url.trim()) }.getOrNull() ?: return false
        if (uri.userInfo != null) return false
        val scheme = uri.scheme?.lowercase() ?: return false
        val host = uri.host?.lowercase() ?: return false
        if (scheme == "http" && isLanUrl(url)) return true
        return scheme == "https" && isTunnelHost(host)
    }

    suspend fun resolve(token: String, nameInput: String): Rendezvous = withContext(Dispatchers.IO) {
        val host = normalizeName(nameInput) ?: throw IllegalArgumentException("Invalid DuckDNS name")
        val aad = "rdv-v1|$host"
        val transport = Transport(token)
        val found = ArrayList<Rendezvous>()
        var lastError: Exception? = null

        for (resolver in resolvers) {
            try {
                for (record in txtRecords(resolver, host)) {
                    val rendezvous = parseRecord(transport, aad, record) ?: continue
                    if (isTunnelUrl(rendezvous.url)) found += rendezvous
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                lastError = e
            }
        }
        if (found.isNotEmpty()) return@withContext found.maxBy { it.ts }
        throw lastError ?: IllegalStateException("No current tunnel URL is published for $host")
    }

    /**
     * The bridge also publishes to a private ntfy.sh topic derived from the
     * pairing token. This needs no account; the free server keeps messages for
     * about 12 hours and the bridge refreshes every 6 hours. The newest
     * authenticated record wins, so junk on the topic is ignored.
     */
    suspend fun resolveNtfy(token: String): Rendezvous = withContext(Dispatchers.IO) {
        val transport = Transport(token)
        val topic = transport.ntfyTopic()
        val aad = "rdv-v1|ntfy|$topic"
        val request = Request.Builder()
            .url("$NTFY_BASE/$topic/raw?poll=1&since=all")
            .header("Accept", "text/plain")
            .build()
        val body = http.newCall(request).await { response ->
            if (!response.isSuccessful) error("ntfy lookup failed (HTTP ${response.code})")
            response.body?.string().orEmpty()
        }
        var best: Rendezvous? = null
        body.lineSequence()
            .map { it.trim() }
            .filter { it.startsWith("v1.") }
            .forEach { line ->
                val rendezvous = parseRecord(transport, aad, line) ?: return@forEach
                if (!isTunnelUrl(rendezvous.url)) return@forEach
                if (best == null || rendezvous.ts > best!!.ts) best = rendezvous
            }
        best?.let { return@withContext it }
        throw IllegalStateException("No current tunnel URL is published on ntfy.sh")
    }

    /**
     * Runs an OkHttp call without blocking a thread and cancels the call when
     * the coroutine is cancelled. A filtered resolver (blocked DoH host) is
     * then dropped the moment the other discovery channel answers, instead of
     * holding the lookup until its connect timeout.
     */
    private suspend fun <T> Call.await(block: (Response) -> T): T =
        suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation { runCatching { cancel() } }
            enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (cont.isActive) cont.resumeWithException(e)
                }

                override fun onResponse(call: Call, response: Response) {
                    val result = runCatching { response.use(block) }
                    if (!cont.isActive) return
                    result.fold(
                        onSuccess = { cont.resume(it) },
                        onFailure = { cont.resumeWithException(it) },
                    )
                }
            })
        }

    private fun parseRecord(transport: Transport, aad: String, record: String): Rendezvous? {
        val text = runCatching { transport.openRendezvous(aad, record) }.getOrNull()
            ?: return null
        return runCatching {
            if (text.trimStart().startsWith("{")) {
                val json = JSONObject(text)
                val lan = ArrayList<String>()
                val array = json.optJSONArray("lan")
                if (array != null) {
                    for (i in 0 until array.length()) {
                        val value = array.optString(i)
                        if (isLanUrl(value)) lan += value
                    }
                }
                Rendezvous(json.optString("url"), lan, json.optLong("ts", 0L))
            } else {
                // Records published before the payload carried LAN addresses.
                Rendezvous(text.trim(), emptyList(), 0L)
            }
        }.getOrNull()
    }

    private suspend fun txtRecords(resolver: String, host: String): List<String> {
        val url = "$resolver?name=${URLEncoder.encode(host, "UTF-8")}&type=TXT"
        val request = Request.Builder()
            .url(url)
            .header("Accept", "application/dns-json")
            .build()
        val body = http.newCall(request).await { response ->
            if (!response.isSuccessful) error("DNS lookup failed (HTTP ${response.code})")
            response.body?.string().orEmpty()
        }
        val json = JSONObject(body)
        val answers = json.optJSONArray("Answer") ?: return emptyList()
        val records = ArrayList<String>()
        for (i in 0 until answers.length()) {
            val answer = answers.optJSONObject(i) ?: continue
            if (answer.optInt("type", -1) != 16) continue
            records += unquote(answer.optString("data"))
        }
        return records
    }

    /** DoH may return `"part1" "part2"`; join the quoted parts. */
    private fun unquote(data: String): String {
        if (!data.contains('"')) return data.trim()
        return data.split('"')
            .filterIndexed { index, _ -> index % 2 == 1 }
            .joinToString("")
    }

    fun isTunnelUrl(url: String): Boolean {
        val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return false
        return uri.scheme.equals("https", ignoreCase = true) &&
            uri.userInfo == null &&
            uri.host?.lowercase()?.let { isTunnelHost(it) } == true
    }
}
