package com.clauderemote.app

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Log
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.clauderemote.app.data.BridgeClient
import com.clauderemote.app.data.Discovery
import com.clauderemote.app.data.FolderListing
import com.clauderemote.app.data.InboundPolicy
import com.clauderemote.app.data.Machine
import com.clauderemote.app.data.Machines
import com.clauderemote.app.data.Net
import com.clauderemote.app.data.PairHandshake
import com.clauderemote.app.data.PairLink
import com.clauderemote.app.data.PairNotice
import com.clauderemote.app.data.Plan
import com.clauderemote.app.data.ProbeResult
import com.clauderemote.app.data.Project
import com.clauderemote.app.data.PushInfo
import com.clauderemote.app.data.QueuedMessage
import com.clauderemote.app.data.Session
import com.clauderemote.app.data.TranscriptEntry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.isActive
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

data class ConnectState(
    val token: String = "",
    val duckName: String = "",
    val paired: Boolean = false,
    val busy: Boolean = false,
    val error: String? = null,
)

/**
 * The pair-once screen's second mode. The token form stays for anyone who
 * already has the token in hand; the QR form is the one that needs no typing.
 */
enum class ConnectMode { Qr, Token }

/** A send result shown above the composer. `held` means Claude Code parked the
 * prompt for cross-session review; `queued` means Codex accepted the prompt
 * behind a running turn. Both are drawn in amber so neither reads as a
 * completed delivery. A "steered" prompt joined the running turn and reads as
 * delivered, the way it behaved before the queue fallback existed.
 */
data class SendNotice(val text: String, val held: Boolean, val queued: Boolean = false)

/**
 * One image in an open chat. The transcript carries only a ref, so nothing is
 * downloaded until the reader taps the placeholder; a failed load keeps that
 * placeholder and can be retried.
 */
sealed interface ChatImageState {
    data object Loading : ChatImageState
    data class Ready(
        val bitmap: Bitmap,
        val shareFile: File? = null,
        val mime: String = "image/png",
    ) : ChatImageState
    data class Failed(val message: String) : ChatImageState
}

// Decoded images are downscaled to fit a phone screen, and only the most
// recent few are kept — a chat full of screenshots must not grow without end.
private const val MAX_CACHED_IMAGES = 6
private const val IMAGE_MAX_SIDE = 1280
private const val IMAGE_SHARE_DIR = "shared_images"
private const val MAX_SHARED_IMAGES = 12

// Recently closed chats stay in memory so switching back paints the messages
// at once and only the bytes that arrived since are fetched. The caps keep a
// handful of chats bounded; nothing here refreshes while its chat is closed.
private const val MAX_CACHED_CHATS = 4
private const val MAX_CACHED_CHAT_ENTRIES = 400

/**
 * A closed chat's transcript snapshot. Restoring it lets the screen show the
 * recent messages immediately and lets the next pull resume from [offset]
 * instead of asking the bridge for the newest page again.
 */
private data class CachedChat(
    val entries: List<TranscriptEntry>,
    val offset: Long,
    val beforeOffset: Long,
    val plan: Plan?,
    val inbound: InboundPolicy?,
    val queued: List<QueuedMessage>,
    val queueSupported: Boolean,
)

class AppViewModel(app: Application) : AndroidViewModel(app) {

    private val prefs = app.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)

    private var machines: List<Machine> = Machines.load(prefs)
    private var activeMachineId: String? = Machines.activeId(prefs, machines)

    private val _machines = MutableStateFlow(machines)
    val machineList: StateFlow<List<Machine>> = _machines.asStateFlow()

    private val _activeMachine = MutableStateFlow(activeMachineId)
    val activeMachine: StateFlow<String?> = _activeMachine.asStateFlow()

    private val savedDuckName = prefs.getString("duckName", null)?.trim().orEmpty()
    private val knownLan = LinkedHashSet<String>()

    /**
     * "Disconnect" hides the saved machine without forgetting it, and must
     * survive a relaunch — otherwise the next cold start would reconnect on
     * its own and the button would mean nothing.
     */
    private var disconnected = prefs.getBoolean("disconnected", false)

    private val _connect = MutableStateFlow(
        ConnectState(
            token = activeMachine()?.token.orEmpty(),
            duckName = savedDuckName,
            paired = activeMachine() != null && !disconnected,
        )
    )
    val connect: StateFlow<ConnectState> = _connect.asStateFlow()

    private val _mode = MutableStateFlow(
        if (activeMachine() == null) ConnectMode.Qr else ConnectMode.Token
    )
    val connectMode: StateFlow<ConnectMode> = _mode.asStateFlow()

    /** The last pairing outcome, shown on the connect screen and in the sheet. */
    private val _pairNotice = MutableStateFlow<PairNotice?>(null)
    val pairNotice: StateFlow<PairNotice?> = _pairNotice.asStateFlow()

    private val _pairBusy = MutableStateFlow(false)
    val pairBusy: StateFlow<Boolean> = _pairBusy.asStateFlow()

    private val _connected = MutableStateFlow(false)
    val connected: StateFlow<Boolean> = _connected.asStateFlow()

    private val _sessions = MutableStateFlow<List<Session>>(emptyList())
    val sessions: StateFlow<List<Session>> = _sessions.asStateFlow()

    private val _sessionsError = MutableStateFlow<String?>(null)
    val sessionsError: StateFlow<String?> = _sessionsError.asStateFlow()

    // Projects for the New session sheet. Loaded only when the sheet opens;
    // nothing here runs while the session list is simply sitting on screen.
    private val _projects = MutableStateFlow<List<Project>>(emptyList())
    val projects: StateFlow<List<Project>> = _projects.asStateFlow()
    private val _projectsLoading = MutableStateFlow(false)
    val projectsLoading: StateFlow<Boolean> = _projectsLoading.asStateFlow()
    private val _projectsError = MutableStateFlow<String?>(null)
    val projectsError: StateFlow<String?> = _projectsError.asStateFlow()
    private val _creatingSession = MutableStateFlow(false)
    val creatingSession: StateFlow<Boolean> = _creatingSession.asStateFlow()
    private val _createSessionError = MutableStateFlow<String?>(null)
    val createSessionError: StateFlow<String?> = _createSessionError.asStateFlow()

    // Folder picker for the New session sheet. Each request carries a
    // sequence number so a slow answer from a folder the reader already left
    // cannot replace the current listing.
    private val _folderListing = MutableStateFlow<FolderListing?>(null)
    val folderListing: StateFlow<FolderListing?> = _folderListing.asStateFlow()
    private val _folderLoading = MutableStateFlow(false)
    val folderLoading: StateFlow<Boolean> = _folderLoading.asStateFlow()
    private val _folderError = MutableStateFlow<String?>(null)
    val folderError: StateFlow<String?> = _folderError.asStateFlow()
    private var folderRequest = 0

    private val _entries = MutableStateFlow<List<TranscriptEntry>>(emptyList())
    val entries: StateFlow<List<TranscriptEntry>> = _entries.asStateFlow()
    // Keys of the entries currently held, kept in step with _entries. Every
    // pull used to rebuild this set from the whole transcript; while a chat
    // streams that ran once a second over a growing list. One lookup per
    // arriving entry replaces it. The index alongside turns a repeated key
    // into the row it already occupies, so a message the bridge is still
    // writing (the newest OpenCode assistant message) replaces itself in
    // place instead of being dropped as a duplicate.
    private val openEntryKeys = HashSet<String>()
    private val openEntryIndex = HashMap<String, Int>()

    /**
     * False until the open chat's first page arrives. An empty [entries] then
     * means "still loading", not "this session has no messages" — the screen
     * must not tell the reader to say hello while the bridge is still down.
     */
    private val _chatLoaded = MutableStateFlow(false)
    val chatLoaded: StateFlow<Boolean> = _chatLoaded.asStateFlow()

    /** A manual chat refresh is in flight; its control shows a spinner. */
    private val _refreshing = MutableStateFlow(false)
    val refreshing: StateFlow<Boolean> = _refreshing.asStateFlow()

    /** Images of the open chat, keyed by the ref their transcript block gave. */
    private val _images = MutableStateFlow<Map<String, ChatImageState>>(emptyMap())
    val images: StateFlow<Map<String, ChatImageState>> = _images.asStateFlow()

    private val _plan = MutableStateFlow<Plan?>(null)
    val plan: StateFlow<Plan?> = _plan.asStateFlow()

    private val _queued = MutableStateFlow<List<QueuedMessage>>(emptyList())
    val queued: StateFlow<List<QueuedMessage>> = _queued.asStateFlow()

    private val _queueSupported = MutableStateFlow(false)
    val queueSupported: StateFlow<Boolean> = _queueSupported.asStateFlow()

    private val _queueBusyId = MutableStateFlow<String?>(null)
    val queueBusyId: StateFlow<String?> = _queueBusyId.asStateFlow()

    private val _notify = MutableStateFlow(prefs.getBoolean("notify", true))
    val notify: StateFlow<Boolean> = _notify.asStateFlow()

    // Off by default: a notification while the app is already open is useful
    // for another session, but it is still a sound and a banner, so the user
    // chooses it explicitly. It only changes how an FCM finish is handled;
    // nothing new polls.
    private val _notifyWhileOpen = MutableStateFlow(prefs.getBoolean("notifyWhileOpen", false))
    val notifyWhileOpen: StateFlow<Boolean> = _notifyWhileOpen.asStateFlow()

    // Sessions whose last finish notification has not been opened. Read once
    // on launch, then kept current by a preference listener (no timer).
    private val _notedSessions = MutableStateFlow(NotedSessions.all(app))
    val notedSessions: StateFlow<Set<String>> = _notedSessions.asStateFlow()

    private val notedListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == NotedSessions.KEY) {
            _notedSessions.value = NotedSessions.all(getApplication())
        }
    }

    // Off by default: keeping the display awake costs battery, so it is only
    // on when the user asks for it, and only while the app window is visible.
    private val _keepScreenOn = MutableStateFlow(prefs.getBoolean("keepScreenOn", false))
    val keepScreenOn: StateFlow<Boolean> = _keepScreenOn.asStateFlow()

    private val _sendError = MutableStateFlow<String?>(null)
    val sendError: StateFlow<String?> = _sendError.asStateFlow()

    private val _sendNotice = MutableStateFlow<SendNotice?>(null)
    val sendNotice: StateFlow<SendNotice?> = _sendNotice.asStateFlow()

    /** A stop request for the open chat is on the wire; its control waits. */
    private val _stopping = MutableStateFlow(false)
    val stopping: StateFlow<Boolean> = _stopping.asStateFlow()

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
    private var streamJob: Job? = null
    private var lastStreamAttemptAt = 0L
    // One conflated "transcript changed" signal per open session, fed by the
    // event stream. A wake sent while no fetch is waiting stays here, so a
    // change is never lost between two fetches.
    private val chatKicks = ConcurrentHashMap<String, Channel<Unit>>()
    // Oldest first; a chat is removed on reopen and re-added on close, so the
    // tail is always the most recently left chat. Passive memory only: no
    // timers, no polling and no network work for a cached chat.
    private val chatCache = LinkedHashMap<String, CachedChat>()
    private var offset = 0L
    private var beforeOffset = -1L
    private var loadingOlder = false
    /** The chat this view model is polling, if any; the screen reads it back. */
    var openSessionId: String? = null
        private set
    // Bumped whenever the open chat is left or replaced. A request that was
    // already on the wire when that happened belongs to the old chat and must
    // not fold its page into the new one — even when the session id matches
    // (back, then straight back into the same chat).
    private var chatGen = 0
    private var activeRemote = false
    private var lastResolveAt = 0L
    private var lastScanAt = 0L
    // The offline retry wait doubles up to a cap; a screen that sits open on
    // an unreachable bridge must not radiate every 12 s forever.
    private var retryBackoff = RETRY_MS
    private var lastLanProbeAt = 0L
    /** False while no activity is visible; the fast poll loops are stopped. */
    private var uiVisible = true

    init {
        knownLan.addAll(loadLan())
        // A saved machine reconnects by itself on launch; the one exception is
        // a deliberate Disconnect, which must stay disconnected until the user
        // pairs or switches again.
        if (activeMachine() != null && !disconnected) startConnectionLoop()

        // Keep the widget and the Quick Settings tile in step with the list
        // the app itself is showing; the background watcher does the same
        // while the app is away.
        viewModelScope.launch {
            combine(_sessions, _connected) { sessions, connected -> sessions to connected }
                .collect { (sessions, connected) ->
                    WidgetStatus.publish(
                        getApplication<Application>(),
                        connected,
                        sessions,
                        activeMachine()?.name,
                    )
                }
        }

        prefs.registerOnSharedPreferenceChangeListener(notedListener)
    }

    override fun onCleared() {
        prefs.unregisterOnSharedPreferenceChangeListener(notedListener)
        super.onCleared()
    }

    private fun activeMachine(): Machine? =
        machines.firstOrNull { it.id == activeMachineId } ?: machines.firstOrNull()

    /** True while a QR/ticket redemption is in flight, to keep buttons still. */
    private var pairing = false

    fun setConnectMode(mode: ConnectMode) {
        _mode.value = mode
        _pairNotice.value = null
    }

    fun updateToken(value: String) {
        _connect.value = _connect.value.copy(token = value, error = null)
    }

    fun updateDuckName(value: String) {
        _connect.value = _connect.value.copy(duckName = value, error = null)
    }

    fun dismissPairNotice() {
        _pairNotice.value = null
    }

    /**
     * The "Add a computer" screen starts from a blank form: the token field
     * there is for the *new* computer, and prefilling the active one would
     * make an accidental tap re-target a computer that is already paired.
     */
    fun startAddingComputer() {
        _mode.value = ConnectMode.Qr
        _pairNotice.value = null
        _connect.value = _connect.value.copy(
            token = "",
            duckName = "",
            busy = false,
            error = null,
        )
    }

    /**
     * Leaving the Add screen without pairing. The blank token in the form
     * belongs to the computer being added; the live connection goes back to
     * the active machine's own token so it can reconnect without a restart.
     */
    fun cancelAddingComputer() {
        val state = _connect.value
        if (!state.paired) return
        val machine = activeMachine() ?: return
        if (state.token.trim() == machine.token) return
        _connect.value = state.copy(
            token = machine.token,
            duckName = machine.duckName,
            busy = false,
            error = null,
        )
        if (!_connected.value) retryConnectionNow()
    }

    /**
     * The token form's one setup step. The token (and optional stable name) are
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
        // Typing the token again should not silently add a second copy of a
        // computer that is already paired with that token.
        val existing = machines.firstOrNull { it.token == token }
        val target = if (existing != null) {
            updateMachine(
                existing.copy(duckName = name ?: existing.duckName),
                activate = true,
            )
        } else {
            val machine = Machine(
                id = UUID.randomUUID().toString(),
                name = "My computer",
                token = token,
                duckName = name ?: "",
                lanUrls = emptyList(),
                origin = null,
            )
            addMachine(machine)
            machine
        }
        activate(target)
        _connect.value = ConnectState(
            token = token,
            duckName = target.duckName,
            paired = true,
            busy = false,
            error = null,
        )
        resetConnection()
        lastResolveAt = 0
        startConnectionLoop()
    }

    /**
     * Redeems a scanned ticket and adopts whatever computer answered. The
     * ticket is single-role: it becomes the active machine as soon as the
     * answer arrives, so the sessions list is live a moment later.
     */
    fun redeemPair(link: PairLink) {
        if (pairing) return
        pairing = true
        _pairBusy.value = true
        _pairNotice.value = null
        viewModelScope.launch {
            val started = System.currentTimeMillis()
            try {
                val result = PairHandshake.redeem(link.origin, link.code, link.name)
                if (result == null) {
                    _pairNotice.value = PairNotice(
                        "That pairing code did not work — it may have expired. Scan the " +
                            "code in the bridge window again, or type the token by hand.",
                        failed = true,
                    )
                    return@launch
                }
                adoptPairing(result)
                _pairNotice.value = PairNotice(
                    if (result.name.isNotBlank()) "Paired with ${result.name}." else "Paired.",
                    failed = false,
                )
            } finally {
                // Leave the spinner visible long enough to read, so a fast
                // grant does not flash the sheet.
                val elapsed = System.currentTimeMillis() - started
                if (elapsed < 400) delay(400 - elapsed)
                pairing = false
                _pairBusy.value = false
            }
        }
    }

    private fun adoptPairing(result: com.clauderemote.app.data.PairResult) {
        val existing = machines.firstOrNull { it.token == result.token }
        val lan = (result.lan + if (Discovery.isLanUrl(result.origin)) listOf(result.origin) else emptyList())
            .filter { Discovery.isLanUrl(it) }
            .distinct()
        val machine = if (existing != null) {
            updateMachine(
                existing.copy(
                    name = result.name.ifBlank { existing.name },
                    token = result.token,
                    lanUrls = (lan + existing.lanUrls).distinct().take(3),
                    origin = result.origin,
                ),
                activate = true,
            )
        } else {
            val machine = Machine(
                id = UUID.randomUUID().toString(),
                name = result.name.ifBlank { "My computer" },
                token = result.token,
                duckName = "",
                lanUrls = lan,
                origin = result.origin,
            )
            addMachine(machine)
            machine
        }
        // The ticket was just answered from this address over the channel it
        // names, so activate() seeds the connection loop with its LAN urls.
        activate(machine)
        _connect.value = ConnectState(
            token = machine.token,
            duckName = machine.duckName,
            paired = true,
            busy = false,
            error = null,
        )
        _mode.value = ConnectMode.Token
        resetConnection()
        lastResolveAt = 0
        startConnectionLoop()
    }

    /** Switches the live connection to another saved computer. */
    fun switchMachine(id: String) {
        val machine = machines.firstOrNull { it.id == id } ?: return
        if (machine.id == activeMachineId && client != null) return
        activate(machine)
        _connect.value = ConnectState(
            token = machine.token,
            duckName = machine.duckName,
            paired = true,
            busy = false,
            error = null,
        )
        _pairNotice.value = null
        resetConnection()
        lastResolveAt = 0
        startConnectionLoop()
    }

    /**
     * Removes a computer. Removing the active one promotes the next saved
     * computer, and removing the last returns to the pair-once screen.
     */
    fun removeMachine(id: String) {
        val remaining = machines.filterNot { it.id == id }
        val removedActive = id == activeMachineId
        machines = remaining
        _machines.value = remaining
        Machines.save(prefs, remaining)
        val next = Machines.activeId(prefs, remaining)
        activeMachineId = next
        _activeMachine.value = next
        Machines.setActive(prefs, next)
        Machines.mirror(prefs, remaining.firstOrNull { it.id == next })
        if (!removedActive) return
        resetConnection()
        val target = remaining.firstOrNull { it.id == next }
        if (target == null) {
            _connect.value = ConnectState() // unpaired
            _mode.value = ConnectMode.Qr
        } else {
            _connect.value = ConnectState(
                token = target.token,
                duckName = target.duckName,
                paired = true,
            )
            knownLan.clear()
            knownLan.addAll(target.lanUrls)
            // The new computer's real addresses replace any the old one left
            // behind in the legacy mirror.
            prefs.edit().putString("lanUrls", JSONArray(target.lanUrls).toString()).apply()
            lastResolveAt = 0
            startConnectionLoop()
        }
    }

    private fun addMachine(machine: Machine) {
        machines = machines + machine
        _machines.value = machines
        Machines.save(prefs, machines)
    }

    private fun updateMachine(machine: Machine, activate: Boolean): Machine {
        machines = machines.map { if (it.id == machine.id) machine else it }
        _machines.value = machines
        Machines.save(prefs, machines)
        if (activate) this.activeMachineId = machine.id
        return machine
    }

    /**
     * Makes [machine] the active one: the machines list, the active id and the
     * legacy keys the watcher/finder/push paths read all move together.
     */
    private fun activate(machine: Machine) {
        activeMachineId = machine.id
        _activeMachine.value = machine.id
        Machines.setActive(prefs, machine.id)
        Machines.mirror(prefs, machine)
        // Pairing or switching is a deliberate "connect", so it also undoes a
        // previous Disconnect and starts from this computer's known addresses
        // instead of whatever the last one left behind.
        if (disconnected) {
            disconnected = false
            prefs.edit().putBoolean("disconnected", false).apply()
        }
        knownLan.clear()
        knownLan.addAll(machine.lanUrls)
    }

    fun disconnect() {
        val machine = activeMachine()
        if (machine != null) {
            // "Disconnect" means stop watching, not forget the computer: the
            // saved token stays so a later Pair brings it straight back.
            Machines.mirror(prefs, null)
        }
        resetConnection()
        // Persisted so a relaunch does not quietly reconnect to the machine
        // the user just disconnected from; a later Pair clears it.
        disconnected = true
        prefs.edit().putBoolean("disconnected", true).apply()
        _connect.value = _connect.value.copy(paired = false, busy = false)
    }

    /** Stops every live loop and forgets the connected client, no storage change. */
    private fun resetConnection() {
        connectionJob?.cancel()
        pollJob?.cancel()
        chatJob?.cancel()
        noticeJob?.cancel()
        lanProbeJob?.cancel()
        streamJob?.cancel()
        client = null
        connectionJob = null
        chatGen += 1
        openSessionId = null
        AppVisibility.openSessionId = null
        activeRemote = false
        _connected.value = false
        _sessions.value = emptyList()
        _entries.value = emptyList()
        openEntryKeys.clear()
        openEntryIndex.clear()
        _chatLoaded.value = false
        _refreshing.value = false
        _plan.value = null
        _queued.value = emptyList()
        _queueSupported.value = false
        _queueBusyId.value = null
        _sessionsError.value = null
        // Cached transcripts belong to the computer that was connected.
        chatCache.clear()
    }

    /**
     * Runs until a candidate answers. The order is deliberate: remembered LAN
     * addresses first (fast, no internet), then the sealed rendezvous records
     * (the bridge's published LAN addresses, then its tunnel), retrying until
     * the bridge is back. A bridge that is off for days needs no re-pairing.
     */
    private fun startConnectionLoop() {
        if (connectionJob?.isActive == true) return
        // While the screen is away the background watcher owns connectivity;
        // a reconnect loop here would only hold the radio awake for nothing.
        if (!uiVisible) return
        // A fresh loop may be chasing a different machine; let it sweep once
        // right away instead of inheriting the previous loop's cooldown.
        lastScanAt = 0
        lastResolveAt = 0
        retryBackoff = RETRY_MS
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
                    Attempt.Unreachable -> {
                        delay(retryBackoff)
                        retryBackoff = minOf(retryBackoff * 2, RETRY_BACKOFF_MAX_MS)
                    }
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
        // The "Add a computer" form clears the token field while it is open;
        // the live connection still belongs to the active machine.
        val token = state.token.trim().ifBlank { activeMachine()?.token.orEmpty() }
        if (token.isBlank()) return Attempt.Unpaired
        var rejected = false
        // LAN addresses cannot answer over cellular; trying them there is only
        // radio time (each probe may wait out its connect timeout).
        val onWifi = Net.hasWifi(getApplication())

        if (onWifi) {
            for (url in knownLan.toList()) {
                when (val result = tryCandidate(token, url)) {
                    Candidate.Connected -> return Attempt.Connected
                    is Candidate.Failed -> rejected = rejected || result.unauthorized
                }
            }
        }

        // The last tunnel URLs this machine was seen at are one cheap probe
        // each. When the tunnel has not changed, the phone reconnects on
        // mobile data without waiting for DuckDNS or ntfy.sh - even if both
        // are slow or filtered. A rejection here only means the old URL was
        // recycled, so it falls through to the rendezvous instead of stopping
        // the loop.
        val machine = activeMachine()
        val cachedTunnels = listOfNotNull(machine?.tunnelUrl, machine?.origin)
            .filter { Discovery.isTunnelUrl(it) }
            .distinct()
        for (url in cachedTunnels) {
            if (tryCandidate(token, url) == Candidate.Connected) return Attempt.Connected
        }

        val now = System.currentTimeMillis()
        if (now - lastResolveAt < RESOLVE_MIN_INTERVAL_MS) {
            return if (rejected) Attempt.Unauthorized else Attempt.Unreachable
        }
        lastResolveAt = now

        val connected = tryChannels(token, state.duckName) { record ->
            rememberTunnel(record)
            val lan = record.lan.filter { Discovery.isLanUrl(it) }.distinct()
            knownLan.addAll(lan)
            if (onWifi) {
                for (url in lan) {
                    when (val result = tryCandidate(token, url)) {
                        Candidate.Connected -> return@tryChannels true
                        is Candidate.Failed -> rejected = rejected || result.unauthorized
                    }
                }
            }
            if (record.url.isNotBlank() && record.url !in cachedTunnels) {
                when (val result = tryCandidate(token, record.url)) {
                    Candidate.Connected -> return@tryChannels true
                    is Candidate.Failed -> rejected = rejected || result.unauthorized
                }
            }
            false
        }
        if (connected) return Attempt.Connected
        // Some ISPs sinkhole public DNS and filter ntfy, which blinds the
        // rendezvous; DHCP can also move the computer at any time. On Wi-Fi,
        // sweep this /24 for the bridge port as a last resort. Only the
        // machine holding this token answers, and a hit is remembered like
        // any other LAN candidate.
        if (onWifi && System.currentTimeMillis() - lastScanAt >= SCAN_INTERVAL_MS) {
            lastScanAt = System.currentTimeMillis()
            when (val result = scanLocal(token)) {
                Candidate.Connected -> return Attempt.Connected
                is Candidate.Failed -> rejected = rejected || result.unauthorized
            }
        }
        return if (rejected) Attempt.Unauthorized else Attempt.Unreachable
    }

    /**
     * Sweeps the phone's own /24 for a bridge that accepts this pairing token,
     * in small parallel batches with short timeouts. A sweep costs a few
     * seconds and only runs when every cheaper route already failed; the
     * caller throttles it to once a minute. A hit is adopted through
     * [tryCandidate], so the address is remembered and the next launch is
     * instant again.
     */
    private suspend fun scanLocal(token: String): Candidate {
        val ip = Net.wifiIpv4(getApplication()) ?: return Candidate.Failed(unauthorized = false)
        val base = ip.substringBeforeLast('.', "")
        if (base.isBlank()) return Candidate.Failed(unauthorized = false)
        val found = coroutineScope {
            var hit: String? = null
            for (start in 1..254 step SCAN_BATCH) {
                val end = minOf(254, start + SCAN_BATCH - 1)
                val jobs = (start..end).map { host ->
                    async(Dispatchers.IO) {
                        val url = "http://$base.$host:$SCAN_PORT"
                        if (BridgeClient(url, token).quickProbe() == ProbeResult.Ok) url else null
                    }
                }
                hit = jobs.firstNotNullOfOrNull { it.await() }
                if (hit != null) break
            }
            hit
        } ?: return Candidate.Failed(unauthorized = false)
        return tryCandidate(token, found)
    }

    /**
     * Queries both stable channels in parallel and hands each authenticated
     * record to [onRecord] the moment it arrives; either channel is enough.
     * A filtered DuckDNS lookup (blocked on some carriers) is cancelled as
     * soon as the ntfy record connects, so it never delays a working record,
     * and a failed first record still waits for the other channel.
     */
    private suspend fun tryChannels(
        token: String,
        duckName: String,
        onRecord: suspend (Discovery.Rendezvous) -> Boolean,
    ): Boolean = coroutineScope {
        val name = Discovery.normalizeName(duckName)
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
        var connected = false
        try {
            for (record in records) {
                if (onRecord(record)) {
                    connected = true
                    break
                }
            }
        } finally {
            jobs.forEach { it.cancel() }
            closer.cancel()
        }
        connected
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
        showSessions(sessions)
        _sessionsError.value = null
        _connect.value = _connect.value.copy(error = null, busy = false)
        _connected.value = true
        rememberOrigin(url)
        if (!activeRemote) rememberLan(url)
        startSessionPolling()
        // A chat left open across a reconnect resumes its own polling too.
        if (uiVisible && chatJob?.isActive != true) {
            openSessionId?.let { startChatPolling(it) }
        }
        // Push is configured on the computer; this phone follows. Adopting a
        // config restarts Firebase, so the registration waits for it. With
        // notifications on, this connection then carries the phone's FCM
        // token; from then on the bridge pushes finishes and nothing polls.
        viewModelScope.launch {
            // A switch or disconnect while this was queued must not configure
            // push for a client that is no longer the live one.
            if (client !== candidate) return@launch
            syncPushConfig(candidate)
            if (_notify.value) PushRegistrar.registerOn(getApplication<Application>(), candidate)
        }
        refreshMachineName(candidate)
    }

    /**
     * A machine paired by token starts out as "My computer". The bridge knows
     * its own name, so ask it once per connection — the switcher reads much
     * better with real names, and a name from the QR ticket is authoritative.
     */
    private fun refreshMachineName(candidate: BridgeClient) {
        val machine = activeMachine() ?: return
        if (machine.name != "My computer" && machine.name.isNotBlank()) return
        viewModelScope.launch {
            val meta = candidate.info() ?: return@launch
            val current = machines.firstOrNull { it.id == machine.id } ?: return@launch
            if (current.name != "My computer") return@launch
            updateMachine(current.copy(name = meta.name), activate = false)
        }
    }

    /** Records where the active machine answered last, for the switcher. */
    private fun rememberOrigin(url: String) {
        val machine = activeMachine() ?: return
        val tunnel = if (Discovery.isTunnelUrl(url)) url else machine.tunnelUrl
        if (machine.origin == url && machine.tunnelUrl == tunnel) return
        updateMachine(machine.copy(origin = url, tunnelUrl = tunnel), activate = false)
    }

    /**
     * The newest authenticated tunnel URL from the rendezvous records is worth
     * remembering even when the connection itself came over the LAN: leaving
     * home later then starts with a direct tunnel probe instead of a lookup.
     */
    private fun rememberTunnel(record: Discovery.Rendezvous) {
        if (!Discovery.isTunnelUrl(record.url)) return
        val machine = activeMachine() ?: return
        if (machine.tunnelUrl == record.url) return
        updateMachine(machine.copy(tunnelUrl = record.url), activate = false)
    }

    /**
     * One place for a successful session list. Besides painting it, this drops
     * bells for sessions that no longer exist, so the small preference set
     * cannot grow forever. It only writes when something is actually stale.
     */
    private fun showSessions(sessions: List<Session>) {
        _sessions.value = sessions
        NotedSessions.retain(getApplication(), sessions.mapTo(HashSet()) { it.sessionId })
    }

    private fun startSessionPolling() {
        pollJob?.cancel()
        // A stream opened against an older client must not outlive the switch.
        streamJob?.cancel()
        lastStreamAttemptAt = 0
        // The screen may have gone away while a connection was being adopted;
        // the background watcher owns polling then, not this view model.
        if (!uiVisible) return
        pollJob = viewModelScope.launch {
            var quietMs = SESSION_POLL_FAST_MS
            var signature = ""
            while (true) {
                // With the stream live its events are the source of truth; a
                // timer fetch here would only duplicate what it already
                // delivers. Without a stream this loop does the looking.
                if (streamJob?.isActive != true && !refreshSessions()) {
                    // The connection loop owns recovery and adopt() restarts
                    // this loop; nothing more should touch the dead client.
                    chatJob?.cancel()
                    streamJob?.cancel()
                    break
                }
                maybeProbeLan()
                maybeStartSessionStream()
                val sessions = _sessions.value
                val busy = sessions.any { it.status == "busy" }
                val nowSignature = sessions.joinToString("|") { "${it.sessionId}:${it.status}" }
                val changed = nowSignature != signature
                signature = nowSignature
                val streamed = streamJob?.isActive == true
                val idleCap = when {
                    // With a live stream updates arrive on their own; the
                    // poll loop is only a liveness check.
                    streamed -> SESSION_POLL_STREAMED_MS
                    !activeRemote -> SESSION_POLL_FAST_MS
                    else -> SESSION_POLL_IDLE_MS
                }
                quietMs = if (!streamed && (busy || changed)) {
                    SESSION_POLL_FAST_MS
                } else {
                    (quietMs * 2).coerceAtMost(idleCap)
                }
                delay(quietMs)
            }
        }
    }

    /**
     * The live stream is the primary source while the screen is open; the poll
     * loop above stays as the safety net. A stream that ended (a network
     * switch, a closed tunnel) is retried at most once a minute, so a bridge
     * without /api/events is not hammered and a flaky link keeps its polling.
     */
    private fun maybeStartSessionStream() {
        if (!uiVisible || client == null || streamJob?.isActive == true) return
        val now = System.currentTimeMillis()
        if (now - lastStreamAttemptAt < STREAM_RETRY_MS) return
        val c = client ?: return
        val chatFilter = openSessionId.orEmpty()
        lastStreamAttemptAt = now
        streamJob = viewModelScope.launch {
            try {
                c.streamSessions(
                    chatFilter = chatFilter,
                    onChat = { id ->
                        if (client === c && id == chatFilter && id == openSessionId) {
                            chatKicks.computeIfAbsent(id) { Channel(Channel.CONFLATED) }
                                .trySend(Unit)
                            if (_queued.value.isNotEmpty() && _queueBusyId.value == null) {
                                loadQueue(id)
                            }
                        }
                    },
                    onQueue = { id, items ->
                        if (
                            client === c &&
                            id == chatFilter &&
                            id == openSessionId &&
                            _queueBusyId.value == null
                        ) {
                            _queued.value = items
                            _queueSupported.value = true
                        }
                    },
                ) { sessions ->
                    // An event from a stream whose machine was switched away
                    // from must not overwrite the new machine's list.
                    if (client !== c) return@streamSessions
                    showSessions(sessions)
                    _sessionsError.value = null
                    _connected.value = true
                }
            } catch (err: CancellationException) {
                throw err
            } catch (_: Throwable) {
                // The stream ended; the polling safety net notices and retries.
            }
        }
    }

    /**
     * Reopens the event stream with the chat currently on screen as its
     * filter. Switching chats (or returning to the list) changes which chat
     * events the bridge should send, so the old subscription is replaced
     * immediately rather than waiting for it to die of a timeout.
     */
    private fun restartSessionStream() {
        streamJob?.cancel()
        streamJob = null
        lastStreamAttemptAt = 0
        if (uiVisible) maybeStartSessionStream()
    }

    /** One session-list look; false means it failed and the caller should check the stream. */
    suspend fun refreshSessions(): Boolean {
        val c = client ?: return false
        try {
            val sessions = c.sessions()
            // A machine switch or a disconnect while this request was on the
            // wire must not paint the old machine's list onto the new state.
            if (client !== c) return false
            showSessions(sessions)
            _sessionsError.value = null
            _connected.value = true
            return true
        } catch (err: Throwable) {
            // Cancellation means the screen went away, not that the bridge
            // died; reporting it as a failure would trip the reconnect path.
            if (err is CancellationException) throw err
            if (client !== c) return false
            // While the live stream is healthy it is the source of truth; one
            // failed safety poll must not take the screen down.
            if (streamJob?.isActive != true) {
                _connected.value = false
                _sessionsError.value = "Waiting for your bridge…"
                startConnectionLoop()
            }
            return false
        }
    }

    /**
     * While connected through the tunnel, check now and then whether the LAN
     * address answers again (you came home, Wi-Fi came back). Switching back
     * keeps chat traffic off the internet and off the tunnel entirely.
     */
    private fun maybeProbeLan() {
        if (!activeRemote || knownLan.isEmpty() || lanProbeJob?.isActive == true) return
        // With no Wi-Fi connected a LAN address cannot answer; the probe would
        // just hold the radio awake for nothing.
        if (!Net.hasWifi(getApplication())) return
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
                showSessions(sessions)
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
        // The machines list carries the same addresses, for the next time this
        // computer becomes active again.
        val machine = activeMachine() ?: return
        if (machine.lanUrls == lan) return
        updateMachine(machine.copy(lanUrls = lan), activate = false)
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
     * Push is configured on the computer — the tray attaches the service key
     * and the app config. When a bridge serves a config for a different
     * Firebase project than the one this phone holds, adopt it silently. The
     * sealed channel is what makes handing over a client config safe; the
     * service key never leaves the computer.
     */
    private suspend fun syncPushConfig(candidate: BridgeClient) {
        val remote = candidate.pushConfig() ?: return
        val remoteProject = runCatching {
            org.json.JSONObject(remote).optJSONObject("project_info")?.optString("project_id")
        }.getOrNull()
        if (remoteProject.isNullOrBlank()) return
        if (remoteProject == Push.projectId(getApplication())) return
        val problem = Push.configure(getApplication(), remote)
        if (problem != null) {
            Log.w("ClaudeRemote", "push config from the computer was rejected: $problem")
        }
    }

    /** The computer's push setup, as the Settings screen shows it. */
    suspend fun pushInfo(): PushInfo? = client?.pushStatus()

    /** Settings' "Check now": pull the app config and report whether it moved. */
    suspend fun pullPushConfig(): Boolean {
        val candidate = client ?: return false
        val before = Push.projectId(getApplication())
        syncPushConfig(candidate)
        return Push.projectId(getApplication()) != before
    }

    fun setKeepScreenOn(enabled: Boolean) {
        prefs.edit().putBoolean("keepScreenOn", enabled).apply()
        _keepScreenOn.value = enabled
    }

    /** Loads recent Claude, Codex and OpenCode workspaces for the sheet. */
    fun loadProjects() {
        resetFolderBrowser()
        if (_projectsLoading.value) return
        _projectsLoading.value = true
        _projectsError.value = null
        _createSessionError.value = null
        viewModelScope.launch {
            val c = client
            if (c == null) {
                _projectsError.value = "Not connected to your computer."
                _projectsLoading.value = false
                return@launch
            }
            try {
                val list = c.projects()
                if (client === c) {
                    _projects.value = list
                    _projectsError.value = null
                }
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                if (client === c) {
                    _projectsError.value = err.message ?: "Could not load projects."
                }
            } finally {
                _projectsLoading.value = false
            }
        }
    }

    /**
     * Opens one directory in the New session folder picker. A blank path
     * starts at the computer's home folder.
     */
    fun loadFolder(path: String) {
        val request = ++folderRequest
        _folderLoading.value = true
        _folderError.value = null
        viewModelScope.launch {
            val c = client
            if (c == null) {
                if (request == folderRequest) {
                    _folderError.value = "Not connected to your computer."
                    _folderLoading.value = false
                }
                return@launch
            }
            try {
                val listing = c.folders(path)
                if (request == folderRequest && client === c) {
                    _folderListing.value = listing
                    _folderError.value = null
                }
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                if (request == folderRequest && client === c) {
                    _folderError.value = err.message ?: "Could not open this folder."
                }
            } finally {
                if (request == folderRequest) _folderLoading.value = false
            }
        }
    }

    /** Clears the previous picker session when the sheet opens again. */
    fun resetFolderBrowser() {
        folderRequest += 1
        _folderListing.value = null
        _folderLoading.value = false
        _folderError.value = null
    }

    /**
     * Creates a Claude, Codex or OpenCode session in [directory] and hands it
     * back on the main thread. The sheet stays open on failure and shows
     * [createSessionError].
     */
    fun createNewSession(
        kind: String,
        directory: String,
        title: String,
        message: String,
        onCreated: (Session?) -> Unit,
    ) {
        if (_creatingSession.value) return
        _creatingSession.value = true
        _createSessionError.value = null
        viewModelScope.launch {
            var created: Session? = null
            var failure: String? = null
            val c = client
            if (c == null) {
                failure = "Not connected to your computer."
            } else {
                try {
                    val session = c.createSession(
                        kind = kind,
                        directory = directory.trim(),
                        title = title.trim().take(120).ifBlank { null },
                        message = message.trim().take(100_000).ifBlank { null },
                    )
                    if (client === c) {
                        showSessions(listOf(session) + _sessions.value.filterNot {
                            it.sessionId == session.sessionId
                        })
                        _sessionsError.value = null
                        _connected.value = true
                        created = session
                    } else {
                        failure = "The connection changed. Try again."
                    }
                } catch (err: CancellationException) {
                    throw err
                } catch (err: Throwable) {
                    failure = err.message ?: "Could not create the session."
                }
            }
            _creatingSession.value = false
            _createSessionError.value = failure
            onCreated(created)
        }
    }

    /**
     * Background notifications are opt-out. The watcher service reads the same
     * preferences, so it keeps working while this screen is closed.
     */
    fun setNotificationsEnabled(enabled: Boolean) {
        prefs.edit().putBoolean("notify", enabled).apply()
        _notify.value = enabled
        // Turning notifications on now should start pushes now, over the live
        // connection, rather than waiting for the next reconnect.
        val c = client
        if (enabled && c != null) {
            viewModelScope.launch { PushRegistrar.registerOn(getApplication(), c) }
        }
    }

    /** Allow finish notifications while an activity is visible. */
    fun setNotifyWhileOpen(enabled: Boolean) {
        prefs.edit().putBoolean("notifyWhileOpen", enabled).apply()
        _notifyWhileOpen.value = enabled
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
            streamJob?.cancel()
            streamJob = null
            if (!_connected.value) connectionJob?.cancel()
            return
        }
        if (_connect.value.paired && !_connected.value) startConnectionLoop()
        if (client != null) {
            startSessionPolling()
            openSessionId?.let { startChatPolling(it) }
        }
    }

    /**
     * Saves the open chat before it is replaced or closed. Only a chat that
     * has actually loaded is kept, and one holding more than
     * [MAX_CACHED_CHAT_ENTRIES] rows is skipped so a long history cannot pin
     * unbounded memory.
     */
    private fun rememberOpenChat() {
        val id = openSessionId ?: return
        if (!_chatLoaded.value) return
        val entries = _entries.value
        chatCache.remove(id)
        if (entries.size > MAX_CACHED_CHAT_ENTRIES) return
        chatCache[id] = CachedChat(
            entries = entries,
            offset = offset,
            beforeOffset = beforeOffset,
            plan = _plan.value,
            inbound = _inbound.value,
            queued = _queued.value,
            queueSupported = _queueSupported.value,
        )
        while (chatCache.size > MAX_CACHED_CHATS) {
            val oldest = chatCache.keys.firstOrNull() ?: break
            chatCache.remove(oldest)
        }
    }

    fun openChat(sessionId: String) {
        // Opening the chat is reading the update: drop its bell and any
        // notification still sitting in the shade.
        Notifications.cancel(getApplication(), sessionId)
        // Snapshot the chat being left before its state is overwritten.
        rememberOpenChat()
        chatGen += 1
        openSessionId = sessionId
        AppVisibility.openSessionId = sessionId
        val isCodex = sessionId.startsWith("codex:")
        val cached = chatCache.remove(sessionId)
        if (cached != null) {
            // Paint the recent transcript immediately; the poll below still
            // runs as usual and pulls only what arrived since the snapshot.
            _entries.value = cached.entries
            openEntryKeys.clear()
            openEntryIndex.clear()
            cached.entries.forEachIndexed { i, entry ->
                val key = entryKey(entry)
                if (openEntryKeys.add(key)) openEntryIndex[key] = i
            }
            offset = cached.offset
            beforeOffset = cached.beforeOffset
            _chatLoaded.value = true
            _plan.value = cached.plan
            _inbound.value = cached.inbound
            _queued.value = cached.queued
            _queueSupported.value = cached.queueSupported
        } else {
            _entries.value = emptyList()
            openEntryKeys.clear()
            openEntryIndex.clear()
            _chatLoaded.value = false
            _plan.value = null
            _inbound.value = null
            _queued.value = emptyList()
            _queueSupported.value = isCodex
            // -1 asks the bridge for the newest entries, so a long transcript
            // opens at the live end instead of replaying from the first message.
            offset = -1
            beforeOffset = -1
        }
        _images.value = emptyMap()
        loadingOlder = false
        _refreshing.value = false
        _queueBusyId.value = null
        _sendError.value = null
        _sendNotice.value = null
        _stopping.value = false
        startChatPolling(sessionId)
        restartSessionStream()
        if (isCodex) loadQueue(sessionId)
    }

    /**
     * Resolves a session the list does not carry — a subagent older than the
     * newest list page. The callback runs on the main dispatcher so it can
     * navigate straight into the chat.
     */
    fun sessionInfo(sessionId: String, onResult: (Session?) -> Unit) {
        val c = client
        if (c == null) {
            onResult(null)
            return
        }
        viewModelScope.launch {
            val session = runCatching { c.session(sessionId) }.getOrNull()
            onResult(session)
        }
    }

    /**
     * The transcript poll loop for the open chat. Split from [openChat] so a
     * return from the background resumes polling without discarding the
     * reader's place; the offset continues where the last page ended.
     */
    private fun startChatPolling(sessionId: String) {
        chatJob?.cancel()
        // A stale caller (a slow send or manual refresh whose chat has since
        // been left) must not restart a loop for a chat nothing is showing.
        if (!uiVisible || openSessionId != sessionId) return
        chatJob = viewModelScope.launch {
            var quietMs = CHAT_POLL_FAST_MS
            var failures = 0
            while (true) {
                if (client == null) break
                val pull = pullTranscript(sessionId)
                if (pull == Pull.Failed) {
                    // A single failed request — a Wi-Fi blip, a doze window, a
                    // bridge restart — must not end this chat's updates for
                    // good. That froze the open chat on its last page while
                    // the session kept working, which reads as auto-scroll
                    // dying. Back off a little, then try again; a reconnect
                    // swaps the client under us and the next pass uses it.
                    failures += 1
                    val backoff = CHAT_POLL_FAST_MS * (1L shl failures.coerceAtMost(3))
                    delay(backoff.coerceAtMost(CHAT_RETRY_MAX_MS))
                    continue
                }
                failures = 0
                if (pull == Pull.Reset || pull == Pull.More) {
                    // The page ended mid-transcript — a shrunken/replaced
                    // transcript just reset the cursor, or a backlog longer
                    // than one page is still waiting. Fetch the next piece
                    // right away instead of waiting for an event that may
                    // never come (a finished run wakes no one).
                    continue
                }
                val fresh = pull == Pull.Fresh
                if (streamJob?.isActive == true) {
                    // The bridge watches this transcript itself and announces
                    // every change on the stream, so there is nothing to poll
                    // for: wait for that announcement instead. The timeout is
                    // a safety net — an older bridge never sends chat events,
                    // and a dead stream ends this wait and falls back to the
                    // cadence below.
                    val kick = chatKicks.computeIfAbsent(sessionId) {
                        Channel(Channel.CONFLATED)
                    }
                    withTimeoutOrNull(CHAT_STREAM_IDLE_MS) { kick.receive() }
                    continue
                }
                val busy = _sessions.value.any {
                    it.sessionId == sessionId && it.status == "busy"
                }
                val idleCap = if (activeRemote) CHAT_POLL_IDLE_MS else CHAT_POLL_FAST_MS
                quietMs = if (busy || fresh) {
                    CHAT_POLL_FAST_MS
                } else {
                    (quietMs * 2).coerceAtMost(idleCap)
                }
                delay(quietMs)
            }
        }
    }

    /**
     * Fetches the queued submissions the Codex app-server holds for this
     * thread. Queue controls are optional: an older Codex build answers
     * `supported=false`, which hides the edit/delete affordances instead of
     * turning an auxiliary feature into a connection error.
     */
    private fun loadQueue(sessionId: String) {
        if (!sessionId.startsWith("codex:")) return
        val c = client ?: return
        val gen = chatGen
        viewModelScope.launch {
            val snapshot = runCatching { c.queue(sessionId) }.getOrNull() ?: return@launch
            if (gen != chatGen || openSessionId != sessionId) return@launch
            _queued.value = snapshot.items
            _queueSupported.value = snapshot.supported
        }
    }

    /** One transcript page's outcome, for the poll loop and manual refresh. */
    private enum class Pull { Failed, Quiet, Fresh, Reset, More }

    /** Fetches the next page for the open chat and folds it into [entries]. */
    private suspend fun pullTranscript(sessionId: String): Pull {
        val c = client ?: return Pull.Failed
        val gen = chatGen
        if (openSessionId != sessionId) return Pull.Failed
        var fresh = false
        var reset = false
        var more = false
        val ok = runCatching { c.transcript(sessionId, offset) }
            .onSuccess { page ->
                // The reader may have left or swapped chats while this page
                // was on the wire; a stale page must never touch the next
                // chat's entries or its cursor.
                if (gen != chatGen || openSessionId != sessionId) return@onSuccess
                if (page.nextOffset < offset) {
                    // The transcript was replaced or truncated. Reopen at the
                    // live end on the next pass instead of replaying a long
                    // file from the beginning.
                    offset = -1
                    beforeOffset = -1
                    _entries.value = emptyList()
                    openEntryKeys.clear()
                    openEntryIndex.clear()
                    reset = true
                } else {
                    if (page.entries.isNotEmpty()) {
                        val current = _entries.value
                        var updated: MutableList<TranscriptEntry>? = null
                        val added = ArrayList<TranscriptEntry>()
                        for (entry in page.entries) {
                            val key = entryKey(entry)
                            if (openEntryKeys.add(key)) {
                                added += entry
                                continue
                            }
                            // A row the bridge rewrote (an OpenCode message
                            // that was still being written) takes the place
                            // it already holds instead of being dropped as
                            // a repeat.
                            val idx = openEntryIndex[key] ?: continue
                            if (idx >= current.size || current[idx] == entry) continue
                            val list = updated ?: current.toMutableList().also { updated = it }
                            list[idx] = entry
                        }
                        if (updated != null || added.isNotEmpty()) {
                            val base = updated ?: current
                            _entries.value = if (added.isEmpty()) base else base + added
                            for ((i, entry) in added.withIndex()) {
                                openEntryIndex[entryKey(entry)] = current.size + i
                            }
                            fresh = true
                        }
                    }
                    offset = page.nextOffset
                    more = page.more
                }
                if (page.beforeOffset >= 0) beforeOffset = page.beforeOffset
                // Live pages always carry `plan` (null when the session has
                // none). Honor an explicit null so a plan the bridge dropped —
                // e.g. a rejected update_plan call — does not stay on screen;
                // an older bridge that omits the key leaves the last one alone.
                if (page.planProvided) _plan.value = page.plan
                page.inbound?.let { _inbound.value = it }
                // The bridge answered: an empty transcript now really is empty.
                _chatLoaded.value = true
            }
            .isSuccess
        return when {
            !ok -> Pull.Failed
            reset -> Pull.Reset
            more -> Pull.More
            fresh -> Pull.Fresh
            else -> Pull.Quiet
        }
    }

    /**
     * Manual refresh from the chat: pulls the newest page right away instead of
     * waiting out the poll cadence, and while the bridge is down retries the
     * connection immediately instead of waiting out its retry delay.
     */
    fun refreshChat() {
        val sessionId = openSessionId ?: return
        if (_refreshing.value) return
        retryConnectionNow()
        _refreshing.value = true
        chatJob?.cancel()
        chatJob = null
        val gen = chatGen
        viewModelScope.launch {
            try {
                if (client != null) {
                    if (_queueBusyId.value == null) loadQueue(sessionId)
                    val pull = pullTranscript(sessionId)
                    // The chat was left while this request was in flight;
                    // its outcome belongs to a chat nothing is showing now.
                    if (gen != chatGen) return@launch
                    if (pull == Pull.Failed && streamJob?.isActive != true) {
                        _connected.value = false
                        _sessionsError.value = "Waiting for your bridge…"
                        startConnectionLoop()
                    } else {
                        // Pick the poll loop back up from the refreshed offset.
                        startChatPolling(sessionId)
                    }
                }
            } finally {
                if (gen == chatGen) _refreshing.value = false
            }
        }
    }

    /**
     * Manual refresh from the session list: a live connection reloads its
     * sessions; a bridge that is down gets an immediate connection attempt.
     */
    fun refreshNow() {
        if (_connect.value.paired && !_connected.value) {
            retryConnectionNow()
        } else {
            viewModelScope.launch { refreshSessions() }
        }
    }

    /** Skips the retry wait after a manual Refresh while the bridge is down. */
    private fun retryConnectionNow() {
        if (!_connect.value.paired || _connected.value) return
        connectionJob?.cancel()
        connectionJob = null
        // Force a fresh rendezvous lookup, not the cached record from minutes ago.
        lastResolveAt = 0
        startConnectionLoop()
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
        val gen = chatGen
        viewModelScope.launch {
            runCatching { c.transcript(sessionId, offset = 0, before = cursor) }
                .onSuccess { page ->
                    // Reopening the same chat (or leaving it) while this page
                    // was in flight resets the list; the stale page would
                    // otherwise prepend itself into a fresh transcript with a
                    // gap the reader can never fetch across.
                    if (gen != chatGen || openSessionId != sessionId) return@onSuccess
                    val older = page.entries.filter { openEntryKeys.add(entryKey(it)) }
                    if (older.isNotEmpty()) {
                        _entries.value = older + _entries.value
                        // Every held row moved down by the prepend; rebuild
                        // the key index once, here, where it is rare.
                        openEntryIndex.clear()
                        _entries.value.forEachIndexed { i, entry ->
                            openEntryIndex[entryKey(entry)] = i
                        }
                    }
                    beforeOffset = if (page.beforeOffset >= 0) page.beforeOffset else 0
                }
            if (gen == chatGen) loadingOlder = false
        }
    }

    fun closeChat() {
        rememberOpenChat()
        chatGen += 1
        chatJob?.cancel()
        chatJob = null
        openSessionId?.let { chatKicks.remove(it) }
        openSessionId = null
        AppVisibility.openSessionId = null
        _queueBusyId.value = null
        _images.value = emptyMap()
        _refreshing.value = false
        restartSessionStream()
    }

    /**
     * Loads one image for the open chat, in response to a tap on its
     * placeholder. A second tap while it is loading or shown does nothing; a
     * failed load leaves the placeholder so tapping again retries.
     */
    fun loadImage(ref: String) {
        if (ref.isBlank()) return
        val c = client ?: return
        val sessionId = openSessionId ?: return
        val current = _images.value[ref]
        if (current is ChatImageState.Loading || current is ChatImageState.Ready) return
        _images.value = _images.value + (ref to ChatImageState.Loading)
        viewModelScope.launch {
            val state = runCatching {
                val payload = c.image(sessionId, ref)
                withContext(Dispatchers.IO) {
                    val bitmap = decodeImage(payload.bytes)
                    if (bitmap == null) {
                        ChatImageState.Failed("This image could not be read.")
                    } else {
                        val cached = cacheShareImage(getApplication(), payload.bytes, payload.mime)
                        ChatImageState.Ready(
                            bitmap = bitmap,
                            shareFile = cached?.first,
                            mime = cached?.second ?: "image/png",
                        )
                    }
                }
            }.fold(
                onSuccess = { it },
                onFailure = { err ->
                    ChatImageState.Failed(err.message ?: "Could not load the image.")
                },
            )
            // The screen may have moved to another chat while this loaded.
            if (openSessionId != sessionId) return@launch
            _images.value = trimImages(_images.value + (ref to state))
        }
    }

    private fun trimImages(images: Map<String, ChatImageState>): Map<String, ChatImageState> {
        val ready = images.entries.filter { it.value is ChatImageState.Ready }
        if (ready.size <= MAX_CACHED_IMAGES) return images
        val drop = ready.take(ready.size - MAX_CACHED_IMAGES).mapTo(HashSet()) { it.key }
        return images.filterKeys { it !in drop }
    }

    /**
     * Sends a prompt to the open chat. False means nothing was sent — the
     * caller keeps the typed text (and any attached photo) instead of losing
     * it to a message that never left the phone.
     */
    fun send(text: String): Boolean {
        val c = client ?: run {
            _sendError.value = "Not connected to the bridge"
            return false
        }
        val sessionId = openSessionId ?: return false
        if (text.isBlank()) return false
        _sendError.value = null
        _sendNotice.value = null
        val gen = chatGen
        viewModelScope.launch {
            runCatching { c.send(sessionId, text.trim()) }
                .onSuccess { result ->
                    // The chat was left while the request was on the wire; its
                    // notice belongs to the chat that sent it, not this one.
                    if (gen != chatGen) return@onSuccess
                    result.inbound?.let { _inbound.value = it }
                    result.queue?.let { _queued.value = it }
                    result.queueSupported?.let { _queueSupported.value = it }
                    // Claude Code may keep a peer message for review and Codex
                    // may steer it into the running turn or queue it behind
                    // that turn; say which happened, so a prompt never
                    // silently disappears or looks steered when it queued.
                    val queued = result.delivery == "queued"
                    val steered = result.delivery == "steered"
                    val held = result.delivery != "direct" && !queued && !steered
                    _sendNotice.value = when {
                        steered -> SendNotice(
                            "Steered into the running turn.",
                            held = false,
                        )
                        queued -> SendNotice(
                            "Queued — Codex will run it after the current turn finishes.",
                            held = false,
                            queued = true,
                        )
                        held -> SendNotice(
                            "Sent, but Claude Code is holding this message for " +
                                "cross-session review. Turn on auto-delivery below, or " +
                                "press Deliver in Claude Desktop.",
                            held = true,
                        )
                        else -> SendNotice("Delivered to the session.", held = false)
                    }
                    noticeJob?.cancel()
                    noticeJob = viewModelScope.launch {
                        delay(if (held) 20_000 else if (queued) 12_000 else 8_000)
                        if (gen == chatGen) _sendNotice.value = null
                    }
                    // A sent prompt starts a turn. Poll fast now instead of
                    // waiting out an idle backoff on the current session.
                    if (uiVisible) {
                        startSessionPolling()
                        startChatPolling(sessionId)
                    }
                }
                .onFailure { if (gen == chatGen) _sendError.value = it.message ?: "Send failed" }
        }
        return true
    }

    /**
     * Stops the open session's running turn through the bridge's official
     * control path. The outcome is reported above the composer; on success
     * the session list and transcript refresh right away so the status
     * catches up without waiting out the poll cadence.
     */
    fun stop() {
        val c = client ?: run {
            _sendError.value = "Not connected to the bridge"
            return
        }
        val sessionId = openSessionId ?: return
        if (_stopping.value) return
        _stopping.value = true
        _sendError.value = null
        _sendNotice.value = null
        val gen = chatGen
        viewModelScope.launch {
            var stopped = false
            try {
                runCatching { c.stopSession(sessionId) }
                    .onSuccess {
                        stopped = true
                        if (gen != chatGen) return@onSuccess
                        _sendNotice.value = SendNotice("Stop requested.", held = false)
                        noticeJob?.cancel()
                        noticeJob = viewModelScope.launch {
                            delay(8_000)
                            if (gen == chatGen) _sendNotice.value = null
                        }
                    }
                    .onFailure { err ->
                        if (gen == chatGen) {
                            _sendError.value = err.message ?: "Could not stop the session"
                        }
                    }
            } finally {
                if (gen == chatGen) _stopping.value = false
            }
            if (stopped && uiVisible && gen == chatGen) {
                refreshSessions()
                startSessionPolling()
                startChatPolling(sessionId)
            }
        }
    }

    /**
     * Edits one queued Codex submission in place. The bubble updates at once
     * and returns to its old text if the app-server refuses the change (the
     * prompt may have started running in the meantime).
     */
    fun editQueued(queuedId: String, text: String): Boolean {
        val message = text.trim()
        val sessionId = openSessionId ?: return false
        val c = client ?: run {
            _sendError.value = "Not connected to the bridge"
            return false
        }
        if (!sessionId.startsWith("codex:") || queuedId.isBlank() || message.isEmpty()) return false
        val before = _queued.value
        if (before.none { it.id == queuedId }) return false
        _sendError.value = null
        _queueBusyId.value = queuedId
        _queued.value = before.map {
            if (it.id == queuedId) it.copy(text = message) else it
        }
        val gen = chatGen
        viewModelScope.launch {
            runCatching { c.updateQueued(sessionId, queuedId, message) }
                .onSuccess { snapshot ->
                    if (gen != chatGen || openSessionId != sessionId) return@onSuccess
                    _queued.value = snapshot.items
                    _queueSupported.value = snapshot.supported
                }
                .onFailure { err ->
                    if (gen != chatGen || openSessionId != sessionId) return@onFailure
                    _queued.value = before
                    _sendError.value = err.message ?: "Could not edit the queued message"
                    loadQueue(sessionId)
                }
            if (gen == chatGen && openSessionId == sessionId && _queueBusyId.value == queuedId) {
                _queueBusyId.value = null
            }
        }
        return true
    }

    /** Deletes one queued Codex submission before the turn reaches it. */
    fun deleteQueued(queuedId: String): Boolean {
        val sessionId = openSessionId ?: return false
        val c = client ?: run {
            _sendError.value = "Not connected to the bridge"
            return false
        }
        if (!sessionId.startsWith("codex:") || queuedId.isBlank()) return false
        val before = _queued.value
        if (before.none { it.id == queuedId }) return false
        _sendError.value = null
        _queueBusyId.value = queuedId
        _queued.value = before.filterNot { it.id == queuedId }
        val gen = chatGen
        viewModelScope.launch {
            runCatching { c.deleteQueued(sessionId, queuedId) }
                .onSuccess { snapshot ->
                    if (gen != chatGen || openSessionId != sessionId) return@onSuccess
                    _queued.value = snapshot.items
                    _queueSupported.value = snapshot.supported
                }
                .onFailure { err ->
                    if (gen != chatGen || openSessionId != sessionId) return@onFailure
                    _queued.value = before
                    _sendError.value = err.message ?: "Could not delete the queued message"
                    loadQueue(sessionId)
                }
            if (gen == chatGen && openSessionId == sessionId && _queueBusyId.value == queuedId) {
                _queueBusyId.value = null
            }
        }
        return true
    }

    /**
     * Answers an OpenCode question form. Unlike [send], this resolves the
     * waiting tool call instead of starting another turn, so the agent can
     * continue with the answer it asked for.
     */
    fun answerForm(formId: String, answer: Map<String, Any>): Boolean {
        val c = client ?: run {
            _sendError.value = "Not connected to the bridge"
            return false
        }
        val sessionId = openSessionId ?: return false
        if (formId.isBlank() || answer.isEmpty()) return false
        _sendError.value = null
        val gen = chatGen
        viewModelScope.launch {
            runCatching { c.answerForm(sessionId, formId, answer) }
                .onSuccess {
                    if (gen != chatGen) return@onSuccess
                    // The form reply wakes the tool; its result reaches the
                    // transcript through the chat event. Pull once now so the
                    // card does not linger until the next idle tick.
                    if (uiVisible) startChatPolling(sessionId)
                }
                .onFailure {
                    if (gen == chatGen) _sendError.value = it.message ?: "Could not answer the question"
                }
        }
        return true
    }

    /**
     * Uploads a photo picked in the chat and returns its path on the computer.
     * The caller owns the progress UI, so a failure surfaces there instead of
     * in the shared send-error slot.
     */
    suspend fun uploadPhoto(bytes: ByteArray): String {
        val c = client ?: error("Not connected to the bridge")
        return c.uploadImage(bytes)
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
        val gen = chatGen
        viewModelScope.launch {
            runCatching { c.enablePeerInbound(sessionId) }
                .onSuccess { policy ->
                    // A leave-and-return while the write was on the wire must
                    // not paint the old chat's answer onto the new one.
                    if (gen != chatGen) return@onSuccess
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
                        if (gen == chatGen) _sendNotice.value = null
                    }
                }
                .onFailure { if (gen == chatGen) _sendError.value = it.message ?: "Could not enable auto-delivery" }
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
        const val RETRY_BACKOFF_MAX_MS = 120_000L
        const val RESOLVE_MIN_INTERVAL_MS = 20_000L
        // A fallback /24 sweep is radio work; once a minute is plenty, and
        // the reconnect backoff stretches that further while the bridge is gone.
        const val SCAN_INTERVAL_MS = 60_000L
        const val SCAN_BATCH = 48
        const val SCAN_PORT = 8787
        const val LAN_PROBE_INTERVAL_MS = 60_000L

        // Foreground poll cadence. Busy or changing state polls fast; a quiet
        // screen backs off — but only through the tunnel, where every request
        // costs radio time. On the LAN the fast cadence is cheap and stays.
        const val SESSION_POLL_FAST_MS = 2_000L
        const val SESSION_POLL_IDLE_MS = 10_000L
        // While the SSE stream is live the poll loop only verifies liveness.
        const val SESSION_POLL_STREAMED_MS = 30_000L
        const val STREAM_RETRY_MS = 60_000L
        const val CHAT_POLL_FAST_MS = 1_500L
        const val CHAT_POLL_IDLE_MS = 8_000L
        // A failed chat fetch is retried, not fatal; the wait grows to this cap.
        const val CHAT_RETRY_MAX_MS = 12_000L
        // While streamed, a chat is fetched only when the bridge says its
        // transcript changed; this long timeout just keeps a safety refresh.
        const val CHAT_STREAM_IDLE_MS = 60_000L
    }
}

/**
 * Decodes an image for the chat, halving its resolution until its long side
 * fits a phone screen. Screenshots are often far wider than the display, and
 * the full-size bitmap would cost several times the memory for no visible gain.
 */
private fun decodeImage(bytes: ByteArray): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    var sample = 1
    val longSide = maxOf(bounds.outWidth, bounds.outHeight)
    while (longSide / sample > IMAGE_MAX_SIDE) sample *= 2
    return BitmapFactory.decodeByteArray(
        bytes,
        0,
        bytes.size,
        BitmapFactory.Options().apply { inSampleSize = sample },
    )
}

/**
 * Keeps the untouched image in the app cache so the share sheet can hand
 * another app the original file instead of the downscaled preview bitmap.
 * Returns the cached file and the normalised MIME type, or null for formats
 * this app does not know how to label (the caller then shares a PNG fallback).
 */
private fun cacheShareImage(app: Application, bytes: ByteArray, mime: String): Pair<File, String>? {
    val (ext, normalized) = when (mime.trim().lowercase()) {
        "image/png" -> "png" to "image/png"
        "image/jpeg", "image/jpg" -> "jpg" to "image/jpeg"
        "image/webp" -> "webp" to "image/webp"
        "image/gif" -> "gif" to "image/gif"
        "image/bmp", "image/x-ms-bmp" -> "bmp" to "image/bmp"
        else -> return null
    }
    return runCatching {
        val dir = File(app.cacheDir, IMAGE_SHARE_DIR).apply { mkdirs() }
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val name = "img-" + digest.take(12).joinToString("") { "%02x".format(it) } + ".$ext"
        val file = File(dir, name)
        if (file.isFile && file.length() == bytes.size.toLong()) {
            file.setLastModified(System.currentTimeMillis())
        } else {
            val tmp = File(dir, "$name.tmp")
            tmp.writeBytes(bytes)
            if (!tmp.renameTo(file)) {
                tmp.copyTo(file, overwrite = true)
                tmp.delete()
            }
        }
        pruneShareDir(dir)
        file to normalized
    }.getOrNull()
}

private fun pruneShareDir(dir: File) {
    val now = System.currentTimeMillis()
    val files = dir.listFiles()?.filter { it.isFile } ?: return
    files.filter { it.name.endsWith(".tmp") && now - it.lastModified() > 60_000L }
        .forEach { it.delete() }
    files.filter { !it.name.endsWith(".tmp") }
        .sortedByDescending { it.lastModified() }
        .drop(MAX_SHARED_IMAGES)
        .forEach { it.delete() }
}
