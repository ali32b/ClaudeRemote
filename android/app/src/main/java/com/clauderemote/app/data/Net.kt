package com.clauderemote.app.data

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
}
