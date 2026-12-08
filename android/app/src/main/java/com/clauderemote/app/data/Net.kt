package com.clauderemote.app.data

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/**
 * One OkHttp stack for the whole app.
 *
 * Clients built from the same base share its dispatcher, connection pool and
 * TLS sessions, so chat polling, candidate probes and rendezvous lookups reuse
 * sockets instead of standing up a pool per [BridgeClient]. Fewer handshakes
 * and fewer threads mean less radio time — most of the phone's background
 * energy goes into keeping a connection to the bridge warm.
 */
internal object Net {

    private val base = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    /** Live requests: session polling, transcripts and sends. */
    val api: OkHttpClient = base

    /** Candidate probes fail fast: several addresses may be tried in a row. */
    val probe: OkHttpClient = base.newBuilder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(4, TimeUnit.SECONDS)
        .build()

    /** Rendezvous lookups (DuckDNS DoH and ntfy.sh). */
    val discovery: OkHttpClient = base.newBuilder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .build()

    /**
     * Long-lived event streams. The bridge sends a heartbeat every 20 s, so a
     * read this quiet means the link died and the stream should fall back.
     */
    val stream: OkHttpClient = base.newBuilder()
        .readTimeout(45, TimeUnit.SECONDS)
        .build()

    /**
     * Whether any Wi-Fi network is connected. Wi-Fi can be behind a VPN or be
     * non-default (captive portal, no internet) and still carry LAN traffic, so
     * every connected network is checked, not just the active one. Errs on the
     * side of true: trying a LAN address only costs time, never correctness.
     */
    fun hasWifi(context: Context): Boolean {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return true
        return runCatching {
            manager.allNetworks.any { network ->
                manager.getNetworkCapabilities(network)
                    ?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
            }
        }.getOrDefault(true)
    }
}
