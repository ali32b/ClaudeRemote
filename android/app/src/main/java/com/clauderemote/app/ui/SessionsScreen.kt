package com.clauderemote.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ExitToApp
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.clauderemote.app.AppViewModel
import com.clauderemote.app.data.Machine
import com.clauderemote.app.data.Session
import com.clauderemote.app.ui.theme.Accent
import com.clauderemote.app.ui.theme.Amber
import com.clauderemote.app.ui.theme.Ink
import com.clauderemote.app.ui.theme.InkSoft
import com.clauderemote.app.ui.theme.InkSurface
import com.clauderemote.app.ui.theme.Line
import com.clauderemote.app.ui.theme.Mint
import com.clauderemote.app.ui.theme.Rose
import com.clauderemote.app.ui.theme.TextHi
import com.clauderemote.app.ui.theme.TextLo
import com.clauderemote.app.ui.theme.Violet
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionsScreen(
    vm: AppViewModel,
    notifyEnabled: Boolean,
    onToggleNotify: () -> Unit,
    onOpen: (Session) -> Unit,
    onDisconnect: () -> Unit,
    onAddComputer: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val sessions by vm.sessions.collectAsStateWithLifecycle()
    val noted by vm.notedSessions.collectAsStateWithLifecycle()
    val error by vm.sessionsError.collectAsStateWithLifecycle()
    val connected by vm.connected.collectAsStateWithLifecycle()
    val machines by vm.machineList.collectAsStateWithLifecycle()
    val activeId by vm.activeMachine.collectAsStateWithLifecycle()
    val pairNotice by vm.pairNotice.collectAsStateWithLifecycle()
    val pairBusy by vm.pairBusy.collectAsStateWithLifecycle()
    // Subagents are listed with their parent, not as top-level sessions. A
    // child whose parent is missing from the list (an older parent fell off
    // the bridge's root budget) stays at the top so it is still reachable.
    val byId = sessions.associateBy { it.sessionId }
    val childrenByParent = sessions
        .filter { s ->
            val p = s.parentId
            p != null && p != s.sessionId && p in byId
        }
        .groupBy { it.parentId!! }
    val roots = sessions.filter { s ->
        val p = s.parentId
        p == null || p == s.sessionId || p !in byId
    }
    fun descendants(id: String): List<Pair<Session, Int>> {
        val out = mutableListOf<Pair<Session, Int>>()
        val seen = HashSet<String>()
        fun walk(parent: String, depth: Int) {
            if (depth > 8) return
            for (child in childrenByParent[parent].orEmpty()) {
                if (!seen.add(child.sessionId)) continue
                out.add(child to depth)
                walk(child.sessionId, depth + 1)
            }
        }
        walk(id, 1)
        return out
    }
    val busyCount = roots.count { it.status == "busy" }
    val active = machines.firstOrNull { it.id == activeId } ?: machines.firstOrNull()

    var showMachines by remember { mutableStateOf(false) }
    var showNewSession by remember { mutableStateOf(false) }
    var pendingRemove by remember { mutableStateOf<Machine?>(null) }
    val sheetState = rememberModalBottomSheetState()

    // A success notice is a confirmation, not a record — let it fade by itself.
    LaunchedEffect(pairNotice) {
        if (pairNotice?.failed == false) {
            delay(4000)
            vm.dismissPairNotice()
        }
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(Brush.verticalGradient(listOf(Ink, InkSoft)))
    ) {
        Column(
            Modifier
                .fillMaxSize()
                .systemBarsPadding()
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 22.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Sessions", style = MaterialTheme.typography.headlineMedium, color = TextHi)
                    Spacer(Modifier.height(6.dp))
                    MachinePill(
                        name = active?.name ?: "My computer",
                        connected = connected,
                        pairing = pairBusy,
                        onClick = { showMachines = true },
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        "$busyCount working · ${roots.size} live",
                        style = MaterialTheme.typography.bodySmall,
                        color = TextLo,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                IconButton(onClick = { vm.refreshNow() }) {
                    Icon(Icons.Filled.Refresh, contentDescription = "Refresh", tint = TextLo)
                }
                IconButton(onClick = onToggleNotify) {
                    Icon(
                        Icons.Filled.Notifications,
                        contentDescription = if (notifyEnabled) {
                            "Background notifications on"
                        } else {
                            "Background notifications off"
                        },
                        tint = if (notifyEnabled) Accent else TextLo,
                    )
                }
                IconButton(onClick = onOpenSettings) {
                    Icon(Icons.Filled.Settings, contentDescription = "Settings", tint = TextLo)
                }
                IconButton(onClick = onDisconnect) {
                    Icon(Icons.AutoMirrored.Filled.ExitToApp, contentDescription = "Disconnect", tint = TextLo)
                }
            }

            LazyColumn(
                contentPadding = PaddingValues(horizontal = 20.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.fillMaxSize(),
            ) {
                if (pairBusy) {
                    item { NoticeCard("Pairing…", "Exchanging the code from your PC for a token.", Amber) }
                }
                val notice = pairNotice
                if (notice != null) {
                    item {
                        NoticeCard(
                            title = if (notice.failed) "Pairing failed" else "Paired",
                            message = notice.text,
                            color = if (notice.failed) Rose else Mint,
                            onDismiss = vm::dismissPairNotice,
                        )
                    }
                }
                val err = error
                if (!connected) {
                    item { ConnectingCard(err, onRetry = vm::refreshNow) }
                } else if (err != null) {
                    item { NoticeCard("Bridge unreachable", err, Rose) }
                }
                if (connected) {
                    item {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(Accent.copy(alpha = 0.12f), RoundedCornerShape(16.dp))
                                .clickable {
                                    vm.loadProjects()
                                    showNewSession = true
                                }
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(Icons.Filled.Add, contentDescription = null, tint = Accent)
                            Spacer(Modifier.width(10.dp))
                            Text(
                                "New session",
                                style = MaterialTheme.typography.titleMedium,
                                color = TextHi,
                            )
                        }
                    }
                }
                // Claude, Codex and OpenCode sessions are different jobs
                // sharing one list, so each kind gets its own section. A
                // working session leads: sections with one come first, and
                // busy rows sit on top of their section.
                val busyFirst = { list: List<Session> ->
                    list.sortedByDescending { it.status == "busy" }
                }
                val claude = busyFirst(
                    roots.filter { it.kind != "opencode" && it.kind != "codex" }
                )
                val codex = busyFirst(roots.filter { it.kind == "codex" })
                val opencode = busyFirst(roots.filter { it.kind == "opencode" })
                val sections = buildList {
                    if (claude.isNotEmpty()) add("Claude" to claude)
                    if (codex.isNotEmpty()) add("Codex" to codex)
                    if (opencode.isNotEmpty()) add("OpenCode" to opencode)
                }.sortedByDescending { (_, list) -> list.any { it.status == "busy" } }
                for ((title, sectionSessions) in sections) {
                    if (sections.size > 1) {
                        item(key = "section-$title") { SectionHeader(title, sectionSessions) }
                    }
                    items(sectionSessions, key = { it.sessionId }) { session ->
                        SessionCard(
                            session = session,
                            noted = session.sessionId in noted,
                            subagents = descendants(session.sessionId),
                            notedIds = noted,
                            onOpenSubagent = onOpen,
                        ) { onOpen(session) }
                    }
                }
                if (connected && roots.isEmpty() && err == null) {
                    item { EmptyState() }
                }
            }
        }
    }

    if (showMachines) {
        ModalBottomSheet(
            onDismissRequest = { showMachines = false },
            sheetState = sheetState,
            containerColor = InkSurface,
        ) {
            Column(Modifier.padding(bottom = 28.dp)) {
                Text(
                    "Computers",
                    style = MaterialTheme.typography.titleLarge,
                    color = TextHi,
                    modifier = Modifier.padding(horizontal = 22.dp),
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    "Sessions open on the active computer.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextLo,
                    modifier = Modifier.padding(horizontal = 22.dp),
                )
                Spacer(Modifier.height(14.dp))
                for (machine in machines) {
                    MachineRow(
                        machine = machine,
                        active = machine.id == active?.id,
                        connected = connected,
                        onSelect = {
                            showMachines = false
                            vm.switchMachine(machine.id)
                        },
                        onRemove = { pendingRemove = machine },
                    )
                }
                HorizontalDivider(color = Line, modifier = Modifier.padding(vertical = 6.dp))
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable {
                            showMachines = false
                            onAddComputer()
                        }
                        .padding(horizontal = 22.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Filled.Add, contentDescription = null, tint = Accent)
                    Spacer(Modifier.width(14.dp))
                    Text(
                        "Add a computer",
                        style = MaterialTheme.typography.titleMedium,
                        color = TextHi,
                    )
                }
            }
        }
    }

    if (showNewSession) {
        NewSessionSheet(
            vm = vm,
            onDismiss = { showNewSession = false },
            onCreated = { session ->
                showNewSession = false
                onOpen(session)
            },
        )
    }

    val target = pendingRemove
    if (target != null) {
        AlertDialog(
            onDismissRequest = { pendingRemove = null },
            containerColor = InkSurface,
            title = { Text("Remove ${target.name}?", color = TextHi) },
            text = {
                Text(
                    if (target.id == active?.id) {
                        "This disconnects from it and forgets its token on this phone. " +
                            "You can pair again with a new QR code."
                    } else {
                        "Its pairing token is forgotten on this phone. The computer itself is unchanged."
                    },
                    color = TextLo,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingRemove = null
                        if (machines.size <= 1) showMachines = false
                        vm.removeMachine(target.id)
                    }
                ) {
                    Text("Remove", color = Rose)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingRemove = null }) {
                    Text("Cancel", color = TextLo)
                }
            },
        )
    }
}

/** The active computer, and the way to the others. */
@Composable
private fun MachinePill(
    name: String,
    connected: Boolean,
    pairing: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .background(InkSurface, RoundedCornerShape(50))
            .clickable(onClick = onClick)
            .padding(start = 10.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (pairing) {
            CircularProgressIndicator(
                modifier = Modifier.size(10.dp),
                strokeWidth = 1.5.dp,
                color = Accent,
            )
        } else {
            Box(
                Modifier
                    .size(8.dp)
                    .background(if (connected) Mint else Amber, CircleShape)
            )
        }
        Spacer(Modifier.width(8.dp))
        Text(
            name,
            style = MaterialTheme.typography.labelLarge,
            color = TextHi,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = 150.dp),
        )
        Icon(
            Icons.Filled.KeyboardArrowDown,
            contentDescription = "Switch computer",
            tint = TextLo,
            modifier = Modifier.size(18.dp),
        )
    }
}

@Composable
private fun MachineRow(
    machine: Machine,
    active: Boolean,
    connected: Boolean,
    onSelect: () -> Unit,
    onRemove: () -> Unit,
) {
    val subtitle = when {
        active && connected -> "Connected"
        active -> "Connecting…"
        else -> machineAddress(machine)
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect)
            .padding(start = 22.dp, end = 8.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .size(10.dp)
                .background(
                    when {
                        active && connected -> Mint
                        active -> Amber
                        else -> Line
                    },
                    CircleShape,
                )
        )
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f)) {
            Text(
                machine.name,
                style = MaterialTheme.typography.titleMedium,
                color = TextHi,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = TextLo,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (active) {
            Icon(
                Icons.Filled.Check,
                contentDescription = "Active computer",
                tint = Accent,
                modifier = Modifier.padding(horizontal = 12.dp),
            )
        } else {
            IconButton(onClick = onRemove) {
                Icon(
                    Icons.Filled.Delete,
                    contentDescription = "Remove ${machine.name}",
                    tint = TextLo,
                )
            }
        }
    }
}

private fun machineAddress(machine: Machine): String {
    val origin = machine.origin
        ?.removePrefix("https://")
        ?.removePrefix("http://")
        ?.trimEnd('/')
    return when {
        !origin.isNullOrBlank() -> origin
        machine.duckName.isNotBlank() -> machine.duckName
        else -> "Paired"
    }
}

/** "Claude" / "Codex" / "OpenCode", with what that section is doing right now. */
@Composable
private fun SectionHeader(title: String, list: List<Session>) {
    val busy = list.count { it.status == "busy" }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 6.dp, end = 6.dp, top = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            title,
            style = MaterialTheme.typography.labelLarge,
            color = when (title) {
                "Codex" -> Mint
                "OpenCode" -> Violet
                else -> Accent
            },
        )
        Spacer(Modifier.weight(1f))
        Text(
            if (busy > 0) "$busy working · ${list.size}" else "${list.size}",
            style = MaterialTheme.typography.labelMedium,
            color = if (busy > 0) Amber else TextLo,
        )
    }
}

@Composable
private fun SessionCard(
    session: Session,
    noted: Boolean,
    subagents: List<Pair<Session, Int>>,
    notedIds: Set<String>,
    onOpenSubagent: (Session) -> Unit,
    onClick: () -> Unit,
) {
    val busy = session.status == "busy"
    val compacting = session.compacting
    Card(
        shape = RoundedCornerShape(20.dp),
        colors = CardDefaults.cardColors(containerColor = InkSurface),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onClick)
                    .padding(18.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                StatusDot(busy || compacting)
                Spacer(Modifier.width(14.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        session.name,
                        style = MaterialTheme.typography.titleMedium,
                        color = TextHi,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        shortPath(session.cwd),
                        style = MaterialTheme.typography.bodyMedium,
                        color = TextLo,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (noted) {
                    Icon(
                        Icons.Filled.Notifications,
                        contentDescription = "Update not read yet",
                        tint = Accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(Modifier.width(8.dp))
                }
                Spacer(Modifier.width(12.dp))
                StatusChip(
                    when {
                        compacting -> "compacting"
                        busy -> "working"
                        else -> "idle"
                    },
                    if (busy || compacting) Amber else Mint,
                )
            }
            // A parent's subagents live inside its card, indented like a
            // thread: they are not sessions of their own in the list, and a
            // tap enters that subagent's chat over the parent.
            if (subagents.isNotEmpty()) {
                HorizontalDivider(
                    color = Line.copy(alpha = 0.7f),
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
                Column(
                    Modifier.padding(start = 16.dp, end = 10.dp, top = 4.dp, bottom = 8.dp),
                ) {
                    subagents.forEach { (child, depth) ->
                        SubagentRow(
                            session = child,
                            depth = depth,
                            noted = child.sessionId in notedIds,
                            onClick = { onOpenSubagent(child) },
                        )
                    }
                }
            }
        }
    }
}

/** One indented subagent row inside its parent's card. */
@Composable
private fun SubagentRow(
    session: Session,
    depth: Int,
    noted: Boolean,
    onClick: () -> Unit,
) {
    val busy = session.status == "busy"
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(
                start = ((depth - 1).coerceAtMost(4) * 12).dp,
                top = 7.dp,
                bottom = 7.dp,
                end = 4.dp,
            ),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .size(7.dp)
                .background(if (busy) Amber else Mint, CircleShape),
        )
        Spacer(Modifier.width(10.dp))
        Text(
            session.name,
            style = MaterialTheme.typography.bodyMedium,
            color = TextHi,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (noted) {
            Icon(
                Icons.Filled.Notifications,
                contentDescription = "Update not read yet",
                tint = Accent,
                modifier = Modifier.size(14.dp),
            )
            Spacer(Modifier.width(6.dp))
        }
        Text(
            if (busy) "working" else "subagent",
            style = MaterialTheme.typography.labelSmall,
            color = if (busy) Amber else TextLo,
        )
        Icon(
            Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = "Open subagent",
            tint = TextLo.copy(alpha = 0.7f),
            modifier = Modifier.size(18.dp),
        )
    }
}

/**
 * The dot is a color, not an animation: amber means the session is working or
 * compacting and the chip beside it says so in words. Anything that redraws on
 * a timer here costs battery for decoration, so this screen runs no animation
 * at all.
 */
@Composable
private fun StatusDot(busy: Boolean) {
    Box(
        Modifier
            .size(12.dp)
            .background(if (busy) Amber else Mint, CircleShape)
    )
}

@Composable
private fun StatusChip(text: String, color: Color) {
    Box(
        Modifier
            .background(color.copy(alpha = 0.14f), RoundedCornerShape(50))
            .padding(horizontal = 10.dp, vertical = 5.dp)
    ) {
        Text(text, style = MaterialTheme.typography.labelMedium, color = color)
    }
}

/**
 * Shown while the app is looking for the bridge. It keeps the last known
 * sessions visible underneath, so a brief reconnection doesn't blank the list.
 */
@Composable
private fun ConnectingCard(message: String?, onRetry: () -> Unit) {
    val rejected = message?.contains("rejected", ignoreCase = true) == true
    val color = if (rejected) Rose else Amber
    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = color.copy(alpha = 0.10f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.padding(start = 16.dp, top = 12.dp, bottom = 12.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // A static dot while the bridge is away, not a spinner: this card
            // can sit on screen for minutes and a loop redraws for nothing.
            Box(
                Modifier
                    .size(10.dp)
                    .background(color, CircleShape)
            )
            Spacer(Modifier.width(16.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    if (rejected) "Pairing rejected" else "Bridge offline",
                    style = MaterialTheme.typography.titleMedium,
                    color = color,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    message
                        ?: if (rejected) {
                            "The bridge refused the pairing token. Open the menu to edit it."
                        } else {
                            "Your PC isn't answering on the LAN, DuckDNS or ntfy.sh. " +
                                "It retries every few seconds and reconnects by itself " +
                                "as soon as the bridge is up."
                        },
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextLo,
                )
            }
            if (!rejected) {
                TextButton(onClick = onRetry) {
                    Text("Retry", color = color)
                }
            }
        }
    }
}

@Composable
private fun NoticeCard(
    title: String,
    message: String,
    color: Color,
    onDismiss: (() -> Unit)? = null,
) {
    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = color.copy(alpha = 0.10f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(Modifier.padding(start = 16.dp, top = 12.dp, bottom = 12.dp, end = 4.dp)) {
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleMedium, color = color)
                Spacer(Modifier.height(4.dp))
                Text(message, style = MaterialTheme.typography.bodyMedium, color = TextLo)
            }
            if (onDismiss != null) {
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Filled.Close, contentDescription = "Dismiss", tint = TextLo)
                }
            } else {
                Spacer(Modifier.width(12.dp))
            }
        }
    }
}

@Composable
private fun EmptyState() {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 80.dp, start = 30.dp, end = 30.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            "No live sessions",
            style = MaterialTheme.typography.titleLarge,
            color = TextHi,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(8.dp))
        Text(
            "Start a session in Claude Desktop, Codex or OpenCode and it will appear here.",
            style = MaterialTheme.typography.bodyMedium,
            color = TextLo,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(24.dp))
        Box(
            Modifier
                .size(120.dp, 1.dp)
                .background(Line)
        )
    }
}

private fun shortPath(path: String): String {
    val parts = path.replace('\\', '/').split('/').filter { it.isNotBlank() }
    return if (parts.size <= 2) path else "…/" + parts.takeLast(2).joinToString("/")
}
