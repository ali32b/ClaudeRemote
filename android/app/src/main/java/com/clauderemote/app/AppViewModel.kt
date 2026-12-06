package com.clauderemote.app

import android.app.Application
import android.content.Context
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.clauderemote.app.data.BridgeClient
import com.clauderemote.app.data.Session
import com.clauderemote.app.data.TranscriptEntry
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

data class ConnectState(
    val url: String = "http://192.168.1.10:8787",
    val token: String = "",
    val busy: Boolean = false,
    val error: String? = null,
)

class AppViewModel(app: Application) : AndroidViewModel(app) {

    private val prefs = app.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)

    private val _connect = MutableStateFlow(
        ConnectState(
            url = prefs.getString("url", null) ?: "http://192.168.1.10:8787",
            token = prefs.getString("token", null) ?: "",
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

    fun updateUrl(value: String) {
        _connect.value = _connect.value.copy(url = value, error = null)
    }

    fun updateToken(value: String) {
        _connect.value = _connect.value.copy(token = value, error = null)
    }

    fun connect() {
        val current = _connect.value
        if (current.token.isBlank()) {
            _connect.value = current.copy(error = "Pairing token is required")
            return
        }
        _connect.value = current.copy(busy = true, error = null)
        viewModelScope.launch {
            val candidate = BridgeClient(current.url, current.token.trim())
            try {
                if (!candidate.ping()) throw IllegalStateException("Bridge did not respond")
                client = candidate
                prefs.edit().putString("url", current.url).putString("token", current.token.trim()).apply()
                _connect.value = _connect.value.copy(busy = false)
                _connected.value = true
                startSessionPolling()
            } catch (e: Exception) {
                _connect.value = _connect.value.copy(busy = false, error = e.message ?: "Connection failed")
            }
        }
    }

    fun disconnect() {
        pollJob?.cancel()
        chatJob?.cancel()
        client = null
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
            .onFailure { _sessionsError.value = it.message ?: "Could not load sessions" }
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
