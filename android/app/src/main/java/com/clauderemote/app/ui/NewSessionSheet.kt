package com.clauderemote.app.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.clauderemote.app.AppViewModel
import com.clauderemote.app.data.FolderEntry
import com.clauderemote.app.data.Session
import com.clauderemote.app.ui.theme.Accent
import com.clauderemote.app.ui.theme.InkSurface
import com.clauderemote.app.ui.theme.Line
import com.clauderemote.app.ui.theme.Mint
import com.clauderemote.app.ui.theme.Rose
import com.clauderemote.app.ui.theme.TextHi
import com.clauderemote.app.ui.theme.TextLo
import com.clauderemote.app.ui.theme.Violet

private data class AgentChoice(
    val kind: String,
    val label: String,
    val color: Color,
    val hint: String,
)

private val AGENTS = listOf(
    AgentChoice(
        kind = "claude",
        label = "Claude",
        color = Accent,
        hint = "Starts an idle Claude Code session in the background.",
    ),
    AgentChoice(
        kind = "codex",
        label = "Codex",
        color = Mint,
        hint = "Creates a Codex thread from the first message below.",
    ),
    AgentChoice(
        kind = "opencode",
        label = "OpenCode",
        color = Violet,
        hint = "Creates a session in the running OpenCode service.",
    ),
)

/**
 * Starts a new Claude, Codex or OpenCode session on the computer. The recent
 * folders and directory browser are fetched only while this sheet is open;
 * paths are picked here, never typed by hand.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewSessionSheet(
    vm: AppViewModel,
    onDismiss: () -> Unit,
    onCreated: (Session) -> Unit,
) {
    val projects by vm.projects.collectAsStateWithLifecycle()
    val loading by vm.projectsLoading.collectAsStateWithLifecycle()
    val projectsError by vm.projectsError.collectAsStateWithLifecycle()
    val folderListing by vm.folderListing.collectAsStateWithLifecycle()
    val folderLoading by vm.folderLoading.collectAsStateWithLifecycle()
    val folderError by vm.folderError.collectAsStateWithLifecycle()
    val creating by vm.creatingSession.collectAsStateWithLifecycle()
    val createError by vm.createSessionError.collectAsStateWithLifecycle()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var kind by remember { mutableStateOf("codex") }
    var directory by remember { mutableStateOf("") }
    var title by remember { mutableStateOf("") }
    var message by remember { mutableStateOf("") }
    var browserOpen by remember { mutableStateOf(false) }
    val selectedAgent = AGENTS.firstOrNull { it.kind == kind } ?: AGENTS.first()

    fun openBrowser() {
        browserOpen = true
        vm.loadFolder(directory)
    }

    ModalBottomSheet(
        onDismissRequest = { if (!creating) onDismiss() },
        sheetState = sheetState,
        containerColor = InkSurface,
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .imePadding()
                .padding(horizontal = 22.dp)
                .padding(bottom = 24.dp)
        ) {
            Text("New session", style = MaterialTheme.typography.titleLarge, color = TextHi)
            Spacer(Modifier.height(4.dp))
            Text(
                "Pick an agent and a folder on your computer.",
                style = MaterialTheme.typography.bodyMedium,
                color = TextLo,
            )
            Spacer(Modifier.height(14.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                AGENTS.forEach { agent ->
                    AgentChip(
                        agent = agent,
                        selected = kind == agent.kind,
                        enabled = !creating,
                        modifier = Modifier.weight(1f),
                        onClick = { kind = agent.kind },
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
            Text(
                selectedAgent.hint,
                style = MaterialTheme.typography.bodySmall,
                color = TextLo,
            )
            Spacer(Modifier.height(12.dp))

            Text(
                "Folder",
                style = MaterialTheme.typography.labelLarge,
                color = TextLo,
            )
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .background(Line.copy(alpha = 0.18f), RoundedCornerShape(12.dp))
                        .clickable(enabled = !creating) {
                            if (!browserOpen) openBrowser()
                        }
                        .padding(horizontal = 12.dp, vertical = 12.dp),
                ) {
                    Text(
                        directory.ifBlank { "No folder selected" },
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (directory.isBlank()) TextLo else TextHi,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Spacer(Modifier.width(8.dp))
                OutlinedButton(
                    onClick = {
                        if (browserOpen) {
                            browserOpen = false
                        } else {
                            openBrowser()
                        }
                    },
                    enabled = !creating,
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                ) {
                    Text(if (browserOpen) "Close" else "Browse")
                }
            }
            Spacer(Modifier.height(10.dp))

            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(bottom = 2.dp),
            ) {
                if (browserOpen) {
                    item(key = "browser-head") {
                        FolderBrowserHeader(
                            path = folderListing?.path.orEmpty(),
                            hasListing = folderListing != null && folderError == null,
                            loading = folderLoading,
                            enabled = !creating,
                            onUse = {
                                val chosen = folderListing?.path
                                if (chosen != null) {
                                    directory = chosen
                                    browserOpen = false
                                }
                            },
                        )
                    }

                    val listing = folderListing
                    if (listing != null) {
                        item(key = "browser-roots") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                listing.roots.forEach { root ->
                                    RootChip(
                                        entry = root,
                                        selected = sameFolder(root.path, listing.path),
                                        enabled = !creating,
                                        onClick = { vm.loadFolder(root.path) },
                                    )
                                }
                            }
                        }
                        val parent = listing.parent
                        if (parent != null) {
                            item(key = "browser-parent") {
                                FolderRow(
                                    name = "Parent folder",
                                    up = true,
                                    enabled = !creating && !folderLoading,
                                    onClick = { vm.loadFolder(parent) },
                                )
                            }
                        }
                    }

                    if (folderLoading) {
                        item(key = "browser-loading") {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.padding(vertical = 10.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(18.dp),
                                    strokeWidth = 2.dp,
                                    color = Accent,
                                )
                                Spacer(Modifier.width(10.dp))
                                Text(
                                    "Loading folders…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = TextLo,
                                )
                            }
                        }
                    }

                    val browseError = folderError
                    if (browseError != null) {
                        item(key = "browser-error") {
                            Column {
                                Text(
                                    browseError,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Rose,
                                )
                                TextButton(
                                    onClick = { vm.loadFolder(folderListing?.path ?: directory) },
                                    enabled = !creating && !folderLoading,
                                ) {
                                    Text("Retry")
                                }
                            }
                        }
                    }

                    if (!folderLoading && browseError == null && listing != null) {
                        if (listing.entries.isEmpty()) {
                            item(key = "browser-empty") {
                                Text(
                                    "No subfolders here. Use this folder to select it.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = TextLo,
                                    modifier = Modifier.padding(vertical = 8.dp),
                                )
                            }
                        } else {
                            items(
                                items = listing.entries,
                                key = { "browser-entry:${it.path}" },
                            ) { entry ->
                                FolderRow(
                                    name = entry.name,
                                    enabled = !creating,
                                    onClick = { vm.loadFolder(entry.path) },
                                )
                            }
                        }
                        if (listing.truncated) {
                            item(key = "browser-truncated") {
                                Text(
                                    "Showing the first 500 subfolders.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = TextLo,
                                )
                            }
                        }
                    }
                } else {
                    item(key = "recent-head") {
                        Text(
                            "Recent folders",
                            style = MaterialTheme.typography.labelLarge,
                            color = TextLo,
                        )
                    }

                    when {
                        loading && projects.isEmpty() -> item(key = "recent-loading") {
                            Text(
                                "Loading folders…",
                                style = MaterialTheme.typography.bodySmall,
                                color = TextLo,
                            )
                        }
                        projectsError != null -> item(key = "recent-error") {
                            Text(
                                projectsError.orEmpty(),
                                style = MaterialTheme.typography.bodySmall,
                                color = Rose,
                            )
                        }
                        projects.isNotEmpty() -> items(
                            items = projects,
                            key = { "recent:${it.directory}" },
                        ) { project ->
                            RecentFolderRow(
                                directory = project.directory,
                                selected = sameFolder(directory, project.directory),
                                enabled = !creating,
                                onClick = {
                                    directory = project.directory
                                    browserOpen = false
                                },
                            )
                        }
                        else -> item(key = "recent-empty") {
                            Text(
                                "No recent folders found. Tap Browse to pick one.",
                                style = MaterialTheme.typography.bodySmall,
                                color = TextLo,
                            )
                        }
                    }
                }
            }

            if (!browserOpen) {
                Spacer(Modifier.height(10.dp))
                if (kind == "codex") {
                    OutlinedTextField(
                        value = message,
                        onValueChange = { message = it },
                        label = { Text("First message") },
                        placeholder = { Text("What should Codex do?") },
                        minLines = 2,
                        maxLines = 4,
                        enabled = !creating,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        "Codex needs one message to create the thread.",
                        style = MaterialTheme.typography.bodySmall,
                        color = TextLo,
                    )
                } else {
                    OutlinedTextField(
                        value = title,
                        onValueChange = { title = it },
                        label = { Text("Title (optional)") },
                        singleLine = true,
                        enabled = !creating,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            val err = createError
            if (err != null) {
                Spacer(Modifier.height(8.dp))
                Text(
                    err,
                    style = MaterialTheme.typography.bodySmall,
                    color = Rose,
                )
            }

            Spacer(Modifier.height(12.dp))
            val canStart = !creating &&
                !browserOpen &&
                directory.isNotBlank() &&
                (kind != "codex" || message.isNotBlank())
            Button(
                onClick = {
                    vm.createNewSession(kind, directory, title, message) { created ->
                        if (created != null) onCreated(created)
                    }
                },
                enabled = canStart,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(if (creating) "Starting…" else "Start ${selectedAgent.label} session")
            }
            Spacer(Modifier.height(6.dp))
            TextButton(
                onClick = onDismiss,
                enabled = !creating,
                modifier = Modifier.align(Alignment.CenterHorizontally),
            ) {
                Text("Cancel", color = TextLo)
            }
        }
    }
}

@Composable
private fun AgentChip(
    agent: AgentChoice,
    selected: Boolean,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = modifier
            .alpha(if (enabled) 1f else 0.5f)
            .background(
                if (selected) agent.color.copy(alpha = 0.18f) else Line.copy(alpha = 0.16f),
                shape,
            )
            .border(
                BorderStroke(1.dp, if (selected) agent.color else Line.copy(alpha = 0.35f)),
                shape,
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .size(8.dp)
                .background(agent.color, CircleShape)
        )
        Spacer(Modifier.width(6.dp))
        Text(
            agent.label,
            style = MaterialTheme.typography.labelLarge,
            color = if (selected) TextHi else TextLo,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun FolderBrowserHeader(
    path: String,
    hasListing: Boolean,
    loading: Boolean,
    enabled: Boolean,
    onUse: () -> Unit,
) {
    Column {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "Browse folders",
                style = MaterialTheme.typography.labelLarge,
                color = TextLo,
                modifier = Modifier.weight(1f),
            )
            TextButton(
                onClick = onUse,
                enabled = enabled && hasListing && !loading,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
            ) {
                Text("Use this folder")
            }
        }
        if (path.isNotBlank()) {
            Text(
                path,
                style = MaterialTheme.typography.bodyMedium,
                color = TextHi,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun RootChip(
    entry: FolderEntry,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(10.dp)
    Box(
        modifier = Modifier
            .alpha(if (enabled) 1f else 0.5f)
            .background(
                if (selected) Accent.copy(alpha = 0.18f) else Line.copy(alpha = 0.16f),
                shape,
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Text(
            entry.name,
            style = MaterialTheme.typography.labelMedium,
            color = if (selected) TextHi else TextLo,
            maxLines = 1,
        )
    }
}

@Composable
private fun FolderRow(
    name: String,
    enabled: Boolean,
    up: Boolean = false,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (enabled) 1f else 0.5f)
            .background(Line.copy(alpha = 0.14f), RoundedCornerShape(10.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (up) {
            Icon(
                Icons.Filled.KeyboardArrowUp,
                contentDescription = null,
                tint = TextLo,
                modifier = Modifier.size(20.dp),
            )
            Spacer(Modifier.width(6.dp))
        }
        Text(
            name,
            style = MaterialTheme.typography.bodyMedium,
            color = TextHi,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Icon(
            Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = TextLo,
            modifier = Modifier.size(20.dp),
        )
    }
}

@Composable
private fun RecentFolderRow(
    directory: String,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (enabled) 1f else 0.5f)
            .background(
                if (selected) Accent.copy(alpha = 0.14f) else Line.copy(alpha = 0.18f),
                shape,
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                folderName(directory),
                style = MaterialTheme.typography.titleSmall,
                color = TextHi,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                directory,
                style = MaterialTheme.typography.bodySmall,
                color = TextLo,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (selected) {
            Icon(
                Icons.Filled.Check,
                contentDescription = "Selected folder",
                tint = Accent,
            )
        }
    }
}

private fun folderName(directory: String): String {
    val trimmed = directory.trimEnd('/', '\\')
    return trimmed.substringAfterLast('/').substringAfterLast('\\').ifBlank { trimmed }
}

private fun sameFolder(left: String, right: String): Boolean =
    left.trimEnd('/', '\\').equals(right.trimEnd('/', '\\'), ignoreCase = true)
