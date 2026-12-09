package com.clauderemote.app.ui

import android.content.Context
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.clauderemote.app.Push
import com.clauderemote.app.PushRegistrar
import com.clauderemote.app.WatchService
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Everything that is about this phone rather than a session. Today that is
 * push: a google-services.json pasted or picked here configures Firebase for
 * this install only, so the published APK never carries anyone's account data.
 */
@Composable
fun SettingsScreen(onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var text by remember { mutableStateOf("") }
    var project by remember { mutableStateOf(Push.projectId(context)) }
    var message by remember { mutableStateOf<String?>(null) }
    var failed by remember { mutableStateOf(false) }

    fun save(raw: String) {
        val id = Push.configure(context, raw)
        if (id == null) {
            failed = true
            message = "That doesn't look like a google-services.json for ClaudeRemote. " +
                "Copy the whole file from the Firebase console."
            return
        }
        text = ""
        failed = false
        project = id
        message = "Push configured for $id. Registering this phone with your computer…"
        // Best effort: with the bridge away the registration retries on the
        // next connection, and the background watcher keeps notifications
        // flowing until it succeeds.
        scope.launch {
            PushRegistrar.register(context)
            if (PushRegistrar.available(context) && Push.projectId(context) == id) {
                message = "Push configured for $id."
            }
        }
    }

    val picker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            val raw = withContext(Dispatchers.IO) { readText(context, uri) }
            if (raw.isNullOrBlank()) {
                failed = true
                message = "Could not read that file. Paste its contents instead."
            } else {
                save(raw)
            }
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
                    .padding(start = 6.dp, end = 22.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = onBack) {
                    Icon(
                        Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = "Back",
                        tint = TextLo,
                    )
                }
                Spacer(Modifier.width(4.dp))
                Text(
                    "Settings",
                    style = MaterialTheme.typography.headlineMedium,
                    color = TextHi,
                )
            }

            Column(
                Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 22.dp)
            ) {
                Spacer(Modifier.height(10.dp))
                Text(
                    "Instant push",
                    style = MaterialTheme.typography.titleLarge,
                    color = TextHi,
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    "Notifications arrive the moment a session finishes. Push goes " +
                        "through your own free Firebase project — never a server of ours. " +
                        "Without it, the app keeps a slow background watch instead.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextLo,
                )
                Spacer(Modifier.height(16.dp))
                PushStatus(project)
                Spacer(Modifier.height(18.dp))

                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    minLines = 4,
                    maxLines = 8,
                    placeholder = {
                        Text("Paste google-services.json here")
                    },
                    textStyle = MaterialTheme.typography.bodySmall
                        .copy(fontFamily = FontFamily.Monospace),
                )
                Spacer(Modifier.height(12.dp))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Button(
                        onClick = { save(text) },
                        enabled = text.isNotBlank(),
                        shape = RoundedCornerShape(14.dp),
                    ) {
                        Text("Save")
                    }
                    OutlinedButton(
                        onClick = {
                            picker.launch(
                                arrayOf(
                                    "application/json",
                                    "text/plain",
                                    "application/octet-stream",
                                )
                            )
                        },
                        shape = RoundedCornerShape(14.dp),
                    ) {
                        Text("Choose file")
                    }
                    if (project != null) {
                        Spacer(Modifier.weight(1f))
                        TextButton(
                            onClick = {
                                Push.forget(context)
                                project = Push.projectId(context)
                                failed = false
                                message = if (Push.projectId(context) == null) {
                                    "Push removed. The background watcher delivers notifications again."
                                } else {
                                    "The saved config was removed; this build's bundled one is active."
                                }
                                val prefs = context.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)
                                if (prefs.getBoolean("notify", true)) WatchService.start(context)
                            }
                        ) {
                            Text("Remove", color = Rose)
                        }
                    }
                }
                val note = message
                if (note != null) {
                    Spacer(Modifier.height(10.dp))
                    Text(
                        note,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (failed) Rose else Mint,
                    )
                }

                Spacer(Modifier.height(28.dp))
                HorizontalDivider(color = Line)
                Spacer(Modifier.height(18.dp))
                Text(
                    "Where to get the file",
                    style = MaterialTheme.typography.titleMedium,
                    color = TextHi,
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    "In the Firebase console, open your project's settings, add an " +
                        "Android app with the package name com.clauderemote.app if it " +
                        "isn't there yet, then download google-services.json. The file " +
                        "stays on this phone; it is never uploaded.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextLo,
                )
                Spacer(Modifier.height(12.dp))
                Text(
                    "ClaudeRemote won't send a single push until your computer's " +
                        "bridge also holds the matching Firebase service account — " +
                        "see the README.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Accent,
                )
                Spacer(Modifier.height(40.dp))
            }
        }
    }
}

@Composable
private fun PushStatus(project: String?) {
    val color: Color = if (project != null) Mint else Amber
    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = color.copy(alpha = 0.10f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier
                    .size(10.dp)
                    .background(color, CircleShape)
            )
            Spacer(Modifier.width(14.dp))
            Column {
                Text(
                    if (project != null) "Push is configured" else "Push is off",
                    style = MaterialTheme.typography.titleMedium,
                    color = color,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    if (project != null) {
                        "Project $project. This phone registers with your computer when it connects."
                    } else {
                        "The background watcher delivers notifications instead — " +
                            "slower, and it costs a little battery."
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextLo,
                )
            }
        }
    }
}

/** Read a picked file with a hard ceiling; a google-services.json is a few KB. */
private fun readText(context: Context, uri: Uri): String? = runCatching {
    context.contentResolver.openInputStream(uri)?.use { input ->
        val buffer = ByteArray(256 * 1024)
        var read = 0
        while (read < buffer.size) {
            val n = input.read(buffer, read, buffer.size - read)
            if (n < 0) break
            read += n
        }
        String(buffer, 0, read, Charsets.UTF_8)
    }
}.getOrNull()
