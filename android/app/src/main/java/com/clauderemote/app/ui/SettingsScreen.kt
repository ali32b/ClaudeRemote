package com.clauderemote.app.ui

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
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.clauderemote.app.AppViewModel
import com.clauderemote.app.Push
import com.clauderemote.app.data.PushInfo
import com.clauderemote.app.ui.theme.Accent
import com.clauderemote.app.ui.theme.Amber
import com.clauderemote.app.ui.theme.Ink
import com.clauderemote.app.ui.theme.InkSoft
import com.clauderemote.app.ui.theme.Line
import com.clauderemote.app.ui.theme.Mint
import com.clauderemote.app.ui.theme.TextHi
import com.clauderemote.app.ui.theme.TextLo
import kotlinx.coroutines.launch

/**
 * Settings are split by who owns them. This phone owns one thing — whether it
 * shows notifications. Instant push is configured on the computer (the tray's
 * dashboard attaches the Firebase key and app config); the app pulls the app
 * config over the sealed channel and registers itself, so there is nothing to
 * paste here and no second place to keep in step.
 */
@Composable
fun SettingsScreen(vm: AppViewModel, onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val notifyEnabled by vm.notify.collectAsStateWithLifecycle()
    val notifyWhileOpen by vm.notifyWhileOpen.collectAsStateWithLifecycle()
    val keepScreenOn by vm.keepScreenOn.collectAsStateWithLifecycle()
    var info by remember { mutableStateOf<PushInfo?>(null) }
    var loading by remember { mutableStateOf(true) }
    var message by remember { mutableStateOf<String?>(null) }
    var failed by remember { mutableStateOf(false) }

    suspend fun refresh() {
        info = vm.pushInfo()
        loading = false
    }

    LaunchedEffect(Unit) { refresh() }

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
                    "This phone",
                    style = MaterialTheme.typography.titleLarge,
                    color = TextHi,
                )
                Spacer(Modifier.height(12.dp))
                NotifyCard(
                    enabled = notifyEnabled,
                    onToggle = { vm.setNotificationsEnabled(it) },
                )

                if (notifyEnabled) {
                    Spacer(Modifier.height(12.dp))
                    NotifyWhileOpenCard(
                        enabled = notifyWhileOpen,
                        onToggle = { vm.setNotifyWhileOpen(it) },
                    )
                }

                Spacer(Modifier.height(12.dp))
                KeepScreenOnCard(
                    enabled = keepScreenOn,
                    onToggle = { vm.setKeepScreenOn(it) },
                )

                Spacer(Modifier.height(28.dp))
                HorizontalDivider(color = Line)
                Spacer(Modifier.height(22.dp))

                Text(
                    "Instant push",
                    style = MaterialTheme.typography.titleLarge,
                    color = TextHi,
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    "Push is set up once on your computer, in the tray's dashboard. " +
                        "Notifications arrive the moment a session finishes, through " +
                        "your own free Firebase project — never a server of ours. " +
                        "Without it, the app keeps a slow background watch instead.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextLo,
                )
                Spacer(Modifier.height(16.dp))
                PushStatus(info, loading)
                Spacer(Modifier.height(12.dp))

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    OutlinedButton(
                        onClick = {
                            scope.launch {
                                val moved = vm.pullPushConfig()
                                refresh()
                                failed = false
                                message = if (moved) {
                                    "The app config came down from your computer and is active now."
                                } else {
                                    "Already up to date — the computer has nothing newer."
                                }
                            }
                        },
                        shape = RoundedCornerShape(14.dp),
                    ) {
                        Text("Check now")
                    }
                    val local = Push.projectId(context)
                    if (local != null) {
                        Text(
                            "On this phone: $local",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextLo,
                        )
                    }
                }

                val note = message
                if (note != null) {
                    Spacer(Modifier.height(10.dp))
                    Text(
                        note,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (failed) Amber else Mint,
                    )
                }

                Spacer(Modifier.height(26.dp))
                Text(
                    "The service-account key and the app config stay on your " +
                        "computer. The app receives the config over the encrypted " +
                        "pairing channel, and nothing is uploaded anywhere.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Accent,
                )
                Spacer(Modifier.height(40.dp))
            }
        }
    }
}

@Composable
private fun NotifyCard(enabled: Boolean, onToggle: (Boolean) -> Unit) {
    ToggleCard(
        title = "Notifications",
        subtitle = if (enabled) {
            "On — instant push when your computer can send it, the " +
                "background watcher otherwise."
        } else {
            "Off — nothing is delivered while the app is closed."
        },
        enabled = enabled,
        onToggle = onToggle,
    )
}

@Composable
private fun NotifyWhileOpenCard(enabled: Boolean, onToggle: (Boolean) -> Unit) {
    ToggleCard(
        title = "Notify while open",
        subtitle = if (enabled) {
            "On - a finished session notifies you even while the app is open. " +
                "The chat you are already reading stays quiet."
        } else {
            "Off - notifications only arrive while the app is in the background."
        },
        enabled = enabled,
        onToggle = onToggle,
    )
}

@Composable
private fun KeepScreenOnCard(enabled: Boolean, onToggle: (Boolean) -> Unit) {
    ToggleCard(
        title = "Keep screen on",
        subtitle = if (enabled) {
            "On — the screen stays awake while the app is open."
        } else {
            "Off — the screen sleeps normally."
        },
        enabled = enabled,
        onToggle = onToggle,
    )
}

@Composable
private fun ToggleCard(
    title: String,
    subtitle: String,
    enabled: Boolean,
    onToggle: (Boolean) -> Unit,
) {
    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = Line.copy(alpha = 0.22f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    title,
                    style = MaterialTheme.typography.titleMedium,
                    color = TextHi,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    subtitle,
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextLo,
                )
            }
            Spacer(Modifier.width(12.dp))
            Switch(checked = enabled, onCheckedChange = onToggle)
        }
    }
}

@Composable
private fun PushStatus(info: PushInfo?, loading: Boolean) {
    val color: Color
    val title: String
    val body: String
    when {
        loading -> {
            color = TextLo
            title = "Checking…"
            body = "Asking your computer how push is set up."
        }
        info == null -> {
            color = Amber
            title = "Can't reach the computer"
            body = "The status comes from the bridge. Open this screen from a connected " +
                "session, or check that the tray is running."
        }
        info.projectId != null && info.ready -> {
            color = Mint
            title = "Push is on"
            body = "Project ${info.projectId} · ${info.devices} phone" +
                (if (info.devices == 1) "" else "s") +
                " registered. This phone joins on its next connection."
        }
        info.projectId != null -> {
            color = Amber
            title = "Push can't send yet"
            body = "The app config is on your computer, but the service-account key is " +
                "missing — attach it in the tray's dashboard."
        }
        else -> {
            color = Amber
            title = "Push is off"
            body = "Nothing is attached on your computer yet. Open the tray's dashboard " +
                "and add google-services.json and the service-account key."
        }
    }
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
                    title,
                    style = MaterialTheme.typography.titleMedium,
                    color = color,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    body,
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextLo,
                )
            }
        }
    }
}
