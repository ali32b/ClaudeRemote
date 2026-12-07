package com.clauderemote.app

import android.app.Application
import android.content.Context
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.clauderemote.app.data.BridgeClient
import com.clauderemote.app.data.Discovery
import com.clauderemote.app.data.Session
import com.clauderemote.app.data.TranscriptEntry
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

data class ConnectState(
    val url: String = "",
    val token: String = "",
    val duckName: String = "",
    val discovery: String = "off",
    val busy: Boolean = false,
    val error: String? = null,
)

class AppViewModel(app: Application) : AndroidViewModel(app) {

    private val prefs = app.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)

    private val initialDuckName = prefs.getString("duckName", null) ?: ""
    private val initialDiscovery = prefs.getString("discovery", null)
        ?.takeIf { it in setOf("off", "duckdns", "ntfy") }
        ?: if (initialDuckName.isNotBlank()) "duckdns" else "off"

    private val _connect = MutableStateFlow(
        ConnectState(
            url = prefs.getString("url", null) ?: "",
            token = prefs.getString("token", null) ?: "",
            duckName = initialDuckName,
            discovery = initialDiscovery,
        )
    )
    val connect: StateFlow<ConnectState> = _connect.asStateFlow()

    private val _connected = MutableStateFlow(false)
    val connected: StateFlow<Boolean> = _connected.asStateFlow()

    private val _sessions = MutableStateFlow<List<Session>>(emptyList())
    val sessions: StateFlow<List<Session>> = _sessions.asStateFlow()

    private val _sessionsError = MutableStateFlow<String?>(null)
    val sessionsError: StateFlow<String?> = _sessionsError.asStateFlow()

    private val _entries = MutableStateFlow<List<TranscriptEntry>>(emptyList())
    val entries: StateFlow<List<TranscriptEntry>> = _entries.asStateFlow()

    private val _sendError = MutableStateFlow<String?>(null)
    val sendError: StateFlow<String?> = _sendError.asStateFlow()

    private val _sendNotice = MutableStateFlow<String?>(null)
    val sendNotice: StateFlow<String?> = _sendNotice.asStateFlow()

    private var client: BridgeClient? = null
    private var pollJob: Job? = null
    private var chatJob: Job? = null
    private var noticeJob: Job? = null
    private var offset = 0L
    private var openSessionId: String? = null
    private var activeUrl: String? = null
    private var activeRemote = false
    private var lastRecoveryAt = 0L

    fun updateUrl(value: String) {
        _connect.value = _connect.value.copy(url = value, error = null)
    }

    fun updateToken(value: String) {
        _connect.value = _connect.value.copy(token = value, error = null)
    }

    fun updateDuckName(value: String) {
        _connect.value = _connect.value.copy(duckName = value, error = null)
    }

    fun updateDiscovery(value: String) {
        _connect.value = _connect.value.copy(discovery = value, error = null)
    }

    fun connect() {
        val current = _connect.value
        val token = current.token.trim()
        if (token.isBlank()) {
            _connect.value = current.copy(error = "Pairing token is required")
            return
        }
        val mode = current.discovery.takeIf { it in setOf("duckdns", "ntfy") } ?: "off"
        val fullName: String? = if (mode == "duckdns") {
            val normalized = Discovery.normalizeName(current.duckName)
            if (normalized == null) {
                _connect.value = current.copy(error = "Enter a valid DuckDNS name")
                return
            }
            normalized
        } else {
            null
        }
        if (current.url.isBlank() && mode == "off") {
            _connect.value = current.copy(error = "Enter the bridge URL or choose a discovery method")
            return
        }
        _connect.value = current.copy(busy = true, error = null, discovery = mode)
        viewModelScope.launch {
            try {
                var url = current.url.trim()
                var remote = runCatching {
                    java.net.URI(url).host?.endsWith(".trycloudflare.com", ignoreCase = true)
                }.getOrNull() == true
                if (url.isBlank()) {
                    url = resolveDiscovery(token, mode, fullName)
                        ?: throw IllegalStateException("No discovery method selected")
                    remote = true
                }
                var candidate = BridgeClient(url, token)
                var reachable = candidate.ping()

                // The saved URL wins when it works; DuckDNS or ntfy is the
                // fallback for when the phone is away from home, the bridge
                // moved to another LAN or the tunnel URL changed.
                if (!reachable && mode != "off") {
                    val fresh = resolveDiscovery(token, mode, fullName)
                    if (fresh != null && fresh != url) {
                        url = fresh
                        remote = true
                        candidate = BridgeClient(url, token)
                        reachable = candidate.ping()
                    }
                }
                if (!reachable) throw IllegalStateException("Bridge did not respond")

                client = candidate
                activeUrl = url
                activeRemote = remote
                val savedDuckName = if (mode == "duckdns") fullName!! else current.duckName.trim()
                prefs.edit()
                    .putString("url", current.url.trim())
                    .putString("token", token)
                    .putString("duckName", savedDuckName)
                    .putString("discovery", mode)
                    .apply()
                _connect.value = _connect.value.copy(
                    token = token,
                    duckName = savedDuckName,
                    discovery = mode,
                    busy = false,
                    error = null,
                )
                _connected.value = true
                startSessionPolling()
            } catch (e: Exception) {
                _connect.value = _connect.value.copy(busy = false, error = e.message ?: "Connection failed")
            }
        }
    }

    private suspend fun resolveDiscovery(
        token: String,
        mode: String,
        duckName: String?,
    ): String? = when (mode) {
        "duckdns" -> duckName?.let { Discovery.resolve(token, it) }
        "ntfy" -> Discovery.resolveNtfy(token)
        else -> null
    }

    fun disconnect() {
        pollJob?.cancel()
        chatJob?.cancel()
        client = null
        activeUrl = null
        activeRemote = false
        _connected.value = false
        _sessions.value = emptyList()
        _entries.value = emptyList()
    }

    private fun startSessionPolling() {
        pollJob?.cancel()
        pollJob = viewModelScope.launch {
            while (true) {
                refreshSessions()
                delay(2_000)
            }
        }
    }

    suspend fun refreshSessions() {
        val c = client ?: return
        runCatching { c.sessions() }
            .onSuccess {
                _sessions.value = it
                _sessionsError.value = null
            }
            .onFailure {
                _sessionsError.value = it.message ?: "Could not load sessions"
                maybeRecoverTunnel()
            }
    }

    /**
     * A connection can go stale for two reasons: the quick-tunnel URL changed
     * while away, or a saved LAN URL stopped answering after leaving home.
     * With discovery enabled, look up the current tunnel (at most once a
     * minute) and swap the client without disturbing the open chat.
     */
    private fun maybeRecoverTunnel() {
        val state = _connect.value
        val token = state.token.trim()
        val mode = state.discovery
        if (token.isBlank() || mode == "off") return
        val duckName = if (mode == "duckdns") Discovery.normalizeName(state.duckName) else null
        if (mode == "duckdns" && duckName == null) return
        val now = System.currentTimeMillis()
        if (now - lastRecoveryAt < 60_000) return
        lastRecoveryAt = now
        viewModelScope.launch {
            val fresh = runCatching { resolveDiscovery(token, mode, duckName) }.getOrNull()
                ?: return@launch
            if (fresh == activeUrl) return@launch
            val candidate = BridgeClient(fresh, token)
            if (!runCatching { candidate.ping() }.getOrDefault(false)) return@launch
            client = candidate
            activeUrl = fresh
            activeRemote = true
            _sessionsError.value = null
            refreshSessions()
        }
    }

    fun openChat(sessionId: String) {
        openSessionId = sessionId
        _entries.value = emptyList()
        // -1 asks the bridge for the newest entries, so a long transcript opens
        // at the live end instead of replaying from the first message.
        offset = -1
        _sendError.value = null
        _sendNotice.value = null
        chatJob?.cancel()
        chatJob = viewModelScope.launch {
            while (true) {
                val c = client ?: break
                runCatching { c.transcript(sessionId, offset) }.onSuccess { page ->
                    if (page.nextOffset < offset) {
                        offset = 0
                        _entries.value = emptyList()
                    } else {
                        if (page.entries.isNotEmpty()) {
                            val known = _entries.value.mapTo(HashSet()) { it.uuid }
                            _entries.value = _entries.value + page.entries.filter { it.uuid !in known }
                        }
                        offset = page.nextOffset
                    }
                }
                delay(1_500)
            }
        }
    }

    fun closeChat() {
        chatJob?.cancel()
        chatJob = null
        openSessionId = null
    }

    fun send(text: String) {
        val c = client ?: return
        val sessionId = openSessionId ?: return
        if (text.isBlank()) return
        _sendError.value = null
        _sendNotice.value = null
        viewModelScope.launch {
            runCatching { c.send(sessionId, text.trim()) }
                .onSuccess {
                    _sendNotice.value =
                        "Sent to the session inbox. If Claude Desktop shows " +
                            "\"Held message from another session\", press Deliver."
                    noticeJob?.cancel()
                    noticeJob = viewModelScope.launch {
                        delay(12_000)
                        _sendNotice.value = null
                    }
                }
                .onFailure { _sendError.value = it.message ?: "Send failed" }
        }
    }

    fun dismissSendError() {
        _sendError.value = null
    }
}
