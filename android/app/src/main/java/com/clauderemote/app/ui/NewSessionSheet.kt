package com.clauderemote.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.clauderemote.app.AppViewModel
import com.clauderemote.app.data.Session
import com.clauderemote.app.ui.theme.Accent
import com.clauderemote.app.ui.theme.InkSurface
import com.clauderemote.app.ui.theme.Line
import com.clauderemote.app.ui.theme.Rose
import com.clauderemote.app.ui.theme.TextHi
import com.clauderemote.app.ui.theme.TextLo

/**
 * Starts a new OpenCode session on the computer. The folder list is fetched
 * only while this sheet is open; there are no timers or animations here.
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
    val creating by vm.creatingSession.collectAsStateWithLifecycle()
    val createError by vm.createSessionError.collectAsStateWithLifecycle()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var directory by remember { mutableStateOf("") }
    var title by remember { mutableStateOf("") }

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
            Text("New OpenCode session", style = MaterialTheme.typography.titleLarge, color = TextHi)
            Spacer(Modifier.height(4.dp))
            Text(
                "Pick a folder from your computer, or type its path.",
                style = MaterialTheme.typography.bodyMedium,
                color = TextLo,
            )
            Spacer(Modifier.height(14.dp))
            OutlinedTextField(
                value = directory,
                onValueChange = { directory = it },
                label = { Text("Folder path") },
                placeholder = { Text("C:\\work\\project") },
                singleLine = true,
                enabled = !creating,
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(10.dp))
            OutlinedTextField(
                value = title,
                onValueChange = { title = it },
                label = { Text("Title (optional)") },
                singleLine = true,
                enabled = !creating,
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(12.dp))

            when {
                loading -> Text(
                    "Loading folders…",
                    style = MaterialTheme.typography.bodySmall,
                    color = TextLo,
                )
                projectsError != null -> Text(
                    projectsError.orEmpty(),
                    style = MaterialTheme.typography.bodySmall,
                    color = Rose,
                )
                projects.isNotEmpty() -> {
                    Text(
                        "Recent folders",
                        style = MaterialTheme.typography.labelLarge,
                        color = TextLo,
                    )
                    Spacer(Modifier.height(6.dp))
                    LazyColumn(
                        modifier = Modifier.heightIn(max = 210.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        items(projects, key = { it.directory }) { project ->
                            val selected = directory == project.directory
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(
                                        if (selected) Accent.copy(alpha = 0.14f) else Line.copy(alpha = 0.18f),
                                        RoundedCornerShape(12.dp),
                                    )
                                    .clickable(enabled = !creating) { directory = project.directory }
                                    .padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        folderName(project.directory),
                                        style = MaterialTheme.typography.titleSmall,
                                        color = TextHi,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Spacer(Modifier.height(2.dp))
                                    Text(
                                        project.directory,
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
                    }
                }
                else -> Text(
                    "No recent folders found — type a path above.",
                    style = MaterialTheme.typography.bodySmall,
                    color = TextLo,
                )
            }

            val err = createError
            if (err != null) {
                Spacer(Modifier.height(10.dp))
                Text(err, style = MaterialTheme.typography.bodySmall, color = Rose)
            }

            Spacer(Modifier.height(16.dp))
            Button(
                onClick = {
                    vm.createNewSession(directory.trim(), title) { created ->
                        if (created != null) onCreated(created)
                    }
                },
                enabled = !creating && directory.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(if (creating) "Starting…" else "Start session")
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

private fun folderName(directory: String): String {
    val trimmed = directory.trimEnd('/', '\\')
    return trimmed.substringAfterLast('/').substringAfterLast('\\').ifBlank { trimmed }
}
