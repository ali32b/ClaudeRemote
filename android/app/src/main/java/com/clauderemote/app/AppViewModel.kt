package com.clauderemote.app

import android.app.Application
import android.content.Context
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.clauderemote.app.data.BridgeClient
import com.clauderemote.app.data.Discovery
import com.clauderemote.app.data.InboundPolicy
import com.clauderemote.app.data.Plan
import com.clauderemote.app.data.ProbeResult
import com.clauderemote.app.data.Session
import com.clauderemote.app.data.TranscriptEntry
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray

data class ConnectState(
    val token: String = "",
    val duckName: String = "",
    val paired: Boolean = false,
    val busy: Boolean = false,
    val error: String? = null,
)

/**
 * A send result shown above the composer. `held` means Claude Code parked the
 * prompt for cross-session review; it is drawn in amber so it does not read as
 * a success.
 */
data class SendNotice(val text: String, val held: Boolean)

class AppViewModel(app: Application) : AndroidViewModel(app) {

    private val prefs = app.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)

    private val savedToken = prefs.getString("token", null)?.trim().orEmpty()
    private val savedDuckName = prefs.getString("duckName", null)?.trim().orEmpty()
    private val knownLan = LinkedHashSet<String>()

    private val _connect = MutableStateFlow(
        ConnectState(
            token = savedToken,
            duckName = savedDuckName,
            paired = savedToken.isNotBlank(),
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

    private val _plan = MutableStateFlow<Plan?>(null)
    val plan: StateFlow<Plan?> = _plan.asStateFlow()

    private val _notify = MutableStateFlow(prefs.getBoolean("notify", true))
    val notify: StateFlow<Boolean> = _notify.asStateFlow()

    private val _sendError = MutableStateFlow<String?>(null)
    val sendError: StateFlow<String?> = _sendError.asStateFlow()

    private val _sendNotice = MutableStateFlow<SendNotice?>(null)
    val sendNotice: StateFlow<SendNotice?> = _sendNotice.asStateFlow()

    /**
     * The open session's cross-session delivery policy, learned from the
     * bridge. When it does not auto-deliver, the chat shows a banner instead of
     * letting a prompt disappear into a review card the Code tab never shows.
     */
    private val _inbound = MutableStateFlow<InboundPolicy?>(null)
    val inbound: StateFlow<InboundPolicy?> = _inbound.asStateFlow()

    private var client: BridgeClient? = null
    private var pollJob: Job? = null
    private var chatJob: Job? = null
    private var connectionJob: Job? = null
    private var noticeJob: Job? = null
    private var lanProbeJob: Job? = null
    private var offset = 0L
    private var beforeOffset = -1L
    private var loadingOlder = false
    private var openSessionId: String? = null
    private var activeRemote = false
    private var lastResolveAt = 0L
    private var lastLanProbeAt = 0L
    /** False while no activity is visible; the fast poll loops are stopped. */
    private var uiVisible = true

    init {
        knownLan.addAll(loadLan())
        if (savedToken.isNotBlank()) startConnectionLoop()
    }

    fun updateToken(value: String) {
        _connect.value = _connect.value.copy(token = value, error = null)
    }

    fun updateDuckName(value: String) {
        _connect.value = _connect.value.copy(duckName = value, error = null)
    }

    /**
     * The one and only setup step. The token (and optional stable name) are
     * saved before the first connection attempt, so the app can reconnect by
     * itself from then on — even after days with the bridge off.
     */
    fun pair() {
        val current = _connect.value
        val token = current.token.trim()
        if (token.isBlank()) {
            _connect.value = current.copy(error = "Pairing token is required")
            return
        }
        val rawName = current.duckName.trim()
        val name = if (rawName.isBlank()) null else Discovery.normalizeName(rawName)
        if (rawName.isNotBlank() && name == null) {
            _connect.value = current.copy(error = "Enter a valid DuckDNS name, or leave it empty")
            return
        }
        prefs.edit()
            .putString("token", token)
            .putString("duckName", name ?: "")
            .apply()
        _connect.value = current.copy(
            token = token,
            duckName = name ?: "",
            paired = true,
            busy = false,
            error = null,
        )
        lastResolveAt = 0
        startConnectionLoop()
    }

    fun disconnect() {
        connectionJob?.cancel()
        pollJob?.cancel()
        chatJob?.cancel()
        noticeJob?.cancel()
        lanProbeJob?.cancel()
        client = null
        activeRemote = false
        _connected.value = false
        _sessions.value = emptyList()
        _entries.value = emptyList()
        _sessionsError.value = null
        _connect.value = _connect.value.copy(paired = false, busy = false)
    }

    /**
     * Runs until a candidate answers. The order is deliberate: remembered LAN
     * addresses first (fast, no internet), then the sealed rendezvous records
     * (the bridge's published LAN addresses, then its tunnel), retrying until
     * the bridge is back. A bridge that is off for days needs no re-pairing.
     */
    private fun startConnectionLoop() {
        if (connectionJob?.isActive == true) return
        connectionJob = viewModelScope.launch {
            while (isActive && _connect.value.paired && !_connected.value) {
                when (attemptConnection()) {
                    Attempt.Connected -> return@launch
                    Attempt.Unauthorized -> {
                        _sessionsError.value =
                            "The bridge rejected the pairing token. Open the menu to edit it."
                        _connect.value = _connect.value.copy(
                            error = "The bridge rejected the pairing token",
                        )
                        return@launch
                    }
                    Attempt.Unreachable -> delay(RETRY_MS)
                    Attempt.Unpaired -> return@launch
                }
            }
        }
    }

    private enum class Attempt { Connected, Unauthorized, Unreachable, Unpaired }

    private sealed interface Candidate {
        data object Connected : Candidate
        data class Failed(val unauthorized: Boolean) : Candidate
    }

    private suspend fun attemptConnection(): Attempt {
        val state = _connect.value
        val token = state.token.trim()
        if (token.isBlank()) return Attempt.Unpaired
        var rejected = false

        for (url in knownLan.toList()) {
            when (val result = tryCandidate(token, url)) {
                Candidate.Connected -> return Attempt.Connected
                is Candidate.Failed -> rejected = rejected || result.unauthorized
            }
        }

        val now = System.currentTimeMillis()
        if (now - lastResolveAt < RESOLVE_MIN_INTERVAL_MS) {
            return if (rejected) Attempt.Unauthorized else Attempt.Unreachable
        }
        lastResolveAt = now

        val rendezvous = resolveChannels(token, state.duckName)
        val lan = rendezvous.flatMap { it.lan }.filter { Discovery.isLanUrl(it) }.distinct()
        knownLan.addAll(lan)
        for (url in lan) {
            when (val result = tryCandidate(token, url)) {
                Candidate.Connected -> return Attempt.Connected
                is Candidate.Failed -> rejected = rejected || result.unauthorized
            }
        }
        for (record in rendezvous) {
            if (record.url.isBlank()) continue
            when (val result = tryCandidate(token, record.url)) {
                Candidate.Connected -> return Attempt.Connected
                is Candidate.Failed -> rejected = rejected || result.unauthorized
            }
        }
        return if (rejected) Attempt.Unauthorized else Attempt.Unreachable
    }

    /**
     * Queries both stable channels in parallel; either one is enough. Running
     * them together means a stale or slow DuckDNS answer cannot delay the
     * ntfy record that already holds the new URL.
     */
    private suspend fun resolveChannels(
        token: String,
        duckName: String,
    ): List<Discovery.Rendezvous> = coroutineScope {
        val name = Discovery.normalizeName(duckName)
        val duckdns = async {
            name?.let { runCatching { Discovery.resolve(token, it) }.getOrNull() }
        }
        val ntfy = async {
            runCatching { Discovery.resolveNtfy(token) }.getOrNull()
        }
        listOfNotNull(duckdns.await(), ntfy.await()).distinctBy { it.url }
    }

    private suspend fun tryCandidate(token: String, url: String): Candidate {
        val candidate = BridgeClient(url, token)
        when (candidate.probe()) {
            ProbeResult.Unauthorized -> return Candidate.Failed(unauthorized = true)
            ProbeResult.Unreachable -> return Candidate.Failed(unauthorized = false)
            ProbeResult.Ok -> Unit
        }
        val sessions = runCatching { candidate.sessions() }.getOrElse { error ->
            val unauthorized = error.message?.contains("unauthorized", ignoreCase = true) == true
            return Candidate.Failed(unauthorized)
        }
        adopt(candidate, url, sessions)
        return Candidate.Connected
    }

    private fun adopt(candidate: BridgeClient, url: String, sessions: List<Session>) {
        client = candidate
        activeRemote = !Discovery.isLanUrl(url)
        _sessions.value = sessions
        _sessionsError.value = null
        _connect.value = _connect.value.copy(error = null, busy = false)
        _connected.value = true
        if (!activeRemote) rememberLan(url)
        startSessionPolling()
        // A chat left open across a reconnect resumes its own polling too.
        if (uiVisible && chatJob?.isActive != true) {
            openSessionId?.let { startChatPolling(it) }
        }
        // With notifications on, this connection also carries the phone's FCM
        // token; from then on the bridge pushes finishes and nothing polls.
        if (_notify.value) {
            viewModelScope.launch { PushRegistrar.registerOn(getApplication<Application>(), candidate) }
        }
    }

    private fun startSessionPolling() {
        pollJob?.cancel()
        // The screen may have gone away while a connection was being adopted;
        // the background watcher owns polling then, not this view model.
        if (!uiVisible) return
        pollJob = viewModelScope.launch {
            while (true) {
                refreshSessions()
                maybeProbeLan()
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
                _connected.value = true
            }
            .onFailure {
                if (_connected.value) {
                    _connected.value = false
                    _sessionsError.value = "Waiting for your bridge…"
                    startConnectionLoop()
                }
            }
    }

    /**
     * While connected through the tunnel, check now and then whether the LAN
     * address answers again (you came home, Wi-Fi came back). Switching back
     * keeps chat traffic off the internet and off the tunnel entirely.
     */
    private fun maybeProbeLan() {
        if (!activeRemote || knownLan.isEmpty() || lanProbeJob?.isActive == true) return
        val now = System.currentTimeMillis()
        if (now - lastLanProbeAt < LAN_PROBE_INTERVAL_MS) return
        lastLanProbeAt = now
        val token = _connect.value.token.trim()
        if (token.isBlank()) return
        lanProbeJob = viewModelScope.launch {
            for (url in knownLan.toList()) {
                val candidate = BridgeClient(url, token)
                if (candidate.probe() != ProbeResult.Ok) continue
                val sessions = runCatching { candidate.sessions() }.getOrNull() ?: continue
                if (!_connected.value) return@launch
                client = candidate
                activeRemote = false
                _sessions.value = sessions
                _sessionsError.value = null
                rememberLan(url)
                break
            }
        }
    }

    private fun rememberLan(active: String) {
        val lan = (listOf(active) + knownLan)
            .filter { Discovery.isLanUrl(it) }
            .distinct()
            .take(3)
        if (lan.isEmpty()) return
        knownLan.clear()
        knownLan.addAll(lan)
        prefs.edit().putString("lanUrls", JSONArray(lan).toString()).apply()
    }

    private fun loadLan(): List<String> {
        val stored = prefs.getString("lanUrls", null)
        if (!stored.isNullOrBlank()) {
            val parsed = runCatching {
                val array = JSONArray(stored)
                (0 until array.length()).map { array.optString(it) }
            }.getOrNull().orEmpty()
            val valid = parsed.filter { Discovery.isLanUrl(it) }
            if (valid.isNotEmpty()) return valid
        }
        // Migration from the first app version, which stored a single URL.
        val legacy = prefs.getString("url", null)?.trim()
        return if (legacy != null && Discovery.isLanUrl(legacy)) listOf(legacy) else emptyList()
    }

    /**
     * Background notifications are opt-out. The watcher service reads the same
     * preferences, so it keeps working while this screen is closed.
     */
    fun setNotificationsEnabled(enabled: Boolean) {
        prefs.edit().putBoolean("notify", enabled).apply()
        _notify.value = enabled
    }

    /**
     * The activity tells us when it is no longer visible. Its fast poll loops
     * are pure waste there — the foreground watcher owns background updates at
     * a much slower cadence — so pause them and resume on return. Background
     * notifications keep working; only this screen's polling stops.
     */
    fun setUiVisible(visible: Boolean) {
        if (visible == uiVisible) return
        uiVisible = visible
        if (!visible) {
            pollJob?.cancel()
            chatJob?.cancel()
            lanProbeJob?.cancel()
            if (!_connected.value) connectionJob?.cancel()
            return
        }
        if (_connect.value.paired && !_connected.value) startConnectionLoop()
        if (client != null) {
            startSessionPolling()
            openSessionId?.let { startChatPolling(it) }
        }
    }

    fun openChat(sessionId: String) {
        openSessionId = sessionId
        _entries.value = emptyList()
        _plan.value = null
        _inbound.value = null
        // -1 asks the bridge for the newest entries, so a long transcript opens
        // at the live end instead of replaying from the first message.
        offset = -1
        beforeOffset = -1
        loadingOlder = false
        _sendError.value = null
        _sendNotice.value = null
        startChatPolling(sessionId)
    }

    /**
     * The transcript poll loop for the open chat. Split from [openChat] so a
     * return from the background resumes polling without discarding the
     * reader's place; the offset continues where the last page ended.
     */
    private fun startChatPolling(sessionId: String) {
        chatJob?.cancel()
        if (!uiVisible) return
        chatJob = viewModelScope.launch {
            while (true) {
                val c = client ?: break
                runCatching { c.transcript(sessionId, offset) }.onSuccess { page ->
                    if (page.nextOffset < offset) {
                        offset = 0
                        _entries.value = emptyList()
                    } else {
                        if (page.entries.isNotEmpty()) {
                            val known = _entries.value.mapTo(HashSet()) { entryKey(it) }
                            val fresh = HashSet<String>()
                            val added = page.entries.filter {
                                val key = entryKey(it)
                                key !in known && fresh.add(key)
                            }
                            if (added.isNotEmpty()) _entries.value = _entries.value + added
                        }
                        offset = page.nextOffset
                    }
                    if (page.beforeOffset >= 0) beforeOffset = page.beforeOffset
                    page.plan?.let { _plan.value = it }
                    page.inbound?.let { _inbound.value = it }
                }
                delay(1_500)
            }
        }
    }

    /**
     * One page of older history, for when the reader scrolls to the top of the
     * chat. Entries are prepended; the list keeps its place because rows have
     * stable keys.
     */
    fun loadOlder() {
        val c = client ?: return
        val sessionId = openSessionId ?: return
        val cursor = beforeOffset
        if (loadingOlder || cursor <= 0) return
        loadingOlder = true
        viewModelScope.launch {
            runCatching { c.transcript(sessionId, offset = 0, before = cursor) }
                .onSuccess { page ->
                    if (openSessionId != sessionId) return@onSuccess
                    val known = _entries.value.mapTo(HashSet()) { entryKey(it) }
                    val fresh = HashSet<String>()
                    val older = page.entries.filter {
                        val key = entryKey(it)
                        key !in known && fresh.add(key)
                    }
                    if (older.isNotEmpty()) _entries.value = older + _entries.value
                    beforeOffset = if (page.beforeOffset >= 0) page.beforeOffset else 0
                }
            loadingOlder = false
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
                .onSuccess { result ->
                    result.inbound?.let { _inbound.value = it }
                    // Claude Code may keep a peer message for review instead of
                    // delivering it; say which happened, so a prompt never
                    // silently disappears.
                    val held = result.delivery != "direct"
                    _sendNotice.value = if (held) {
                        SendNotice(
                            "Sent, but Claude Code is holding this message for " +
                                "cross-session review. Turn on auto-delivery below, or " +
                                "press Deliver in Claude Desktop.",
                            held = true,
                        )
                    } else {
                        SendNotice("Delivered to the session.", held = false)
                    }
                    noticeJob?.cancel()
                    noticeJob = viewModelScope.launch {
                        delay(if (held) 20_000 else 8_000)
                        _sendNotice.value = null
                    }
                }
                .onFailure { _sendError.value = it.message ?: "Send failed" }
        }
    }

    /**
     * Writes the official `crossSessionInbound: "accept"` opt-in through the
     * bridge, after the user confirmed it in the chat. Every send then reaches
     * the session directly instead of parking in a review card.
     */
    fun enableAutoDelivery() {
        val c = client ?: return
        val sessionId = openSessionId
        _sendError.value = null
        viewModelScope.launch {
            runCatching { c.enablePeerInbound(sessionId) }
                .onSuccess { policy ->
                    if (policy != null) _inbound.value = policy
                    val on = policy?.autoDelivery == true
                    _sendNotice.value = SendNotice(
                        if (on) {
                            "Auto-delivery is on — messages now go straight to the session."
                        } else {
                            "The setting was written, but a higher-priority policy still holds messages."
                        },
                        held = !on,
                    )
                    noticeJob?.cancel()
                    noticeJob = viewModelScope.launch {
                        delay(12_000)
                        _sendNotice.value = null
                    }
                }
                .onFailure { _sendError.value = it.message ?: "Could not enable auto-delivery" }
        }
    }

    fun dismissSendError() {
        _sendError.value = null
    }

    /** A transcript line's identity; repeated lines must not become two rows. */
    private fun entryKey(entry: TranscriptEntry): String =
        entry.uuid.ifBlank { "${entry.ts}|${entry.text.take(160)}" }

    private companion object {
        const val RETRY_MS = 12_000L
        const val RESOLVE_MIN_INTERVAL_MS = 60_000L
        const val LAN_PROBE_INTERVAL_MS = 30_000L
    }
}
