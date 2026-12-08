package com.clauderemote.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.clauderemote.app.AppViewModel
import com.clauderemote.app.ConnectMode
import com.clauderemote.app.data.PairNotice
import com.clauderemote.app.ui.theme.Accent
import com.clauderemote.app.ui.theme.Ink
import com.clauderemote.app.ui.theme.InkSoft
import com.clauderemote.app.ui.theme.InkSurface
import com.clauderemote.app.ui.theme.Mint
import com.clauderemote.app.ui.theme.Rose
import com.clauderemote.app.ui.theme.TextHi
import com.clauderemote.app.ui.theme.TextLo
import com.clauderemote.app.ui.theme.Violet

@Composable
fun ConnectScreen(
    vm: AppViewModel,
    adding: Boolean = false,
    onBack: (() -> Unit)? = null,
) {
    val state by vm.connect.collectAsStateWithLifecycle()
    val mode by vm.connectMode.collectAsStateWithLifecycle()
    val pairBusy by vm.pairBusy.collectAsStateWithLifecycle()
    val pairNotice by vm.pairNotice.collectAsStateWithLifecycle()

    // A notice belongs to the attempt that produced it, not to the next visit.
    // Adding a computer also starts from a blank form, never from the active
    // machine's saved token.
    LaunchedEffect(Unit) {
        if (adding) vm.startAddingComputer() else vm.dismissPairNotice()
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(Brush.verticalGradient(listOf(Ink, InkSoft, Ink)))
    ) {
        Canvas(Modifier.fillMaxSize()) {
            drawCircle(
                brush = Brush.radialGradient(
                    colors = listOf(Violet.copy(alpha = 0.30f), Color.Transparent),
                    center = Offset(size.width * 0.88f, size.height * 0.08f),
                    radius = size.width * 0.75f,
                ),
                radius = size.width * 0.75f,
                center = Offset(size.width * 0.88f, size.height * 0.08f),
            )
            drawCircle(
                brush = Brush.radialGradient(
                    colors = listOf(Accent.copy(alpha = 0.18f), Color.Transparent),
                    center = Offset(size.width * 0.05f, size.height * 0.92f),
                    radius = size.width * 0.65f,
                ),
                radius = size.width * 0.65f,
                center = Offset(size.width * 0.05f, size.height * 0.92f),
            )
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .systemBarsPadding()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 26.dp, vertical = 24.dp),
            verticalArrangement = Arrangement.Center,
        ) {
            if (adding) {
                IconButton(onClick = { onBack?.invoke() }, enabled = !pairBusy) {
                    Icon(
                        Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = "Back to sessions",
                        tint = TextLo,
                    )
                }
                Spacer(Modifier.height(8.dp))
            } else {
                BrandMark()
                Spacer(Modifier.height(22.dp))
            }
            Text(
                if (adding) "Add a computer" else "ClaudeRemote",
                style = MaterialTheme.typography.headlineLarge,
                color = TextHi,
            )
            Spacer(Modifier.height(6.dp))
            Text(
                if (adding) {
                    "Pair another PC that runs the bridge. The computer you already use stays paired."
                } else {
                    "Watch and steer your Code sessions from your phone."
                },
                style = MaterialTheme.typography.bodyLarge,
                color = TextLo,
            )
            Spacer(Modifier.height(30.dp))

            Card(
                shape = RoundedCornerShape(24.dp),
                colors = CardDefaults.cardColors(containerColor = InkSurface.copy(alpha = 0.94f)),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(20.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        ModeChip("Scan QR", mode == ConnectMode.Qr) {
                            vm.setConnectMode(ConnectMode.Qr)
                        }
                        ModeChip("Use a token", mode == ConnectMode.Token) {
                            vm.setConnectMode(ConnectMode.Token)
                        }
                    }
                    Spacer(Modifier.height(18.dp))
                    if (mode == ConnectMode.Qr) {
                        QrPairing(busy = pairBusy, notice = pairNotice)
                    } else {
                        TokenForm(vm = vm, state = state, busy = pairBusy)
                    }
                }
            }

            Spacer(Modifier.height(16.dp))
            Text(
                "End-to-end encrypted. The token stays on your devices and signs every request.",
                style = MaterialTheme.typography.bodySmall,
                color = TextLo.copy(alpha = 0.8f),
            )
            if (!adding) {
                Spacer(Modifier.height(18.dp))
                Text(
                    "Start the bridge on your PC:\n" +
                        "node bridge/bin/claude-remote-bridge.mjs \\\n" +
                        "  --lan --tunnel --warp --ntfy --duckdns <name>",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = TextLo.copy(alpha = 0.8f),
                )
            }
        }
    }
}

/**
 * The no-typing path: the bridge's terminal shows a QR code whose page hands
 * this app a single-use ticket. The code alone is enough — no token is ever
 * read off the screen.
 */
@Composable
private fun QrPairing(busy: Boolean, notice: PairNotice?) {
    Text("Scan the QR code", style = MaterialTheme.typography.titleMedium, color = TextHi)
    Spacer(Modifier.height(6.dp))
    Text(
        "The bridge window on your PC shows a QR code. Scan it with your phone's " +
            "camera — this app opens and pairs itself.",
        style = MaterialTheme.typography.bodyMedium,
        color = TextLo,
    )
    Spacer(Modifier.height(16.dp))
    Step(1, "Start the bridge on your PC.")
    Step(2, "Scan the QR code in its window.")
    Step(3, "If a page asks, tap Open ClaudeRemote.")
    Spacer(Modifier.height(16.dp))
    when {
        busy -> Row(verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(
                modifier = Modifier.size(18.dp),
                strokeWidth = 2.dp,
                color = Accent,
            )
            Spacer(Modifier.width(12.dp))
            Text("Pairing with your PC…", style = MaterialTheme.typography.bodyMedium, color = TextLo)
        }
        notice != null -> Text(
            notice.text,
            style = MaterialTheme.typography.bodyMedium,
            color = if (notice.failed) Rose else Mint,
        )
        else -> Text(
            "The code expires after 30 minutes. Over the internet, start the bridge " +
                "with --pair-remote and scan the remote code.",
            style = MaterialTheme.typography.bodySmall,
            color = TextLo.copy(alpha = 0.8f),
        )
    }
}

@Composable
private fun Step(number: Int, text: String) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.padding(vertical = 4.dp),
    ) {
        Box(
            modifier = Modifier
                .size(22.dp)
                .background(Accent.copy(alpha = 0.16f), CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Text("$number", style = MaterialTheme.typography.labelMedium, color = Accent)
        }
        Spacer(Modifier.width(12.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = TextLo)
    }
}

/** The typed path, kept for anyone who already holds the token. */
@Composable
private fun TokenForm(vm: AppViewModel, state: com.clauderemote.app.ConnectState, busy: Boolean) {
    Text("Use a token", style = MaterialTheme.typography.titleMedium, color = TextHi)
    Spacer(Modifier.height(6.dp))
    Text(
        "Enter the pairing token shown by the bridge. This is the only setup — " +
            "afterwards the app finds your PC by itself, at home or anywhere else.",
        style = MaterialTheme.typography.bodyMedium,
        color = TextLo,
    )
    Spacer(Modifier.height(16.dp))
    OutlinedTextField(
        value = state.token,
        onValueChange = vm::updateToken,
        label = { Text("Pairing token") },
        singleLine = true,
        shape = RoundedCornerShape(14.dp),
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        modifier = Modifier.fillMaxWidth(),
    )
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        value = state.duckName,
        onValueChange = vm::updateDuckName,
        label = { Text("DuckDNS name (optional)") },
        placeholder = { Text("my-claude.duckdns.org") },
        supportingText = {
            Text(
                "Recommended. A stable name lets the app find your PC even " +
                    "after a restart, or after it has been off for days.",
            )
        },
        singleLine = true,
        shape = RoundedCornerShape(14.dp),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
        modifier = Modifier.fillMaxWidth(),
    )
    val error = state.error
    if (error != null) {
        Spacer(Modifier.height(12.dp))
        Text(error, color = Rose, style = MaterialTheme.typography.bodyMedium)
    }
    Spacer(Modifier.height(18.dp))
    Button(
        onClick = vm::pair,
        enabled = !state.busy && !busy,
        shape = RoundedCornerShape(16.dp),
        modifier = Modifier
            .fillMaxWidth()
            .height(52.dp),
    ) {
        if (state.busy) {
            CircularProgressIndicator(
                modifier = Modifier.size(20.dp),
                strokeWidth = 2.dp,
                color = MaterialTheme.colorScheme.onPrimary,
            )
            Spacer(Modifier.size(10.dp))
        }
        Text(
            if (state.busy) "Pairing…" else "Pair",
            style = MaterialTheme.typography.titleMedium,
        )
    }
}

@Composable
private fun ModeChip(text: String, selected: Boolean, onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .background(
                if (selected) Accent else Color.White.copy(alpha = 0.06f),
                RoundedCornerShape(50),
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 8.dp)
    ) {
        Text(
            text,
            style = MaterialTheme.typography.labelLarge,
            color = if (selected) Ink else TextLo,
        )
    }
}

@Composable
private fun BrandMark() {
    Box(
        modifier = Modifier
            .size(58.dp)
            .background(Brush.linearGradient(listOf(Accent, Violet)), RoundedCornerShape(18.dp)),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            "CR",
            color = Ink,
            fontWeight = FontWeight.Bold,
            style = MaterialTheme.typography.titleLarge,
        )
    }
}
