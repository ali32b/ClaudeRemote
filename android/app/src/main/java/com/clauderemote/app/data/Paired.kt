package com.clauderemote.app.data

import org.json.JSONObject

/**
 * The handshake with /pair/redeem. The bridge answers with the shared pairing
 * token, its own name and, on the LAN, its direct addresses; [PairResult.origin]
 * is the exact address that answered, so the app stores a path that is known
 * good even if every rendezvous channel is unreachable tomorrow.
 *
 * Both fields of a scanned link are treated as untrusted input: the origin
 * must pass [Discovery.isPairOrigin] and the code must look like a ticket, so
 * a crafted QR cannot point the app at another host or shoehorn junk into
 * storage.
 */
internal object PairHandshake {

    private val ticket = Regex("^[A-Za-z0-9_-]{16,128}$")
    private val machineName = Regex("^[\\p{L}\\p{N}][\\p{L}\\p{N} ._()'’&-]{0,47}$")

    fun cleanOrigin(origin: String): String? {
        val url = origin.trim().trimEnd('/')
        return url.takeIf { Discovery.isPairOrigin(it) }
    }

    fun cleanCode(code: String): String? {
        val value = code.trim()
        return value.takeIf { ticket.matches(it) }
    }

    /** A display name from the link, or null. The bridge's answer wins later. */
    fun cleanName(name: String?): String? {
        val value = name?.trim() ?: return null
        return value.takeIf { machineName.matches(it) }
    }

    /**
     * Exchanges a ticket for the token. The response is plain JSON even on the
     * tunnel — the request proved nothing yet, so there is no key to seal with
     * — but it stays inside the paired HTTPS/LAN channel.
     */
    suspend fun redeem(origin: String, code: String, fallbackName: String?): PairResult? {
        val url = cleanOrigin(origin) ?: return null
        val ticketCode = cleanCode(code) ?: return null
        val answer = PairNet.redeem(url, JSONObject().put("code", ticketCode).toString())
            ?: return null
        val token = answer.optString("token").trim()
        if (token.isBlank()) return null
        // The bridge's own name wins, but it is still untrusted input from the
        // network: it ends up on screen and in storage, so it must fit the
        // same shape a link's name does.
        val name = cleanName(answer.optString("name")) ?: fallbackName ?: "My computer"
        val lan = ArrayList<String>()
        val array = answer.optJSONArray("lan")
        if (array != null) {
            for (i in 0 until array.length()) {
                val value = array.optString(i)
                if (Discovery.isLanUrl(value)) lan += value
            }
        }
        return PairResult(token = token, name = name, lan = lan, origin = url)
    }

    /**
     * Pulls a pair link out of whatever a QR scanner produced: the bare
     * `clauderemote://pair?...` link, or the same link wrapped in an http(s)
     * URL some scanner apps show. Returns null for anything else.
     */
    fun fromText(text: String): PairLink? {
        val raw = text.trim()
        if (raw.isBlank()) return null
        val link = if (raw.startsWith("clauderemote://", ignoreCase = true)) {
            raw
        } else {
            Regex("clauderemote://pair\\S+", RegexOption.IGNORE_CASE).find(raw)?.value ?: return null
        }
        val uri = runCatching { java.net.URI(link) }.getOrNull() ?: return null
        if (!uri.scheme.equals("clauderemote", ignoreCase = true)) return null
        if (!uri.host.equals("pair", ignoreCase = true)) return null
        val params = parseQuery(uri.rawQuery)
        val origin = cleanOrigin(params["url"].orEmpty()) ?: return null
        val code = cleanCode(params["code"].orEmpty()) ?: return null
        return PairLink(origin = origin, code = code, name = cleanName(params["name"]))
    }

    private fun parseQuery(raw: String?): Map<String, String> {
        if (raw.isNullOrBlank()) return emptyMap()
        val map = HashMap<String, String>()
        for (part in raw.split('&')) {
            if (part.isBlank()) continue
            val key = java.net.URLDecoder.decode(part.substringBefore('='), "UTF-8")
            val value = java.net.URLDecoder.decode(part.substringAfter('=', ""), "UTF-8")
            if (key.isNotBlank()) map[key] = value
        }
        return map
    }
}

/** A `clauderemote://pair` link after validation. */
data class PairLink(
    val origin: String,
    val code: String,
    val name: String?,
) {
    companion object {
        /** Parses a link from an intent's data or from scanned QR text. */
        fun from(text: String): PairLink? = PairHandshake.fromText(text)

        fun from(intent: android.content.Intent?): PairLink? {
            val data = intent?.data?.toString() ?: return null
            return from(data)
        }
    }
}
