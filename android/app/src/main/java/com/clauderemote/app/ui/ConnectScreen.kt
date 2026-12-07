package com.clauderemote.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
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
import com.clauderemote.app.ui.theme.Accent
import com.clauderemote.app.ui.theme.Ink
import com.clauderemote.app.ui.theme.InkSoft
import com.clauderemote.app.ui.theme.InkSurface
import com.clauderemote.app.ui.theme.Rose
import com.clauderemote.app.ui.theme.TextHi
import com.clauderemote.app.ui.theme.TextLo
import com.clauderemote.app.ui.theme.Violet

@Composable
fun ConnectScreen(vm: AppViewModel) {
    val state by vm.connect.collectAsStateWithLifecycle()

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
            BrandMark()
            Spacer(Modifier.height(22.dp))
            Text("ClaudeRemote", style = MaterialTheme.typography.headlineLarge, color = TextHi)
            Spacer(Modifier.height(6.dp))
            Text(
                "Watch and steer your Code sessions from your phone.",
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
                    Text(
                        "Connect to your bridge",
                        style = MaterialTheme.typography.titleMedium,
                        color = TextHi,
                    )
                    Spacer(Modifier.height(16.dp))
                    OutlinedTextField(
                        value = state.url,
                        onValueChange = vm::updateUrl,
                        label = { Text("Bridge URL") },
                        placeholder = { Text("http://192.168.2.6:8787 or empty") },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(16.dp))
                    Text(
                        "Discovery",
                        style = MaterialTheme.typography.labelLarge,
                        color = TextLo,
                    )
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf("off" to "Off", "duckdns" to "DuckDNS", "ntfy" to "ntfy")
                            .forEach { (mode, label) ->
                                FilterChip(
                                    selected = state.discovery == mode,
                                    onClick = { vm.updateDiscovery(mode) },
                                    label = { Text(label) },
                                )
                            }
                    }
                    when (state.discovery) {
                        "duckdns" -> {
                            Spacer(Modifier.height(12.dp))
                            OutlinedTextField(
                                value = state.duckName,
                                onValueChange = vm::updateDuckName,
                                label = { Text("DuckDNS name") },
                                placeholder = { Text("cr-ali.duckdns.org") },
                                supportingText = {
                                    Text("Finds the new tunnel URL automatically when you're away.")
                                },
                                singleLine = true,
                                shape = RoundedCornerShape(14.dp),
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        "ntfy" -> {
                            Spacer(Modifier.height(8.dp))
                            Text(
                                "Uses a private ntfy.sh topic derived from the pairing token. " +
                                    "No account needed.",
                                style = MaterialTheme.typography.bodySmall,
                                color = TextLo,
                            )
                        }
                    }
                    Spacer(Modifier.height(12.dp))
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
                    val error = state.error
                    if (error != null) {
                        Spacer(Modifier.height(12.dp))
                        Text(error, color = Rose, style = MaterialTheme.typography.bodyMedium)
                    }
                    Spacer(Modifier.height(18.dp))
                    Button(
                        onClick = vm::connect,
                        enabled = !state.busy,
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
                            Spacer(Modifier.width(10.dp))
                        }
                        Text(
                            if (state.busy) "Connecting…" else "Connect",
                            style = MaterialTheme.typography.titleMedium,
                        )
                    }
                }
            }

            Spacer(Modifier.height(18.dp))
            Text(
                "Start the bridge on your PC:\n" +
                    "node bridge/bin/claude-remote-bridge.mjs --lan\n\n" +
                    "Remote (pick one):\n" +
                    "… --tunnel --warp --ntfy\n" +
                    "… --tunnel --warp --duckdns <name>",
                style = MaterialTheme.typography.bodyMedium,
                fontFamily = FontFamily.Monospace,
                color = TextLo.copy(alpha = 0.8f),
            )
        }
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
