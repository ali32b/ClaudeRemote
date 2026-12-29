package com.clauderemote.app.data

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import org.json.JSONArray

/**
 * Finds the bridge the same way everywhere: the remembered LAN address first
 * (cheap, no internet), then the last tunnel URLs that answered, then the
 * sealed rendezvous records — DuckDNS and ntfy.sh — as they arrive; callers
 * own the retry cadence.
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

    /** Last-known tunnel URLs of the active machine, newest first. */
    fun loadTunnels(context: Context): List<String> {
        val prefs = context.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)
        val machines = Machines.load(prefs)
        val active = machines.firstOrNull { it.id == Machines.activeId(prefs, machines) }
            ?: machines.firstOrNull()
            ?: return emptyList()
        return listOfNotNull(active.tunnelUrl, active.origin)
            .filter { Discovery.isTunnelUrl(it) }
            .distinct()
    }

    /** Locate the bridge from the app's saved pairing state. */
    suspend fun locate(context: Context): BridgeClient? {
        val prefs = context.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)
        val token = prefs.getString("token", null)?.trim().orEmpty()
        if (token.isBlank()) return null
        return locate(
            token,
            prefs.getString("duckName", "").orEmpty(),
            loadLan(context),
            loadTunnels(context),
        )
    }

    suspend fun locate(
        token: String,
        duckName: String,
        lan: List<String>,
        tunnels: List<String> = emptyList(),
    ): BridgeClient? {
        for (url in lan) {
            probe(url, token)?.let { return it }
        }
        // A tunnel URL that has not changed answers directly, without waiting
        // for DuckDNS or ntfy.sh to resolve anything.
        val cached = tunnels.filter { Discovery.isTunnelUrl(it) }.distinct()
        for (url in cached) {
            probe(url, token)?.let { return it }
        }
        // Both discovery channels in parallel, tried as each record arrives:
        // a filtered DuckDNS lookup cannot delay the ntfy record that already
        // holds the current URL, and a failed first record still waits for the
        // other channel.
        val name = Discovery.normalizeName(duckName)
        return coroutineScope {
            val records = Channel<Discovery.Rendezvous>(Channel.UNLIMITED)
            val jobs = buildList {
                if (name != null) add(launch {
                    val record = try {
                        Discovery.resolve(token, name)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        null
                    }
                    if (record != null) records.trySend(record)
                })
                add(launch {
                    val record = try {
                        Discovery.resolveNtfy(token)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        null
                    }
                    if (record != null) records.trySend(record)
                })
            }
            val closer = launch {
                jobs.joinAll()
                records.close()
            }
            var found: BridgeClient? = null
            try {
                for (record in records) {
                    val candidates = record.lan.filter { Discovery.isLanUrl(it) } + record.url
                    for (url in candidates) {
                        if (url.isBlank() || url in cached) continue
                        val client = probe(url, token)
                        if (client != null) {
                            found = client
                            break
                        }
                    }
                    if (found != null) break
                }
            } finally {
                jobs.forEach { it.cancel() }
                closer.cancel()
            }
            found
        }
    }

    private suspend fun probe(url: String, token: String): BridgeClient? {
        val candidate = BridgeClient(url, token)
        if (candidate.probe() != ProbeResult.Ok) return null
        runCatching { candidate.sessions() }.getOrNull() ?: return null
        return candidate
    }
}
