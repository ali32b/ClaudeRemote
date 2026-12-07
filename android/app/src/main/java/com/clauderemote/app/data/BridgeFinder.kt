package com.clauderemote.app.data

import android.content.Context
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import org.json.JSONArray

/**
 * Finds the bridge the same way everywhere: the remembered LAN address first
 * (cheap, no internet), then the sealed rendezvous records — DuckDNS and
 * ntfy.sh — retrying neither here nor there; callers own their retry cadence.
 */
object BridgeFinder {

    fun loadLan(context: Context): List<String> {
        val prefs = context.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)
        val stored = prefs.getString("lanUrls", null) ?: return emptyList()
        return runCatching {
            val array = JSONArray(stored)
            (0 until array.length()).map { array.optString(it) }
        }.getOrNull().orEmpty().filter { Discovery.isLanUrl(it) }
    }

    /** Locate the bridge from the app's saved pairing state. */
    suspend fun locate(context: Context): BridgeClient? {
        val prefs = context.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)
        val token = prefs.getString("token", null)?.trim().orEmpty()
        if (token.isBlank()) return null
        return locate(token, prefs.getString("duckName", "").orEmpty(), loadLan(context))
    }

    suspend fun locate(token: String, duckName: String, lan: List<String>): BridgeClient? {
        for (url in lan) {
            probe(url, token)?.let { return it }
        }
        // Both discovery channels in parallel: either one is enough, and a
        // stale DuckDNS answer cannot delay an ntfy record with the new URL.
        val records = coroutineScope {
            val name = Discovery.normalizeName(duckName)
            val duckdns = async {
                name?.let { runCatching { Discovery.resolve(token, it) }.getOrNull() }
            }
            val ntfy = async {
                runCatching { Discovery.resolveNtfy(token) }.getOrNull()
            }
            listOfNotNull(duckdns.await(), ntfy.await())
        }
        for (record in records) {
            val candidates = record.lan.filter { Discovery.isLanUrl(it) } + record.url
            for (url in candidates) {
                if (url.isBlank()) continue
                probe(url, token)?.let { return it }
            }
        }
        return null
    }

    private suspend fun probe(url: String, token: String): BridgeClient? {
        val candidate = BridgeClient(url, token)
        if (candidate.probe() != ProbeResult.Ok) return null
        runCatching { candidate.sessions() }.getOrNull() ?: return null
        return candidate
    }
}
