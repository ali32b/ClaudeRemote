package com.clauderemote.app.data

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import okhttp3.OkHttpClient
import java.net.Inet4Address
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
        // A cold OpenCode chat with huge tool output takes the bridge up to
        // ~45 s to read from the service; give that request room instead of
        // aborting at 20 s and making the user wait through retries.
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    /** Live requests: session polling, transcripts and sends. */
    val api: OkHttpClient = base

    /** Candidate probes fail fast: several addresses may be tried in a row. */
    val probe: OkHttpClient = base.newBuilder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(4, TimeUnit.SECONDS)
        .build()

    /**
     * Fallback LAN sweeps touch mostly empty addresses; a moment is enough for
     * anything on the same /24 to answer, and short timeouts keep the sweep to
     * a few seconds.
     */
    val scan: OkHttpClient = base.newBuilder()
        .connectTimeout(800, TimeUnit.MILLISECONDS)
        .readTimeout(800, TimeUnit.MILLISECONDS)
        .build()

    /** Rendezvous lookups (DuckDNS DoH and ntfy.sh). */
    val discovery: OkHttpClient = base.newBuilder()
        // ntfy.sh resolves to several addresses and one of them may drop
        // packets on mobile carriers; OkHttp tries them in turn, so keep each
        // failed attempt short instead of spending 5 s on a dead address.
        .connectTimeout(3, TimeUnit.SECONDS)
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

    /**
     * The phone's own IPv4 address on Wi-Fi — only when Wi-Fi is the network
     * this app actually uses. Null behind a VPN (the tunnel cannot carry a LAN
     * sweep) and on cellular. The bridge port is probably still open on the
     * same subnet, just at an address the phone never learned.
     */
    fun wifiIpv4(context: Context): String? {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return null
        return runCatching {
            val wifi = manager.allNetworks.firstOrNull { network ->
                manager.getNetworkCapabilities(network)
                    ?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
            } ?: return@runCatching null
            if (manager.activeNetwork != wifi) return@runCatching null
            val link = manager.getLinkProperties(wifi) ?: return@runCatching null
            (link.linkAddresses.firstOrNull { it.address is Inet4Address }?.address
                as? Inet4Address)?.hostAddress
        }.getOrNull()
    }
}
