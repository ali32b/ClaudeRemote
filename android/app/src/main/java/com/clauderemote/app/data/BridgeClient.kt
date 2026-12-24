package com.clauderemote.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder

data class Session(
    val sessionId: String,
    val name: String,
    val cwd: String,
    val status: String,
    val kind: String,
    val startedAt: Long,
    val inbound: InboundPolicy? = null,
    val compacting: Boolean = false,
    // The parent session when this is a subagent; null for a top-level chat.
    val parentId: String? = null,
)

/** A folder a recent agent session (or OpenCode project) used on the computer. */
data class Project(val directory: String, val active: Long)

/** One folder in the computer's directory tree. */
data class FolderEntry(val name: String, val path: String)

/** The subfolders of one directory, plus the roots the picker can jump to. */
data class FolderListing(
    val path: String,
    val parent: String?,
    val roots: List<FolderEntry>,
    val entries: List<FolderEntry>,
    val truncated: Boolean = false,
)

/**
 * Claude Code's gate for messages that arrive from another session. The bridge
 * is not a Claude session, so it must be allowed explicitly; otherwise a
 * prompting session parks its messages and a bypassing one holds them behind a
 * review card the Code tab may never show.
 */
data class InboundPolicy(
    val value: String?,
    val source: String?,
    val mode: String?,
    val autoDelivery: Boolean,
    val reason: String?,
)

/** Token counts of a "Conversation compacted" marker. */
data class CompactInfo(
    val trigger: String?,
    val preTokens: Long?,
    val postTokens: Long?,
    val compacting: Boolean = false,
    val startedAtMs: Long? = null,
    val completedAtMs: Long? = null,
    val itemId: String? = null,
)

/** One Codex prompt waiting behind the running turn. */
data class QueuedMessage(
    val id: String,
    val text: String,
    val canEdit: Boolean = true,
)

data class QueueSnapshot(
    val items: List<QueuedMessage>,
    val supported: Boolean,
    val error: String? = null,
)

/**
 * A send's outcome: "direct" reached the model, "held" waits for review,
 * "steered" joined the running turn, and "queued" waits behind it.
 */
data class SendResult(
    val delivery: String,
    val inbound: InboundPolicy?,
    val queue: List<QueuedMessage>? = null,
    val queueSupported: Boolean? = null,
)

/** An image the bridge sent, with its untouched bytes and declared MIME type. */
class SessionImage(val bytes: ByteArray, val mime: String)

data class PlanItem(val content: String, val status: String)

data class Plan(val items: List<PlanItem>, val scope: String?)

/** An AskUserQuestion card: what Claude asked and the options it offered. */
data class AskOption(
    val label: String,
    val description: String?,
    // The value the service expects; the question tool uses the label as its
    // value, but a general form may not.
    val value: String = label,
)

data class AskQuestion(
    val question: String,
    val header: String?,
    val multiSelect: Boolean,
    val options: List<AskOption>,
    // Set for an OpenCode form field; Claude's questions leave these defaults.
    val key: String? = null,
    val custom: Boolean = false,
    val required: Boolean = true,
    val kind: String = "string",
    // The answer a finished question tool call recorded, one per question.
    val answer: String? = null,
)

data class Ask(
    val questions: List<AskQuestion>,
    // OpenCode forms are answered by form id, not by sending a chat message.
    val formId: String? = null,
)

/** The turn-wrap-up question: a prompt plus the answer buttons the Code tab draws. */
data class TurnAction(val label: String, val action: String?)

data class Turn(val ask: String, val actions: List<TurnAction>, val blocked: Boolean)

/** One line of a file edit: ' ' context, '-' removed, '+' added. */
data class DiffLine(val kind: String, val text: String)

/** A file edit, as the Code tab shows it: "Edited README.md +11 -4" plus the hunk. */
data class EditDiff(
    val file: String,
    val path: String,
    val added: Int,
    val removed: Int,
    val lines: List<DiffLine>,
    val truncated: Boolean,
    // A write of a file that had no previous contents reads as "Created".
    val created: Boolean = false,
)

data class TranscriptBlock(
    val type: String,
    val name: String?,
    val text: String,
    val id: String? = null,
    val desc: String? = null,
    // A tool result that carries an error (a refused call, a failed command).
    val error: Boolean = false,
    val plan: Plan? = null,
    val ask: Ask? = null,
    val turn: Turn? = null,
    val edit: EditDiff? = null,
    val compact: CompactInfo? = null,
    // An image block names its picture with a ref; the bytes load only when
    // the reader taps the placeholder.
    val ref: String? = null,
    val mime: String? = null,
    // A "thinking" block (OpenCode reasoning) carries how long it thought.
    val ms: Long? = null,
    // The child session a subagent/task call runs in, when the tool reported
    // one; tapping the row opens that chat.
    val subagentId: String? = null,
)

data class TranscriptEntry(
    val uuid: String,
    val role: String,
    val text: String,
    val blocks: List<TranscriptBlock>,
    val ts: String?,
    val isMeta: Boolean,
)

enum class ProbeResult { Ok, Unauthorized, Unreachable }

/** What a QR pairing redemption returns: the bridge's token and its own name. */
data class PairResult(
    val token: String,
    val name: String,
    val lan: List<String>,
    val origin: String,
)

/** Push as the computer sees it: sending on/off, devices, Firebase project. */
data class PushInfo(val ready: Boolean, val devices: Int, val projectId: String?)

class BridgeClient(baseUrl: String, private val token: String) {

    private val root = baseUrl.trim().trimEnd('/')
    // Shared with every other client in the app (see Net): one connection
    // pool, one dispatcher, TLS sessions reused across candidates.
    private val http = Net.api
    private val probeHttp = Net.probe
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    /**
     * The token is a pre-shared key: every authenticated request is HMAC-signed
     * and its body sealed with AES-256-GCM, on the LAN as well as through the
     * tunnel. A bridge started with --tunnel refuses plain bearer auth even on
     * the LAN, so signing everywhere keeps one client for both paths.
     */
    private val transport = Transport(token)

    private suspend fun call(method: String, path: String, bodyJson: String? = null): String =
        withContext(Dispatchers.IO) {
            val aad = "$method $path"
            val builder = Request.Builder()
                .url("$root$path")
                .header("X-CR-Enc", "v1")
                .header("X-CR-Auth", transport.authHeader(method, path))
            val body: RequestBody? = bodyJson?.let { json ->
                JSONObject().put("enc", transport.seal(aad, json)).toString()
                    .toRequestBody(jsonMedia)
            }
            builder.method(method, body)
            http.newCall(builder.build()).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                val text = decryptIfNeeded(raw, aad)
                if (!resp.isSuccessful) {
                    val detail = runCatching { JSONObject(text).optString("error") }.getOrNull()
                    throw IllegalStateException(detail?.takeIf { it.isNotBlank() } ?: "HTTP ${resp.code}")
                }
                text
            }
        }

    private fun decryptIfNeeded(raw: String, aad: String): String {
        if (raw.isBlank()) return raw
        val envelope = runCatching { JSONObject(raw) }.getOrNull() ?: return raw
        val enc = envelope.optString("enc")
        if (enc.isBlank()) return raw
        return transport.open(aad, enc)
    }

    /**
     * Cheap authenticated check used to choose between LAN and tunnel
     * candidates. It proves the endpoint answers and accepts the token, so a
     * stale address or another device on the network is rejected.
     */
    suspend fun probe(): ProbeResult = probeWith(probeHttp)

    /**
     * The same probe with the subnet scan's short timeouts: when the computer's
     * DHCP address moved, the app sweeps its /24 and must not wait seconds per
     * empty address.
     */
    suspend fun quickProbe(): ProbeResult = probeWith(Net.scan)

    private suspend fun probeWith(client: OkHttpClient): ProbeResult =
        withContext(Dispatchers.IO) {
            runCatching {
                val request = Request.Builder()
                    .url("$root/api/ping")
                    .header("X-CR-Auth", transport.authHeader("GET", "/api/ping"))
                    .get()
                    .build()
                client.newCall(request).execute().use { resp ->
                    when {
                        resp.isSuccessful -> ProbeResult.Ok
                        resp.code == 401 -> ProbeResult.Unauthorized
                        else -> ProbeResult.Unreachable
                    }
                }
            }.getOrDefault(ProbeResult.Unreachable)
        }

    suspend fun sessions(): List<Session> = parseSessions(call("GET", "/api/sessions"))

    /**
     * One session by id. A subagent may be older than the newest list page
     * or outside the root budget, so opening it from its parent's tool call
     * asks the bridge for the record directly.
     */
    suspend fun session(sessionId: String): Session? {
        val o = runCatching {
            JSONObject(call("GET", "/api/sessions/$sessionId")).optJSONObject("session")
        }.getOrNull() ?: return null
        return parseSession(o)
    }

    /** The bridge's own name, for the machine switcher and after pairing. */
    suspend fun info(): Meta? {
        val o = runCatching { JSONObject(call("GET", "/api/ping")) }.getOrNull() ?: return null
        if (!o.optBoolean("ok")) return null
        return Meta(
            name = o.optString("name").trim().ifBlank { "My computer" },
            version = o.optString("version").ifBlank { null },
        )
    }

    private fun parseSessions(text: String): List<Session> {
        val arr = JSONObject(text).optJSONArray("sessions") ?: JSONArray()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(parseSession(o))
            }
        }
    }

    private fun parseSession(o: JSONObject): Session = Session(
        sessionId = o.optString("sessionId"),
        name = o.optString("name").ifBlank { "Untitled session" },
        cwd = o.optString("cwd"),
        status = o.optString("status", "idle"),
        kind = o.optString("kind"),
        startedAt = o.optLong("startedAt"),
        inbound = parseInbound(o.optJSONObject("inbound")),
        compacting = o.optBoolean("compacting", false),
        parentId = if (o.isNull("parentId")) null else o.optString("parentId").ifBlank { null },
    )

    /** Recent agent workspaces on the computer, newest first. */
    suspend fun projects(): List<Project> {
        val o = JSONObject(call("GET", "/api/folders/recent"))
        val arr = o.optJSONArray("folders") ?: JSONArray()
        return buildList {
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val directory = item.optString("directory")
                if (directory.isNotBlank()) {
                    add(Project(directory = directory, active = item.optLong("active")))
                }
            }
        }
    }

    /** Lists the folders under [path]; a blank path starts at the home folder. */
    suspend fun folders(path: String): FolderListing {
        val query = if (path.isBlank()) ""
        else "?path=" + URLEncoder.encode(path, Charsets.UTF_8.name())
        val o = JSONObject(call("GET", "/api/folders$query"))
        fun entries(key: String): List<FolderEntry> {
            val arr = o.optJSONArray(key) ?: JSONArray()
            return buildList {
                for (i in 0 until arr.length()) {
                    val item = arr.optJSONObject(i) ?: continue
                    val name = item.optString("name")
                    val folder = item.optString("path")
                    if (folder.isNotBlank()) add(FolderEntry(name.ifBlank { folder }, folder))
                }
            }
        }
        return FolderListing(
            path = o.optString("path"),
            parent = o.optString("parent").ifBlank { null },
            roots = entries("roots"),
            entries = entries("entries"),
            truncated = o.optBoolean("truncated", false),
        )
    }

    /** Opens a new session for [kind] in [directory]. */
    suspend fun createSession(
        kind: String,
        directory: String,
        title: String?,
        message: String?,
    ): Session {
        val body = JSONObject()
            .put("kind", kind)
            .put("directory", directory)
        if (!title.isNullOrBlank()) body.put("title", title.trim())
        if (!message.isNullOrBlank()) body.put("message", message.trim())
        val o = JSONObject(call("POST", "/api/sessions", body.toString()))
        val session = o.optJSONObject("session")
            ?: throw IllegalStateException("The bridge returned no session")
        return parseSession(session)
    }

    /**
     * The live event stream (SSE on /api/events). One open connection carries
     * the session list immediately and then every change the bridge sees —
     * the pattern chat apps use — so a visible screen does not poll at all.
     * Besides `sessions`, the bridge announces a transcript that grew as a
     * tiny `chat` event ({sessionId}); [onChat] gets that id so an open chat
     * can fetch just its own transcript on demand. [chatFilter] asks the
     * bridge to send only that chat's events: null keeps the legacy
     * unfiltered stream, an empty string subscribes to no chat while the
     * session list is showing, and a session id narrows the stream to it.
     * Returns only when the stream ends; the caller decides whether to retry
     * or fall back.
     */
    private sealed interface StreamEvent {
        class Sessions(val list: List<Session>) : StreamEvent
        class Chat(val sessionId: String) : StreamEvent
        class Queue(val sessionId: String, val items: List<QueuedMessage>) : StreamEvent
    }

    suspend fun streamSessions(
        chatFilter: String? = null,
        onChat: suspend (String) -> Unit = {},
        onQueue: suspend (String, List<QueuedMessage>) -> Unit = { _, _ -> },
        onSessions: suspend (List<Session>) -> Unit,
    ) =
        withContext(Dispatchers.IO) {
            val path = when {
                chatFilter == null -> "/api/events"
                chatFilter.isEmpty() -> "/api/events?chat="
                else -> "/api/events?chat=" + URLEncoder.encode(chatFilter, Charsets.UTF_8.name())
            }
            val aad = "GET $path"
            val request = Request.Builder()
                .url("$root$path")
                .header("X-CR-Enc", "v1")
                .header("X-CR-Auth", transport.authHeader("GET", path))
                .get()
                .build()
            val call = Net.stream.newCall(request)
            // The read loop blocks its thread. Reading on a child coroutine
            // and cancelling the call in this scope's cleanup closes the socket
            // as soon as the subscription is cancelled; waiting for the loop to
            // return would leave a cancelled stream open and still consuming
            // events (every leaked stream keeps the phone's radio busy).
            coroutineScope {
                val events = Channel<StreamEvent>(Channel.BUFFERED)
                val reader = launch {
                    try {
                        call.execute().use { resp ->
                            if (!resp.isSuccessful) {
                                throw IllegalStateException("events HTTP ${resp.code}")
                            }
                            val source = resp.body?.source()
                                ?: throw IllegalStateException("events: empty body")
                            var event = ""
                            val data = StringBuilder()
                            while (true) {
                                val line = source.readUtf8Line() ?: break
                                when {
                                    line.isBlank() -> {
                                        if (data.isNotEmpty()) {
                                            when (event) {
                                                "sessions" -> events.send(
                                                    StreamEvent.Sessions(
                                                        parseSessions(
                                                            decryptIfNeeded(data.toString(), aad),
                                                        ),
                                                    ),
                                                )
                                                "chat" -> {
                                                    val o = runCatching {
                                                        JSONObject(decryptIfNeeded(data.toString(), aad))
                                                    }.getOrNull()
                                                    val id = o?.optString("sessionId").orEmpty()
                                                    if (id.isNotBlank()) {
                                                        events.send(StreamEvent.Chat(id))
                                                    }
                                                }
                                                "queue" -> {
                                                    val o = runCatching {
                                                        JSONObject(decryptIfNeeded(data.toString(), aad))
                                                    }.getOrNull()
                                                    val id = o?.optString("sessionId").orEmpty()
                                                    if (id.isNotBlank()) {
                                                        events.send(
                                                            StreamEvent.Queue(
                                                                id,
                                                                parseQueuedMessages(
                                                                    o?.optJSONArray("items"),
                                                                ),
                                                            ),
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                        event = ""
                                        data.setLength(0)
                                    }
                                    line.startsWith(":") -> Unit // heartbeat comment
                                    line.startsWith("event:") -> event = line.removePrefix("event:").trim()
                                    line.startsWith("data:") -> {
                                        if (data.isNotEmpty()) data.append('\n')
                                        data.append(line.removePrefix("data:").trimStart())
                                    }
                                }
                            }
                        }
                        events.close()
                    } catch (err: Throwable) {
                        events.close(err)
                    }
                }
                try {
                    for (item in events) {
                        when (item) {
                            is StreamEvent.Sessions -> onSessions(item.list)
                            is StreamEvent.Chat -> onChat(item.sessionId)
                            is StreamEvent.Queue -> onQueue(item.sessionId, item.items)
                        }
                    }
                } finally {
                    call.cancel()
                    reader.cancel()
                }
            }
        }

    data class TranscriptPage(
        val entries: List<TranscriptEntry>,
        val nextOffset: Long,
        val plan: Plan? = null,
        /** True when the bridge sent a `plan` key, even when its value is null. */
        val planProvided: Boolean = false,
        /** Byte cursor for the page before this one; -1 when the server sent none. */
        val beforeOffset: Long = -1,
        val inbound: InboundPolicy? = null,
        /** True when the bridge withheld entries past this page's limit. */
        val more: Boolean = false,
    )

    private fun optText(o: JSONObject, key: String): String? {
        if (!o.has(key) || o.isNull(key)) return null
        return o.optString(key).trim().ifBlank { null }
    }

    private fun optLongOrNull(o: JSONObject, key: String): Long? =
        if (!o.has(key) || o.isNull(key)) null else o.optLong(key)

    private fun parseInbound(o: JSONObject?): InboundPolicy? {
        if (o == null) return null
        return InboundPolicy(
            value = optText(o, "value"),
            source = optText(o, "source"),
            mode = optText(o, "mode"),
            autoDelivery = o.optBoolean("autoDelivery"),
            reason = optText(o, "reason"),
        )
    }

    private fun parseCompact(o: JSONObject?): CompactInfo? {
        if (o == null) return null
        return CompactInfo(
            trigger = optText(o, "trigger"),
            preTokens = optLongOrNull(o, "preTokens"),
            postTokens = optLongOrNull(o, "postTokens"),
            compacting = o.optBoolean("compacting", false),
            startedAtMs = optLongOrNull(o, "startedAtMs"),
            completedAtMs = optLongOrNull(o, "completedAtMs"),
            itemId = optText(o, "itemId"),
        )
    }

    private fun parsePlan(o: JSONObject?): Plan? {
        if (o == null) return null
        val arr = o.optJSONArray("items") ?: return null
        val items = buildList {
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val content = item.optString("content").trim()
                if (content.isBlank()) continue
                add(PlanItem(content, item.optString("status", "pending")))
            }
        }
        if (items.isEmpty()) return null
        return Plan(items, o.optString("scope").ifBlank { null })
    }

    private fun parseQueuedMessages(arr: JSONArray?): List<QueuedMessage> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("id").trim()
                if (id.isBlank()) continue
                add(
                    QueuedMessage(
                        id = id,
                        text = o.optString("text"),
                        canEdit = o.optBoolean("canEdit", true),
                    )
                )
            }
        }
    }

    private fun parseAsk(o: JSONObject?): Ask? {
        if (o == null) return null
        val arr = o.optJSONArray("questions") ?: return null
        val questions = buildList {
            for (i in 0 until arr.length()) {
                val q = arr.optJSONObject(i) ?: continue
                val optionsArr = q.optJSONArray("options") ?: JSONArray()
                val options = buildList {
                    for (j in 0 until optionsArr.length()) {
                        val option = optionsArr.optJSONObject(j) ?: continue
                        val label = option.optString("label").trim()
                        if (label.isBlank()) continue
                        val value = option.optString("value").ifBlank { label }
                        add(AskOption(label, option.optString("description").ifBlank { null }, value))
                    }
                }
                add(
                    AskQuestion(
                        question = q.optString("question").trim(),
                        header = q.optString("header").ifBlank { null },
                        multiSelect = q.optBoolean("multiSelect"),
                        options = options,
                        key = q.optString("key").ifBlank { null },
                        custom = q.optBoolean("custom"),
                        required = q.optBoolean("required", true),
                        kind = q.optString("kind").ifBlank { "string" },
                        answer = q.optString("answer").ifBlank { null },
                    )
                )
            }
        }
        if (questions.isEmpty()) return null
        return Ask(
            questions = questions,
            formId = o.optString("formId").ifBlank { null },
        )
    }

    private fun parseTurn(o: JSONObject?): Turn? {
        if (o == null) return null
        val ask = o.optString("ask").trim()
        if (ask.isBlank()) return null
        val arr = o.optJSONArray("actions") ?: JSONArray()
        val actions = buildList {
            for (i in 0 until arr.length()) {
                val a = arr.optJSONObject(i) ?: continue
                val label = a.optString("label").trim()
                if (label.isBlank()) continue
                add(TurnAction(label, a.optString("action").ifBlank { null }))
            }
        }
        return Turn(ask, actions, o.optBoolean("blocked"))
    }

    private fun parseEdit(o: JSONObject?): EditDiff? {
        if (o == null) return null
        val path = o.optString("path").trim()
        val file = o.optString("file").trim()
        if (file.isBlank()) return null
        val arr = o.optJSONArray("lines") ?: JSONArray()
        val lines = buildList {
            for (i in 0 until arr.length()) {
                val line = arr.optJSONObject(i) ?: continue
                add(DiffLine(line.optString("t", " "), line.optString("text")))
            }
        }
        if (lines.isEmpty()) return null
        return EditDiff(
            file = file,
            path = path.ifBlank { file },
            added = o.optInt("added"),
            removed = o.optInt("removed"),
            lines = lines,
            truncated = o.optBoolean("truncated"),
            created = o.optBoolean("created"),
        )
    }

    suspend fun transcript(sessionId: String, offset: Long, before: Long? = null): TranscriptPage {
        val query = if (before != null) "before=$before&limit=300" else "offset=$offset&limit=300"
        val text = call("GET", "/api/sessions/$sessionId/transcript?$query")
        val o = JSONObject(text)
        val arr = o.optJSONArray("entries") ?: JSONArray()
        val entries = buildList {
            for (i in 0 until arr.length()) {
                val e = arr.optJSONObject(i) ?: continue
                val flat = e.optString("text")
                val blocksArr = e.optJSONArray("blocks")
                val blocks = buildList {
                    if (blocksArr != null) {
                        for (j in 0 until blocksArr.length()) {
                            val b = blocksArr.optJSONObject(j) ?: continue
                            val type = b.optString("type")
                            if (type.isBlank()) continue
                            add(
                                TranscriptBlock(
                                    type = type,
                                    name = b.optString("name").ifBlank { null },
                                    text = b.optString("text"),
                                    id = b.optString("id").ifBlank { null },
                                    desc = b.optString("desc").ifBlank { null },
                                    error = b.optBoolean("error"),
                                    plan = parsePlan(b.optJSONObject("plan")),
                                    ask = parseAsk(b.optJSONObject("ask")),
                                    turn = parseTurn(b.optJSONObject("turn")),
                                    edit = parseEdit(b.optJSONObject("edit")),
                                    compact = parseCompact(b.optJSONObject("compact")),
                                    ref = b.optString("ref").ifBlank { null },
                                    mime = b.optString("mime").ifBlank { null },
                                    ms = if (b.has("ms")) b.optLong("ms") else null,
                                    subagentId = if (b.isNull("subagentId")) null else b.optString("subagentId").ifBlank { null },
                                )
                            )
                        }
                    }
                }.ifEmpty {
                    // Only an older bridge omits `blocks`; a current one sends
                    // an empty list for entries whose plan calls were hidden.
                    if (blocksArr == null && flat.isNotBlank()) {
                        listOf(TranscriptBlock("text", null, flat))
                    } else {
                        emptyList()
                    }
                }
                add(
                    TranscriptEntry(
                        uuid = e.optString("uuid"),
                        role = e.optString("role", "assistant"),
                        text = flat,
                        blocks = blocks,
                        ts = e.optString("ts").ifBlank { null },
                        isMeta = e.optBoolean("isMeta"),
                    )
                )
            }
        }
        return TranscriptPage(
            entries = entries,
            nextOffset = o.optLong("nextOffset"),
            plan = parsePlan(o.optJSONObject("plan")),
            planProvided = o.has("plan"),
            beforeOffset = if (o.has("beforeOffset")) o.optLong("beforeOffset", -1) else -1,
            inbound = parseInbound(o.optJSONObject("inbound")),
            more = o.optBoolean("more", false),
        )
    }

    /**
     * One picture a session shows, fetched by the ref its block carried. The
     * bridge reads it from the transcript (or OpenCode's message) on demand,
     * so a chat full of screenshots stays small until something is tapped.
     */
    suspend fun image(sessionId: String, ref: String): SessionImage {
        val query = java.net.URLEncoder.encode(ref, "UTF-8")
        val text = call("GET", "/api/sessions/$sessionId/image?ref=$query")
        val o = JSONObject(text)
        val data = o.optString("data")
        check(o.optBoolean("ok") && data.isNotBlank()) {
            o.optString("error").ifBlank { "The bridge sent no image data" }
        }
        return SessionImage(
            bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT),
            mime = o.optString("mime").trim().lowercase(),
        )
    }

    suspend fun send(sessionId: String, message: String): SendResult {
        val text = call(
            "POST",
            "/api/sessions/$sessionId/message",
            JSONObject().put("text", message).toString(),
        )
        val o = runCatching { JSONObject(text) }.getOrNull()
        return SendResult(
            delivery = o?.optString("delivery").orEmpty().ifBlank { "direct" },
            inbound = parseInbound(o?.optJSONObject("inbound")),
            queue = if (o?.has("queue") == true) {
                parseQueuedMessages(o.optJSONArray("queue"))
            } else {
                null
            },
            queueSupported = if (o?.has("queueSupported") == true) {
                o.optBoolean("queueSupported")
            } else {
                null
            },
        )
    }

    /**
     * Asks the bridge to stop the session's running turn through its official
     * control path. Errors (an unsupported host, an uncertain interrupt) come
     * back as the bridge's own message so the chat can show why it refused.
     */
    suspend fun stopSession(sessionId: String) {
        call("POST", "/api/sessions/$sessionId/stop", "{}")
    }

    private fun parseQueueSnapshot(text: String): QueueSnapshot {
        val o = runCatching { JSONObject(text) }.getOrNull()
            ?: return QueueSnapshot(
                items = emptyList(),
                supported = false,
                error = "The bridge sent an invalid queue response",
            )
        return QueueSnapshot(
            items = parseQueuedMessages(o.optJSONArray("items")),
            supported = o.optBoolean("supported", true),
            error = optText(o, "error"),
        )
    }

    suspend fun queue(sessionId: String): QueueSnapshot {
        val text = call("GET", "/api/sessions/$sessionId/queue")
        return parseQueueSnapshot(text)
    }

    suspend fun updateQueued(
        sessionId: String,
        queuedId: String,
        text: String,
    ): QueueSnapshot {
        val id = URLEncoder.encode(queuedId, Charsets.UTF_8.name())
        val body = JSONObject().put("text", text).toString()
        val response = call("PATCH", "/api/sessions/$sessionId/queue/$id", body)
        return parseQueueSnapshot(response)
    }

    suspend fun deleteQueued(sessionId: String, queuedId: String): QueueSnapshot {
        val id = URLEncoder.encode(queuedId, Charsets.UTF_8.name())
        val response = call("DELETE", "/api/sessions/$sessionId/queue/$id")
        return parseQueueSnapshot(response)
    }

    /**
     * Answers one OpenCode question form. The answer is keyed by the form
     * field (q0, q1, …), exactly as the OpenCode app sends it; a chat message
     * would only start a new turn and leave the tool blocked forever.
     */
    suspend fun answerForm(sessionId: String, formId: String, answer: Map<String, Any>) {
        val values = JSONObject()
        for ((key, value) in answer) {
            values.put(
                key,
                when (value) {
                    is List<*> -> JSONArray(value)
                    is Boolean, is Number, is String -> value
                    else -> value.toString()
                },
            )
        }
        call(
            "POST",
            "/api/sessions/$sessionId/form",
            JSONObject().put("formId", formId).put("answer", values).toString(),
        )
    }

    /**
     * Uploads one prepared photo (see [Photo]) and returns the absolute path
     * the bridge saved it to on the computer. That path is what a prompt
     * references; the image itself never travels through the chat.
     */
    suspend fun uploadImage(bytes: ByteArray): String {
        val data = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
        val text = call("POST", "/api/upload", JSONObject().put("data", data).toString())
        val o = runCatching { JSONObject(text) }.getOrNull()
        val path = o?.optString("path").orEmpty()
        check(o?.optBoolean("ok") == true && path.isNotBlank()) {
            "The bridge did not return a path for the photo"
        }
        return path
    }

    /**
     * Registers this phone's FCM token so the bridge can push "finished" when
     * a session goes idle. Idempotent; the token is rotated by Google rarely.
     */
    suspend fun registerPush(fcmToken: String): Boolean {
        val text = call(
            "POST",
            "/api/push/register",
            JSONObject().put("fcmToken", fcmToken).toString(),
        )
        return runCatching { JSONObject(text).optBoolean("ok") }.getOrDefault(false)
    }

    /** Whether this computer is set up to send instant push, and to which project. */
    suspend fun pushStatus(): PushInfo? = runCatching {
        val json = JSONObject(call("GET", "/api/push", null))
        PushInfo(
            ready = json.optBoolean("ready"),
            devices = json.optInt("devices"),
            projectId = json.optString("projectId").ifBlank { null },
        )
    }.getOrNull()

    /**
     * The Firebase app config the computer holds. Null when it has not been
     * attached yet (the bridge answers 404) or this build cannot use it.
     */
    suspend fun pushConfig(): String? = runCatching {
        val json = JSONObject(call("GET", "/api/push/config", null))
        val config = json.optJSONObject("config") ?: return@runCatching null
        val project = config.optJSONObject("project_info")
        // Only take a config this app can actually initialize; Push.configure
        // does the full check, including the package name, on adoption.
        if (project?.optString("project_id").isNullOrBlank()) return@runCatching null
        if (project.optString("project_number").isBlank()) return@runCatching null
        config.toString()
    }.getOrNull()

    /**
     * The one-tap opt-in. Writes only `crossSessionInbound: "accept"` to the
     * user's settings, through the bridge; the app asks for confirmation first.
     */
    suspend fun enablePeerInbound(sessionId: String?): InboundPolicy? {
        val body = JSONObject().put("value", "accept")
        if (sessionId != null) body.put("sessionId", sessionId)
        val text = call("POST", "/api/settings/peer-inbound", body.toString())
        return parseInbound(runCatching { JSONObject(text) }.getOrNull()?.optJSONObject("inbound"))
    }
}
