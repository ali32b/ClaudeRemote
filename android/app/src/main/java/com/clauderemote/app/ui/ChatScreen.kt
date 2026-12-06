package com.clauderemote.app.ui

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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.clauderemote.app.AppViewModel
import com.clauderemote.app.data.Session
import com.clauderemote.app.data.TranscriptBlock
import com.clauderemote.app.data.TranscriptEntry
import com.clauderemote.app.ui.theme.Accent
import com.clauderemote.app.ui.theme.Amber
import com.clauderemote.app.ui.theme.Ink
import com.clauderemote.app.ui.theme.InkElevated
import com.clauderemote.app.ui.theme.InkSoft
import com.clauderemote.app.ui.theme.InkSurface
import com.clauderemote.app.ui.theme.Line
import com.clauderemote.app.ui.theme.Mint
import com.clauderemote.app.ui.theme.Rose
import com.clauderemote.app.ui.theme.TextHi
import com.clauderemote.app.ui.theme.TextLo
import com.clauderemote.app.ui.theme.Violet

@Composable
fun ChatScreen(vm: AppViewModel, session: Session, onBack: () -> Unit) {
    val entries by vm.entries.collectAsStateWithLifecycle()
    val sendError by vm.sendError.collectAsStateWithLifecycle()
    val sendNotice by vm.sendNotice.collectAsStateWithLifecycle()
    var input by rememberSaveable { mutableStateOf("") }
    val listState = rememberLazyListState()

    LaunchedEffect(session.sessionId) { vm.openChat(session.sessionId) }
    LaunchedEffect(entries.size) {
        if (entries.isNotEmpty()) listState.animateScrollToItem(entries.lastIndex)
    }

    val send = {
        val text = input.trim()
        if (text.isNotEmpty()) {
            vm.send(text)
            input = ""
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
                .imePadding()
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = onBack) {
                    Icon(
                        Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = "Back",
                        tint = TextHi,
                    )
                }
                Column(Modifier.weight(1f)) {
                    Text(
                        session.name,
                        style = MaterialTheme.typography.titleMedium,
                        color = TextHi,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val busy = session.status == "busy"
                    Text(
                        if (busy) "working…" else "idle",
                        style = MaterialTheme.typography.labelMedium,
                        color = if (busy) Amber else Mint,
                    )
                }
            }

            LazyColumn(
                state = listState,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                if (entries.isEmpty()) {
                    item {
                        Text(
                            "No messages yet — say hello to the session.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = TextLo,
                            textAlign = TextAlign.Center,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 60.dp),
                        )
                    }
                }
                items(entries) { entry -> MessageRow(entry) }
            }

            val err = sendError
            if (err != null) {
                Text(
                    err,
                    color = Rose,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp),
                )
            }

            val notice = sendNotice
            if (notice != null) {
                Text(
                    notice,
                    color = Mint,
                    style = MaterialTheme.typography.labelSmall,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp),
                )
            }

            Composer(input = input, onInput = { input = it }, onSend = send)
        }
    }
}

@Composable
private fun MessageRow(entry: TranscriptEntry) {
    val blocks = entry.blocks
    // The engine stores tool results as separate `user` turns; they are part of
    // Claude's work, not prompts typed by the user, so they get no "You" card.
    val toolOnly = blocks.isNotEmpty() &&
        blocks.all { it.type == "tool_use" || it.type == "tool_result" }
    val isUser = entry.role == "user" && !toolOnly

    Column(
        Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        if (!toolOnly) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    when {
                        isUser && entry.isMeta -> "Session message"
                        isUser -> "You"
                        entry.role == "system" -> "System"
                        else -> "Claude"
                    },
                    style = MaterialTheme.typography.labelMedium,
                    color = if (isUser) Accent else TextLo,
                )
                if (entry.isMeta) {
                    Spacer(Modifier.width(6.dp))
                    Text(
                        "via bridge",
                        style = MaterialTheme.typography.labelSmall,
                        color = TextLo.copy(alpha = 0.6f),
                    )
                }
                Spacer(Modifier.weight(1f))
                entry.ts?.let {
                    Text(
                        formatTime(it),
                        style = MaterialTheme.typography.labelSmall,
                        color = TextLo.copy(alpha = 0.55f),
                    )
                }
            }
        }

        if (isUser) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Accent.copy(alpha = 0.09f), RoundedCornerShape(14.dp))
                    .border(1.dp, Accent.copy(alpha = 0.26f), RoundedCornerShape(14.dp))
                    .padding(horizontal = 13.dp, vertical = 11.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                blocks.forEach { block -> BlockContent(block, TextHi) }
            }
        } else {
            Column(
                Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                blocks.forEach { block -> BlockContent(block, TextHi) }
            }
        }
    }
}

@Composable
private fun BlockContent(block: TranscriptBlock, textColor: Color) {
    when (block.type) {
        "tool_use" -> ToolCallCard(block.name ?: "tool", block.text)
        "tool_result" -> ToolResultCard(block.text)
        else -> if (block.text.isNotBlank()) MarkdownBody(block.text, textColor)
    }
}

/** Renders a message the way the Code tab does: prose, code fences and inline code. */
@Composable
private fun MarkdownBody(source: String, color: Color) {
    val blocks = remember(source) { parseMarkdown(source) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        blocks.forEach { block ->
            when (block) {
                is MdBlock.Prose -> Text(
                    text = inlineStyled(block.text),
                    style = MaterialTheme.typography.bodyMedium.copy(textDirection = TextDirection.Content),
                    color = color,
                )
                is MdBlock.Heading -> Text(
                    text = inlineStyled(block.text),
                    style = (if (block.level <= 2) {
                        MaterialTheme.typography.titleMedium
                    } else {
                        MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold)
                    }).copy(textDirection = TextDirection.Content),
                    color = color,
                )
                is MdBlock.Code -> CodeCard(block.language, block.text)
            }
        }
    }
}

@Composable
private fun inlineStyled(source: String): AnnotatedString =
    remember(source) { inlineMarkdown(source) }

private fun inlineMarkdown(source: String): AnnotatedString = buildAnnotatedString {
    var i = 0
    while (i < source.length) {
        val boldAt = source.indexOf("**", i)
        val codeAt = source.indexOf('`', i)
        val linkAt = source.indexOf('[', i)
        val next = listOf(boldAt, codeAt, linkAt).filter { it >= 0 }.minOrNull() ?: source.length
        if (next > i) append(source.substring(i, next))
        when (next) {
            source.length -> break
            boldAt -> {
                val end = source.indexOf("**", boldAt + 2)
                if (end < 0) {
                    append(source.substring(boldAt))
                    break
                }
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                    append(source.substring(boldAt + 2, end))
                }
                i = end + 2
            }
            codeAt -> {
                val end = source.indexOf('`', codeAt + 1)
                if (end < 0) {
                    append(source.substring(codeAt))
                    break
                }
                withStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        color = Accent,
                        background = InkElevated,
                    )
                ) {
                    append(source.substring(codeAt + 1, end))
                }
                i = end + 1
            }
            else -> {
                val labelEnd = source.indexOf("](", linkAt + 1)
                val urlEnd = if (labelEnd >= 0) source.indexOf(')', labelEnd + 2) else -1
                if (labelEnd < 0 || urlEnd < 0) {
                    append(source.substring(linkAt))
                    break
                }
                val label = source.substring(linkAt + 1, labelEnd)
                val url = source.substring(labelEnd + 2, urlEnd).trim()
                if (url.startsWith("http://") || url.startsWith("https://")) {
                    withLink(
                        LinkAnnotation.Url(
                            url,
                            TextLinkStyles(
                                style = SpanStyle(
                                    color = Accent,
                                    textDecoration = TextDecoration.Underline,
                                )
                            ),
                        )
                    ) {
                        append(label)
                    }
                } else {
                    append(label)
                }
                i = urlEnd + 1
            }
        }
    }
}

@Composable
private fun CodeCard(language: String?, code: String) {
    Column(
        Modifier
            .fillMaxWidth()
            .background(Ink, RoundedCornerShape(12.dp))
            .border(1.dp, Line, RoundedCornerShape(12.dp))
            .padding(vertical = 10.dp)
    ) {
        if (language != null) {
            Text(
                language,
                style = MaterialTheme.typography.labelSmall,
                color = TextLo.copy(alpha = 0.7f),
                modifier = Modifier.padding(horizontal = 12.dp),
            )
            Spacer(Modifier.height(5.dp))
        }
        Text(
            code,
            fontFamily = FontFamily.Monospace,
            color = TextHi,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            softWrap = false,
            modifier = Modifier
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 12.dp),
        )
    }
}

@Composable
private fun ToolCallCard(name: String, summary: String) {
    Row(
        Modifier
            .fillMaxWidth()
            .background(InkSurface, RoundedCornerShape(12.dp))
            .border(1.dp, Line, RoundedCornerShape(12.dp))
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            name,
            style = MaterialTheme.typography.labelMedium,
            color = Mint,
            fontFamily = FontFamily.Monospace,
            modifier = Modifier
                .background(Mint.copy(alpha = 0.12f), RoundedCornerShape(6.dp))
                .padding(horizontal = 7.dp, vertical = 3.dp),
        )
        if (summary.isNotBlank()) {
            Spacer(Modifier.width(10.dp))
            Text(
                summary,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = TextLo,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun ToolResultCard(text: String) {
    var expanded by remember(text) { mutableStateOf(false) }
    val lines = text.count { it == '\n' } + 1
    val collapsible = lines > 6 || text.length > 320

    Column(
        Modifier
            .fillMaxWidth()
            .background(Ink.copy(alpha = 0.5f), RoundedCornerShape(12.dp))
            .border(1.dp, Line.copy(alpha = 0.7f), RoundedCornerShape(12.dp))
            .clickable(enabled = collapsible) { expanded = !expanded }
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "result",
                style = MaterialTheme.typography.labelSmall,
                color = TextLo.copy(alpha = 0.65f),
            )
            Spacer(Modifier.weight(1f))
            if (collapsible) {
                Text(
                    if (expanded) "collapse" else "expand",
                    style = MaterialTheme.typography.labelSmall,
                    color = Accent,
                )
            }
        }
        Text(
            text.ifBlank { "(empty)" },
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
            lineHeight = 17.sp,
            color = TextLo,
            maxLines = if (expanded) Int.MAX_VALUE else 6,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private sealed interface MdBlock {
    data class Prose(val text: String) : MdBlock
    data class Heading(val level: Int, val text: String) : MdBlock
    data class Code(val language: String?, val text: String) : MdBlock
}

private fun parseMarkdown(source: String): List<MdBlock> {
    val lines = source.split('\n')
    val out = mutableListOf<MdBlock>()
    val paragraph = StringBuilder()

    fun flush() {
        val text = paragraph.toString().trimEnd()
        if (text.isNotBlank()) out.add(MdBlock.Prose(text))
        paragraph.clear()
    }

    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        val trimmed = line.trimStart()
        if (trimmed.startsWith("```")) {
            flush()
            val language = trimmed.removePrefix("```").trim().ifBlank { null }
            val code = StringBuilder()
            i++
            while (i < lines.size && !lines[i].trimStart().startsWith("```")) {
                code.append(lines[i]).append('\n')
                i++
            }
            out.add(MdBlock.Code(language, code.toString().trimEnd('\n')))
        } else if (line.isBlank()) {
            flush()
        } else {
            val hashes = trimmed.takeWhile { it == '#' }
            if (hashes.isNotEmpty() && trimmed.getOrNull(hashes.length) == ' ') {
                flush()
                out.add(MdBlock.Heading(hashes.length, trimmed.substring(hashes.length + 1).trim()))
            } else {
                paragraph.append(formatListLine(line)).append('\n')
            }
        }
        i++
    }
    flush()
    return out
}

/** Bullets and task boxes, the way the Code tab previews them. */
private fun formatListLine(line: String): String {
    val trimmed = line.trimStart()
    val indent = " ".repeat((line.length - trimmed.length).coerceAtMost(6))
    return when {
        trimmed.startsWith("- [ ] ") -> indent + "☐ " + trimmed.removePrefix("- [ ] ")
        trimmed.startsWith("- [x] ") || trimmed.startsWith("- [X] ") ->
            indent + "☑ " + trimmed.substring(6)
        trimmed.startsWith("- ") -> indent + "• " + trimmed.removePrefix("- ")
        trimmed.startsWith("* ") && !trimmed.startsWith("**") ->
            indent + "• " + trimmed.removePrefix("* ")
        else -> line
    }
}

@Composable
private fun Composer(input: String, onInput: (String) -> Unit, onSend: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.Bottom,
    ) {
        OutlinedTextField(
            value = input,
            onValueChange = onInput,
            placeholder = { Text("Message the session…") },
            shape = RoundedCornerShape(22.dp),
            maxLines = 4,
            modifier = Modifier.weight(1f),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
            keyboardActions = KeyboardActions(onSend = { onSend() }),
        )
        Spacer(Modifier.width(10.dp))
        Box(
            modifier = Modifier
                .size(52.dp)
                .background(
                    if (input.isBlank()) {
                        Brush.linearGradient(listOf(Line, Line))
                    } else {
                        Brush.linearGradient(listOf(Accent, Violet))
                    },
                    CircleShape,
                )
                .clickable(enabled = input.isNotBlank(), onClick = onSend),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                Icons.AutoMirrored.Filled.Send,
                contentDescription = "Send",
                tint = if (input.isBlank()) TextLo else Ink,
            )
        }
    }
}

private fun formatTime(iso: String): String = runCatching {
    java.time.Instant.parse(iso)
        .atZone(java.time.ZoneId.systemDefault())
        .format(java.time.format.DateTimeFormatter.ofPattern("HH:mm"))
}.getOrDefault("")
