package com.clauderemote.app.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

val Ink = Color(0xFF070B14)
val InkSoft = Color(0xFF0B1222)
val InkSurface = Color(0xFF101828)
val InkElevated = Color(0xFF16213A)
val Line = Color(0xFF22304C)
val Accent = Color(0xFF7C9CFF)
val AccentDeep = Color(0xFF5B7BFF)
val Violet = Color(0xFF9B7CFF)
val Mint = Color(0xFF34D399)
val Amber = Color(0xFFF5A524)
val Rose = Color(0xFFFF6B80)
val TextHi = Color(0xFFE9EEF9)
val TextLo = Color(0xFF93A0B8)

private val DarkColors = darkColorScheme(
    primary = Accent,
    onPrimary = Color(0xFF081020),
    primaryContainer = AccentDeep,
    onPrimaryContainer = Color(0xFF06101F),
    secondary = Violet,
    onSecondary = Color(0xFF0B1020),
    background = Ink,
    onBackground = TextHi,
    surface = InkSurface,
    onSurface = TextHi,
    surfaceVariant = InkElevated,
    onSurfaceVariant = TextLo,
    outline = Line,
    error = Rose,
)

private val AppTypography = Typography(
    headlineLarge = TextStyle(fontWeight = FontWeight.Bold, fontSize = 34.sp, letterSpacing = (-0.5).sp),
    headlineMedium = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 24.sp),
    titleLarge = TextStyle(fontWeight = FontWeight.SemiBold, fontSize = 20.sp),
    titleMedium = TextStyle(fontWeight = FontWeight.Medium, fontSize = 16.sp),
    bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = 24.sp),
    bodyMedium = TextStyle(fontSize = 14.sp, lineHeight = 21.sp),
    labelMedium = TextStyle(fontWeight = FontWeight.Medium, fontSize = 12.sp, letterSpacing = 0.4.sp),
    labelSmall = TextStyle(fontWeight = FontWeight.Medium, fontSize = 11.sp, letterSpacing = 0.4.sp),
)

@Composable
fun ClaudeRemoteTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = DarkColors,
        typography = AppTypography,
        content = content,
    )
}
