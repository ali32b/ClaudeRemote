package com.clauderemote.app.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ExitToApp
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.clauderemote.app.AppViewModel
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
import kotlinx.coroutines.launch

@Composable
fun SessionsScreen(
    vm: AppViewModel,
    notifyEnabled: Boolean,
    onToggleNotify: () -> Unit,
    onOpen: (Session) -> Unit,
    onDisconnect: () -> Unit,
) {
    val sessions by vm.sessions.collectAsStateWithLifecycle()
    val error by vm.sessionsError.collectAsStateWithLifecycle()
    val connected by vm.connected.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val busyCount = sessions.count { it.status == "busy" }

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
                    Text(
                        "$busyCount working · ${sessions.size} live",
                        style = MaterialTheme.typography.bodyMedium,
                        color = TextLo,
                    )
                }
                IconButton(onClick = { scope.launch { vm.refreshSessions() } }) {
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
                IconButton(onClick = onDisconnect) {
                    Icon(Icons.AutoMirrored.Filled.ExitToApp, contentDescription = "Disconnect", tint = TextLo)
                }
            }

            LazyColumn(
                contentPadding = PaddingValues(horizontal = 20.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.fillMaxSize(),
            ) {
                val err = error
                if (!connected) {
                    item { ConnectingCard(err) }
                } else if (err != null) {
                    item { NoticeCard("Bridge unreachable", err, Rose) }
                }
                items(sessions, key = { it.sessionId }) { session ->
                    SessionCard(session) { onOpen(session) }
                }
                if (connected && sessions.isEmpty() && err == null) {
                    item { EmptyState() }
                }
            }
        }
    }
}

@Composable
private fun SessionCard(session: Session, onClick: () -> Unit) {
    val busy = session.status == "busy"
    Card(
        shape = RoundedCornerShape(20.dp),
        colors = CardDefaults.cardColors(containerColor = InkSurface),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick),
    ) {
        Row(Modifier.padding(18.dp), verticalAlignment = Alignment.CenterVertically) {
            StatusDot(busy)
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
            Spacer(Modifier.width(12.dp))
            StatusChip(if (busy) "working" else "idle", if (busy) Amber else Mint)
        }
    }
}

@Composable
private fun StatusDot(busy: Boolean) {
    val color = if (busy) Amber else Mint
    val transition = rememberInfiniteTransition(label = "dot")
    val pulse by transition.animateFloat(
        initialValue = 0.35f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(900), RepeatMode.Reverse),
        label = "pulse",
    )
    Box(
        Modifier
            .size(12.dp)
            .background(color.copy(alpha = if (busy) pulse else 1f), CircleShape)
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
private fun ConnectingCard(message: String?) {
    val rejected = message?.contains("rejected", ignoreCase = true) == true
    val color = if (rejected) Rose else Amber
    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = color.copy(alpha = 0.10f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
            if (rejected) {
                Box(
                    Modifier
                        .size(10.dp)
                        .background(color, CircleShape)
                )
                Spacer(Modifier.width(16.dp))
            } else {
                CircularProgressIndicator(
                    modifier = Modifier.size(18.dp),
                    strokeWidth = 2.dp,
                    color = color,
                )
                Spacer(Modifier.width(14.dp))
            }
            Column {
                Text(
                    if (rejected) "Pairing rejected" else "Connecting…",
                    style = MaterialTheme.typography.titleMedium,
                    color = color,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    message ?: "Looking for your PC on the LAN, DuckDNS and ntfy.sh. " +
                        "It connects by itself as soon as the bridge is up.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextLo,
                )
            }
        }
    }
}

@Composable
private fun NoticeCard(title: String, message: String, color: Color) {
    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = color.copy(alpha = 0.10f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp)) {
            Text(title, style = MaterialTheme.typography.titleMedium, color = color)
            Spacer(Modifier.height(4.dp))
            Text(message, style = MaterialTheme.typography.bodyMedium, color = TextLo)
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
            "Open a Code tab in Claude Desktop and it will appear here.",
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
