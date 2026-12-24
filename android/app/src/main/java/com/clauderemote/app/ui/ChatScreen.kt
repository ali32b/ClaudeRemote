package com.clauderemote.app.ui

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.Image
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Done
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.List
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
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
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.clauderemote.app.AppViewModel
import com.clauderemote.app.ChatImageState
import com.clauderemote.app.data.Ask
import com.clauderemote.app.data.AskQuestion
import com.clauderemote.app.data.CompactInfo
import com.clauderemote.app.data.EditDiff
import com.clauderemote.app.data.InboundPolicy
import com.clauderemote.app.data.Photo
import com.clauderemote.app.data.Plan
import com.clauderemote.app.data.PlanItem
import com.clauderemote.app.data.QueuedMessage
import com.clauderemote.app.data.Session
import com.clauderemote.app.data.TranscriptEntry
import com.clauderemote.app.data.Turn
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** True when the newest row is composed and fully visible at the viewport end. */
private fun LazyListState.isAtEnd(): Boolean {
    val info = layoutInfo
    if (info.totalItemsCount == 0) return true
    val last = info.visibleItemsInfo.lastOrNull() ?: return false
    val end = info.viewportEndOffset - info.afterContentPadding
    return last.index == info.totalItemsCount - 1 && last.offset + last.size <= end + 1
}

@Composable
fun ChatScreen(
    vm: AppViewModel,
    session: Session,
    onBack: () -> Unit,
    onOpenSubagent: (String) -> Unit = {},
) {
    val entries by vm.entries.collectAsStateWithLifecycle()
    val images by vm.images.collectAsStateWithLifecycle()
    val plan by vm.plan.collectAsStateWithLifecycle()
    val sendError by vm.sendError.collectAsStateWithLifecycle()
    val sendNotice by vm.sendNotice.collectAsStateWithLifecycle()
    val inbound by vm.inbound.collectAsStateWithLifecycle()
    val queued by vm.queued.collectAsStateWithLifecycle()
    val queueBusyId by vm.queueBusyId.collectAsStateWithLifecycle()
    val connected by vm.connected.collectAsStateWithLifecycle()
    val chatLoaded by vm.chatLoaded.collectAsStateWithLifecycle()
    val refreshing by vm.refreshing.collectAsStateWithLifecycle()
    val stopping by vm.stopping.collectAsStateWithLifecycle()
    val connectionError by vm.sessionsError.collectAsStateWithLifecycle()
    var input by rememberSaveable { mutableStateOf("") }
    var confirmEnable by remember { mutableStateOf(false) }
    var editTarget by remember { mutableStateOf<QueuedMessage?>(null) }
    var editText by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<QueuedMessage?>(null) }
    // A picked photo uploads at once; the send then carries the path the
    // bridge saved it to, which is exactly what the session can read.
    var photo by remember { mutableStateOf<PhotoReady?>(null) }
    var uploading by remember { mutableStateOf(false) }
    var photoError by remember { mutableStateOf<String?>(null) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val pickPhoto = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        val app = context.applicationContext
        scope.launch {
            uploading = true
            photoError = null
            runCatching {
                val (bytes, thumb) = withContext(Dispatchers.IO) {
                    Photo.prepare(app, uri) to Photo.thumbnail(app, uri)?.asImageBitmap()
                }
                PhotoReady(path = vm.uploadPhoto(bytes), name = displayName(app, uri), thumb = thumb)
            }
                .onSuccess { photo = it }
                .onFailure { photoError = it.message ?: "Could not upload that photo" }
            uploading = false
        }
    }
    // Expanded tool groups live above the list, keyed by the group's stable
    // key. A new message must not close a group the reader opened: a group
    // inside the LazyColumn can be disposed while scrolled away, and its saved
    // state is tied to the key, so the screen owns it instead.
    val openGroups = remember { mutableStateMapOf<String, Boolean>() }
    val listState = rememberLazyListState()
    val timeline = remember(entries) { buildTimeline(entries) }

    // Normally this chat is being opened; after a configuration change the
    // view model still has it open, and re-opening would wipe the transcript
    // it already holds.
    LaunchedEffect(session.sessionId) {
        editTarget = null
        deleteTarget = null
        if (vm.openSessionId != session.sessionId) vm.openChat(session.sessionId)
    }

    // Follow new entries only while the reader is at the bottom, the way the
    // Code tab behaves. A drag up disarms the follow; reaching the bottom again
    // re-arms it. Both are level-triggered flows, not one-shot effects: a flick
    // that settles at the bottom, typing, or a new row while pinned at the end
    // all behave. Note that appending a row alone must never disarm the follow
    // — the new row is exactly what we still want to scroll to.
    val readingHistory by listState.interactionSource.collectIsDraggedAsState()
    var follow by remember { mutableStateOf(true) }
    LaunchedEffect(listState) {
        snapshotFlow { readingHistory }.collect { dragging ->
            if (dragging) {
                follow = false
            } else if (listState.isAtEnd()) {
                // A drag that never left the bottom (a short swipe, a bounce)
                // disarms the follow without any atEnd change to re-arm it.
                follow = true
            }
        }
    }
    LaunchedEffect(listState) {
        snapshotFlow { listState.isAtEnd() }.collect { atEnd -> if (atEnd) follow = true }
    }
    // Ask for the newest row before the frame that lays it out, not after it:
    // a scrollBy here would run only once the new message has already been
    // drawn below the fold. Offset 0 is the exact, documented request — the
    // row's top goes to the viewport top, and the list clamps it to the true
    // content end. A big offset is a trap: a negative one asks for a position
    // above the content, so the list searches backwards to fill the viewport,
    // which reads as random jumps into history.
    LaunchedEffect(follow, listState, timeline.size, entries.size) {
        if (!follow || timeline.isEmpty()) return@LaunchedEffect
        if (!readingHistory) listState.requestScrollToItem(timeline.lastIndex)
    }

    // Keep watching the layout while the tail is followed: a row can grow
    // after the frame that added it — a group gains a step, the plan card
    // above the list appears or grows, the keyboard resizes the viewport — and
    // each of those moves the true end below the fold until something else
    // triggers a scroll. When the newest row is already on screen, scroll
    // forward by exactly how far it hangs below the end.
    //
    // This watcher lives on its own effect, keyed only on the follow flag: the
    // request above restarts on every arriving entry, and if the correction
    // lived there too, a fast stream would cancel it before the layout pass
    // that needs it ever ran — the tail grew while the list stood still.
    LaunchedEffect(follow, listState) {
        if (!follow) return@LaunchedEffect
        snapshotFlow { listState.layoutInfo }.collect { info ->
            if (readingHistory) return@collect
            val total = info.totalItemsCount
            if (total == 0) return@collect
            val last = info.visibleItemsInfo.lastOrNull()
            if (last == null || last.index < total - 1) {
                // The newest row is not composed yet; this request is applied
                // at the next measure.
                listState.requestScrollToItem(total - 1)
            } else {
                val end = info.viewportEndOffset - info.afterContentPadding
                val below = last.offset + last.size - end
                if (below > 1) listState.scrollBy(below.toFloat())
            }
        }
    }

    // Pulling down at the top loads one page of older history, like scrolling
    // back through the Code tab. Every fresh drag there asks for the next page.
    LaunchedEffect(listState) {
        snapshotFlow { readingHistory to listState.firstVisibleItemIndex }
            .collect { (reading, index) -> if (reading && index == 0) vm.loadOlder() }
    }

    val send = {
        val text = input.trim()
        val attached = photo
        if (text.isNotEmpty() || attached != null) {
            val sent = vm.send(
                when {
                    attached == null -> text
                    text.isEmpty() -> "[photo: ${attached.path}]"
                    else -> "$text\n\n[photo: ${attached.path}]"
                }
            )
            // Nothing left the phone: keep the text and the photo so the
            // reader can retry once the bridge is back.
            if (sent) {
                input = ""
                photo = null
                photoError = null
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
                .imePadding()
        ) {
            ChatTopBar(
                session = session,
                connected = connected,
                refreshing = refreshing,
                stopping = stopping,
                onBack = onBack,
                onRefresh = vm::refreshChat,
                onStop = vm::stop,
            )

            // A down bridge must be impossible to miss. The banner stays on the
            // chat for as long as the connection is out, and its button retries
            // at once instead of waiting out the reconnect delay.
            if (!connected) {
                BridgeOfflineBanner(
                    message = connectionError,
                    refreshing = refreshing,
                    onRetry = vm::refreshChat,
                    modifier = Modifier
                        .padding(horizontal = 16.dp)
                        .padding(bottom = 8.dp),
                )
            }

            // Once every item is checked off the checklist disappears, the way
            // the Code tab's task list does; a new plan brings it back.
            plan?.takeIf { current ->
                current.items.isNotEmpty() && current.items.any { it.status != "completed" }
            }?.let { current ->
                PlanCard(
                    plan = current,
                    modifier = Modifier
                        .padding(horizontal = 16.dp)
                        .padding(bottom = 8.dp),
                )
            }

            Box(
                Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    if (timeline.isEmpty()) {
                        item {
                            when {
                                !connected -> Text(
                                    "No transcript to show while the bridge is offline. " +
                                        "It will load here as soon as your PC answers.",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = TextLo,
                                    textAlign = TextAlign.Center,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 60.dp),
                                )
                                !chatLoaded -> Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 60.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                ) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(20.dp),
                                        strokeWidth = 2.dp,
                                        color = Accent,
                                    )
                                    Spacer(Modifier.height(12.dp))
                                    Text(
                                        "Loading this chat…",
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = TextLo,
                                    )
                                }
                                else -> Text(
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
                    }
                    itemsIndexed(timeline, key = { _, row -> row.key }) { index, row ->
                        when (row) {
                            is TimelineRow.Message -> MessageRow(
                                row,
                                kind = session.kind,
                            )
                            is TimelineRow.Activity -> {
                                val liveRun = index == timeline.lastIndex && session.status == "busy"
                                // OpenCode draws every tool inline, in the order it
                                // ran and the way its desktop does: no "Used N tools"
                                // fold over the run. Claude keeps the Code tab's
                                // collapsible group.
                                if (session.kind == "opencode") {
                                    OpenCodeActivity(row.steps, onOpenSubagent)
                                } else {
                                    ActivityGroup(
                                        steps = row.steps,
                                        live = liveRun,
                                        expanded = openGroups[row.key] == true,
                                        onToggle = { openGroups[row.key] = openGroups[row.key] != true },
                                        onOpenSubagent = onOpenSubagent,
                                    )
                                }
                            }
                            // OpenCode draws a changed file as the desktop does —
                            // its path and +N/-N, diff behind a tap; Claude keeps
                            // the Code tab's folded card.
                            is TimelineRow.Edit -> EditCard(
                                row,
                                openCode = session.kind == "opencode",
                            )
                            is TimelineRow.Thought -> ThoughtRow(
                                row,
                                live = index == timeline.lastIndex && session.status == "busy",
                                openCode = session.kind == "opencode",
                            )
                            is TimelineRow.Image -> SessionImageCard(
                                row = row,
                                state = images[row.ref],
                                onLoad = { vm.loadImage(row.ref) },
                            )
                            is TimelineRow.Compact -> CompactDivider(row)
                            is TimelineRow.Question -> QuestionCard(
                                row = row,
                                live = index == timeline.lastIndex && session.status == "busy",
                                onAnswer = { label -> vm.send(label) },
                                onFormAnswer = { formId, values -> vm.answerForm(formId, values) },
                            )
                        }
                    }
                }

                // Following pauses when the reader scrolls up; this is the way
                // back. It disappears by itself once the tail is reached again.
                if (!follow && timeline.isNotEmpty()) {
                    Box(
                        Modifier
                            .align(Alignment.BottomCenter)
                            .padding(bottom = 10.dp)
                            .clip(RoundedCornerShape(50))
                            .background(InkElevated)
                            .border(1.dp, Line, RoundedCornerShape(50))
                            .clickable { follow = true }
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                    ) {
                        Text(
                            "↓ Latest",
                            style = MaterialTheme.typography.labelMedium,
                            color = TextHi,
                        )
                    }
                }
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
                    notice.text,
                    // A held or queued message is not a completed delivery;
                    // amber says so.
                    color = if (notice.held || notice.queued) Amber else Mint,
                    style = MaterialTheme.typography.labelSmall,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp),
                )
            }

            inbound?.takeIf { !it.autoDelivery }?.let { policy ->
                DeliveryBanner(policy = policy, onEnable = { confirmEnable = true })
            }

            if (session.kind == "codex" && queued.isNotEmpty()) {
                QueuedMessagesPanel(
                    items = queued,
                    busyId = queueBusyId,
                    onEdit = { item ->
                        editTarget = item
                        editText = item.text
                    },
                    onDelete = { item -> deleteTarget = item },
                    modifier = Modifier
                        .padding(horizontal = 14.dp)
                        .padding(bottom = 4.dp),
                )
            }

            Composer(
                input = input,
                onInput = { input = it },
                onSend = send,
                photo = photo,
                uploading = uploading,
                photoError = photoError,
                onPick = { pickPhoto.launch("image/*") },
                onDropPhoto = { photo = null },
            )
        }

        if (confirmEnable) {
            AlertDialog(
                onDismissRequest = { confirmEnable = false },
                title = { Text("Enable auto-delivery?") },
                text = {
                    Text(
                        "This writes crossSessionInbound: \"accept\" to " +
                            "~/.claude/settings.json on the computer running the bridge. " +
                            "Prompts sent from this app then go straight to the session " +
                            "instead of waiting in Claude Code's cross-session review. " +
                            "Remove that key from the file to undo it."
                    )
                },
                confirmButton = {
                    TextButton(
                        onClick = {
                            confirmEnable = false
                            vm.enableAutoDelivery()
                        }
                    ) { Text("Enable") }
                },
                dismissButton = {
                    TextButton(onClick = { confirmEnable = false }) { Text("Cancel") }
                },
                containerColor = InkElevated,
                titleContentColor = TextHi,
                textContentColor = TextLo,
            )
        }

        editTarget?.let { target ->
            AlertDialog(
                onDismissRequest = { editTarget = null },
                title = { Text("Edit queued message") },
                text = {
                    OutlinedTextField(
                        value = editText,
                        onValueChange = { editText = it },
                        placeholder = { Text("Message…") },
                        maxLines = 6,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 100.dp),
                    )
                },
                confirmButton = {
                    TextButton(
                        enabled = editText.isNotBlank() && queueBusyId == null,
                        onClick = {
                            val targetId = target.id
                            val updated = editText.trim()
                            editTarget = null
                            vm.editQueued(targetId, updated)
                        },
                    ) { Text("Save") }
                },
                dismissButton = {
                    TextButton(onClick = { editTarget = null }) { Text("Cancel") }
                },
                containerColor = InkElevated,
                titleContentColor = TextHi,
                textContentColor = TextLo,
            )
        }

        deleteTarget?.let { target ->
            AlertDialog(
                onDismissRequest = { deleteTarget = null },
                title = { Text("Delete queued message?") },
                text = {
                    Text(
                        target.text.trim().take(600),
                        color = TextLo,
                    )
                },
                confirmButton = {
                    TextButton(
                        enabled = queueBusyId == null,
                        onClick = {
                            val targetId = target.id
                            deleteTarget = null
                            vm.deleteQueued(targetId)
                        },
                    ) { Text("Delete", color = Rose) }
                },
                dismissButton = {
                    TextButton(onClick = { deleteTarget = null }) { Text("Cancel") }
                },
                containerColor = InkElevated,
                titleContentColor = TextHi,
                textContentColor = TextLo,
            )
        }
    }
}

/**
 * Shown whenever the session will not take a bridge message directly. Claude
 * Code's cross-session gate parks it behind a review card the Desktop Code tab
 * may never show, so a prompt would silently go nowhere; this says so before
 * the user types, and offers the official opt-in when the gate is the user's
 * own default rather than a managed or repository policy.
 */
@Composable
private fun DeliveryBanner(policy: InboundPolicy, onEnable: () -> Unit) {
    val canEnable =
        (policy.source == null || policy.source == "user") && policy.value != "refuse"
    val explanation = when (policy.reason) {
        "managed-setting" ->
            "A managed policy on the computer holds cross-session messages; the app cannot change it."
        "repo-setting" ->
            "This project's .claude settings hold cross-session messages; the app cannot change that."
        "explicit-refuse" ->
            "This session refuses cross-session messages (crossSessionInbound: refuse)."
        "invalid-setting" ->
            "The crossSessionInbound setting has an invalid value, so messages are held."
        else ->
            "Claude Code is holding messages sent from this app for cross-session review."
    }
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .background(Amber.copy(alpha = 0.10f), RoundedCornerShape(12.dp))
            .border(1.dp, Amber.copy(alpha = 0.35f), RoundedCornerShape(12.dp))
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Delivery held",
                style = MaterialTheme.typography.labelMedium,
                color = Amber,
            )
            Spacer(Modifier.weight(1f))
            if (canEnable) {
                Box(
                    Modifier
                        .clip(RoundedCornerShape(9.dp))
                        .background(Brush.linearGradient(listOf(Accent, Violet)))
                        .clickable(onClick = onEnable)
                        .padding(horizontal = 12.dp, vertical = 7.dp),
                ) {
                    Text(
                        "Enable auto-delivery",
                        style = MaterialTheme.typography.labelMedium,
                        color = Ink,
                    )
                }
            }
        }
        Text(
            explanation,
            style = MaterialTheme.typography.labelSmall,
            color = TextLo,
        )
    }
}

/**
 * The Code tab's compaction marker: a quiet divider reading "Conversation
 * compacted" with the token counts before and after, or an amber "Compacting
 * conversation…" while the summary is still being written.
 */
@Composable
private fun CompactDivider(row: TimelineRow.Compact) {
    val compacting = row.info?.compacting == true
    val detail = row.info?.let { info ->
        val pre = info.preTokens?.let { compactTokens(it) }
        val post = info.postTokens?.let { compactTokens(it) }
        when {
            pre != null && post != null -> "$pre → $post tokens"
            pre != null -> "$pre tokens"
            else -> null
        }
    }
    Row(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .weight(1f)
                .height(1.dp)
                .background(Line)
        )
        Column(
            Modifier.padding(horizontal = 10.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                if (compacting) "Compacting conversation…" else "Conversation compacted",
                style = MaterialTheme.typography.labelSmall,
                color = if (compacting) Amber else TextLo,
            )
            detail?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                    color = TextLo.copy(alpha = 0.55f),
                )
            }
        }
        Box(
            Modifier
                .weight(1f)
                .height(1.dp)
                .background(Line)
        )
    }
}

@Composable
private fun ChatTopBar(
    session: Session,
    connected: Boolean,
    refreshing: Boolean,
    stopping: Boolean,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onStop: () -> Unit,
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
            val compacting = session.compacting
            Text(
                when {
                    !connected -> "bridge offline"
                    compacting -> "compacting…"
                    busy -> "working…"
                    else -> "idle"
                },
                style = MaterialTheme.typography.labelMedium,
                color = when {
                    !connected -> Rose
                    compacting || busy -> Amber
                    else -> Mint
                },
            )
        }
        if (connected && session.status == "busy") {
            Box(
                Modifier
                    .padding(end = 4.dp)
                    .clip(RoundedCornerShape(50))
                    .background(Rose.copy(alpha = 0.14f))
                    .clickable(enabled = !stopping, onClick = onStop)
                    .padding(horizontal = 14.dp, vertical = 7.dp),
                contentAlignment = Alignment.Center,
            ) {
                if (stopping) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 2.dp,
                        color = Rose,
                    )
                } else {
                    Text(
                        "Stop",
                        style = MaterialTheme.typography.labelMedium,
                        color = Rose,
                    )
                }
            }
        }
        IconButton(onClick = onRefresh, enabled = !refreshing) {
            if (refreshing) {
                CircularProgressIndicator(
                    modifier = Modifier.size(18.dp),
                    strokeWidth = 2.dp,
                    color = Accent,
                )
            } else {
                Icon(
                    Icons.Filled.Refresh,
                    contentDescription = "Refresh chat",
                    tint = if (connected) TextLo else Amber,
                )
            }
        }
    }
}

/**
 * The chat's own "bridge is down" card: the session status line alone is easy
 * to miss, and an empty chat must not look like an empty session.
 */
@Composable
private fun BridgeOfflineBanner(
    message: String?,
    refreshing: Boolean,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val rejected = message?.contains("rejected", ignoreCase = true) == true
    val color = if (rejected) Rose else Amber
    Row(
        modifier
            .fillMaxWidth()
            .background(color.copy(alpha = 0.10f), RoundedCornerShape(14.dp))
            .border(1.dp, color.copy(alpha = 0.35f), RoundedCornerShape(14.dp))
            .padding(start = 14.dp, top = 10.dp, bottom = 10.dp, end = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .size(8.dp)
                .background(color, CircleShape)
        )
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text(
                if (rejected) "Bridge rejected the token" else "Bridge is offline",
                style = MaterialTheme.typography.titleSmall,
                color = color,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                message
                    ?: "Your PC isn't answering. Reconnecting on its own — " +
                        "refresh to try right now.",
                style = MaterialTheme.typography.bodySmall,
                color = TextLo,
            )
        }
        TextButton(onClick = onRetry, enabled = !refreshing) {
            Text(if (refreshing) "Trying…" else "Refresh", color = color)
        }
    }
}

/* ---------------------------------------------------------------------------
 * The Code tab's task list: one live checklist, fed by the engine's
 * update_plan calls and cached by the bridge. Completed items get a check,
 * the running item a spinner, the rest an empty circle.
 * ------------------------------------------------------------------------- */

@Composable
private fun PlanCard(plan: Plan, modifier: Modifier = Modifier) {
    var expanded by rememberSaveable { mutableStateOf(true) }
    val done = plan.items.count { it.status == "completed" }
    val active = plan.items.any { it.status == "in_progress" }

    Column(
        modifier
            .fillMaxWidth()
            .background(InkSurface, RoundedCornerShape(14.dp))
            .border(1.dp, Line, RoundedCornerShape(14.dp))
            .animateContentSize()
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .clickable { expanded = !expanded }
                .padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "Task list",
                style = MaterialTheme.typography.labelMedium,
                color = if (active) Amber else TextLo,
            )
            Spacer(Modifier.weight(1f))
            Text(
                "$done/${plan.items.size}",
                style = MaterialTheme.typography.labelSmall,
                color = TextLo,
            )
            Spacer(Modifier.width(6.dp))
            Icon(
                if (expanded) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                contentDescription = if (expanded) "Collapse" else "Expand",
                tint = TextLo,
                modifier = Modifier.size(17.dp),
            )
        }
        AnimatedVisibility(expanded) {
            Column(
                Modifier.padding(start = 12.dp, end = 12.dp, bottom = 11.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                plan.items.forEach { PlanItemRow(it) }
            }
        }
    }
}

@Composable
private fun PlanItemRow(item: PlanItem) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
        Box(
            Modifier
                .padding(top = 2.dp)
                .size(16.dp),
            contentAlignment = Alignment.Center,
        ) {
            when (item.status) {
                "completed" -> Box(
                    Modifier
                        .size(15.dp)
                        .background(Mint, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Filled.Done,
                        contentDescription = "Done",
                        tint = Ink,
                        modifier = Modifier.size(11.dp),
                    )
                }
                // Static, never a spinning ring: a step can stay in progress
                // for minutes, and a looping indicator kept the list redrawing
                // the whole time it was on screen.
                "in_progress" -> Box(
                    Modifier
                        .size(13.dp)
                        .background(Amber, CircleShape)
                )
                else -> Box(
                    Modifier
                        .size(13.dp)
                        .border(1.4.dp, Line, CircleShape)
                )
            }
        }
        Spacer(Modifier.width(9.dp))
        Text(
            item.content,
            style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp, lineHeight = 18.sp),
            color = when (item.status) {
                "completed" -> TextLo.copy(alpha = 0.7f)
                "in_progress" -> TextHi
                else -> TextLo
            },
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/* ---------------------------------------------------------------------------
 * Questions, the way the Code tab draws them: the question and its options,
 * with the answer once there is one. A turn-wrap-up question keeps tappable
 * buttons; answering sends the label to the session, exactly like typing it.
 * ------------------------------------------------------------------------- */

@Composable
private fun QuestionCard(
    row: TimelineRow.Question,
    live: Boolean,
    onAnswer: (String) -> Unit,
    onFormAnswer: (String, Map<String, Any>) -> Unit,
) {
    val formId = row.ask?.formId
    if (formId != null) {
        OpenQuestionCard(row = row, formId = formId, onAnswer = onFormAnswer)
        return
    }
    var sent by remember(row.id) { mutableStateOf(false) }
    // Not every question comes with buttons or options: the model may simply ask
    // in prose ("which do you prefer?"). Every unanswered card carries its own
    // reply box, so the answer does not depend on the card's shape.
    var reply by rememberSaveable(row.key) { mutableStateOf("") }
    val answered = row.answer != null || row.ask?.questions?.all { it.answer != null } == true
    val unanswered = !answered && !sent
    Column(
        Modifier
            .fillMaxWidth()
            .background(InkSurface, RoundedCornerShape(14.dp))
            .border(1.dp, Accent.copy(alpha = 0.30f), RoundedCornerShape(14.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (live && !answered && row.turn != null) "Waiting for you" else "Question",
                style = MaterialTheme.typography.labelMedium,
                color = Accent,
            )
            Spacer(Modifier.weight(1f))
            row.ts?.let {
                Text(
                    formatTime(it),
                    style = MaterialTheme.typography.labelSmall,
                    color = TextLo.copy(alpha = 0.55f),
                )
            }
        }

        row.ask?.questions?.forEach { q ->
            AskQuestionBody(
                q = q,
                answer = q.answer ?: row.answer,
                enabled = q.answer == null && row.answer == null && !sent,
                onAnswer = { value ->
                    sent = true
                    onAnswer(value)
                },
            )
        }

        row.turn?.let { turn ->
            Text(
                turn.ask,
                style = MaterialTheme.typography.bodyMedium.copy(textDirection = TextDirection.Content),
                color = TextHi,
            )
            if (turn.actions.isNotEmpty()) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    turn.actions.forEachIndexed { index, action ->
                        val primary = index == 0 && !sent
                        Box(
                            Modifier
                                .clip(RoundedCornerShape(10.dp))
                                .background(
                                    if (primary) {
                                        Brush.linearGradient(listOf(Accent, Violet))
                                    } else {
                                        Brush.linearGradient(listOf(Line, Line))
                                    }
                                )
                                .clickable(enabled = !sent) {
                                    sent = true
                                    onAnswer(action.label)
                                }
                                .padding(horizontal = 14.dp, vertical = 9.dp),
                        ) {
                            Text(
                                action.label,
                                style = MaterialTheme.typography.labelMedium,
                                color = if (primary) Ink else TextHi,
                            )
                        }
                    }
                }
            }
        }

        if (unanswered) {
            val submit = {
                val text = reply.trim()
                if (text.isNotEmpty()) {
                    sent = true
                    reply = ""
                    onAnswer(text)
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = reply,
                    onValueChange = { reply = it },
                    placeholder = {
                        Text(
                            "Type an answer…",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextLo.copy(alpha = 0.6f),
                        )
                    },
                    singleLine = true,
                    textStyle = MaterialTheme.typography.bodySmall.copy(
                        color = TextHi,
                        textDirection = TextDirection.Content,
                    ),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { submit() }),
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                IconButton(
                    onClick = submit,
                    enabled = reply.isNotBlank(),
                ) {
                    Icon(
                        Icons.AutoMirrored.Filled.Send,
                        contentDescription = "Send answer",
                        tint = if (reply.isNotBlank()) Accent else TextLo.copy(alpha = 0.4f),
                    )
                }
            }
        }

        if (sent) {
            Text(
                "Sent to the session",
                style = MaterialTheme.typography.labelSmall,
                color = Mint,
            )
        }
    }
}

@Composable
private fun OpenQuestionCard(
    row: TimelineRow.Question,
    formId: String,
    onAnswer: (String, Map<String, Any>) -> Unit,
) {
    val questions = row.ask?.questions.orEmpty()
    var sent by remember(formId) { mutableStateOf(false) }
    // OpenCode answers a whole form at once, keyed by the field id (q0, q1…).
    // Keep picks and free text separate until the one submit.
    val answers = remember(formId) { mutableStateMapOf<String, Any>() }
    val typed = remember(formId) { mutableStateMapOf<String, String>() }
    fun keyOf(q: AskQuestion, index: Int) = q.key ?: "q$index"
    fun pickedOf(key: String): List<String> =
        (answers[key] as? List<*>)?.mapNotNull { it as? String }.orEmpty()
    fun hasAnswer(q: AskQuestion, key: String): Boolean {
        if (q.multiSelect) return pickedOf(key).isNotEmpty() || !typed[key].isNullOrBlank()
        val text = typed[key]?.trim().orEmpty()
        return text.isNotBlank() || !(answers[key] as? String).isNullOrBlank()
    }
    fun scalar(q: AskQuestion, raw: String): Any = when (q.kind) {
        "number" -> raw.toDoubleOrNull() ?: raw
        "integer" -> raw.toLongOrNull() ?: raw
        "boolean" -> raw.equals("true", true) || raw.equals("yes", true)
        else -> raw
    }
    val complete = questions.withIndex().all { (index, q) ->
        !q.required || hasAnswer(q, keyOf(q, index))
    }
    val submit = {
        val payload = mutableMapOf<String, Any>()
        var valid = true
        questions.forEachIndexed { index, q ->
            val key = keyOf(q, index)
            if (q.multiSelect) {
                val picked = pickedOf(key).toMutableList()
                val free = typed[key]?.trim().orEmpty()
                if (free.isNotEmpty()) picked.add(free)
                if (picked.isNotEmpty()) payload[key] = picked
                else if (q.required) valid = false
            } else {
                val free = typed[key]?.trim().orEmpty()
                val raw = free.ifBlank { answers[key] as? String ?: "" }
                if (raw.isBlank()) {
                    if (q.required) valid = false
                } else {
                    payload[key] = scalar(q, raw)
                }
            }
        }
        if (valid) {
            sent = true
            onAnswer(formId, payload)
        }
    }
    Column(
        Modifier
            .fillMaxWidth()
            .background(InkSurface, RoundedCornerShape(14.dp))
            .border(1.dp, Accent.copy(alpha = 0.30f), RoundedCornerShape(14.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Question", style = MaterialTheme.typography.labelMedium, color = Accent)
            Spacer(Modifier.weight(1f))
            row.ts?.let {
                Text(
                    formatTime(it),
                    style = MaterialTheme.typography.labelSmall,
                    color = TextLo.copy(alpha = 0.55f),
                )
            }
        }

        questions.forEachIndexed { index, q ->
            val key = keyOf(q, index)
            q.header?.let {
                Text(
                    it.uppercase(),
                    style = MaterialTheme.typography.labelSmall,
                    color = Accent,
                    modifier = Modifier
                        .background(Accent.copy(alpha = 0.12f), RoundedCornerShape(5.dp))
                        .padding(horizontal = 7.dp, vertical = 3.dp),
                )
            }
            Text(
                q.question,
                style = MaterialTheme.typography.bodyMedium.copy(textDirection = TextDirection.Content),
                color = TextHi,
            )
            q.options.forEach { option ->
                val selected = if (q.multiSelect) {
                    pickedOf(key).contains(option.value)
                } else {
                    (answers[key] as? String) == option.value
                }
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(9.dp))
                        .clickable(enabled = !sent) {
                            if (q.multiSelect) {
                                val picked = pickedOf(key).toMutableList()
                                if (option.value in picked) picked.remove(option.value)
                                else picked.add(option.value)
                                answers[key] = picked
                                typed.remove(key)
                            } else {
                                answers[key] = option.value
                                typed.remove(key)
                            }
                        }
                        .padding(horizontal = 3.dp, vertical = 3.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Box(
                        Modifier
                            .padding(top = 2.dp)
                            .size(15.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (selected) {
                            Box(
                                Modifier
                                    .size(15.dp)
                                    .background(Accent, CircleShape),
                                contentAlignment = Alignment.Center,
                            ) {
                                Box(Modifier.size(6.dp).background(Ink, CircleShape))
                            }
                        } else {
                            Box(Modifier.size(13.dp).border(1.3.dp, Line, CircleShape))
                        }
                    }
                    Spacer(Modifier.width(9.dp))
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            option.label,
                            style = MaterialTheme.typography.bodyMedium.copy(
                                fontSize = 13.sp,
                                lineHeight = 18.sp,
                                textDirection = TextDirection.Content,
                            ),
                            color = if (selected) TextHi else TextLo,
                        )
                        option.description?.let {
                            Text(
                                it,
                                style = MaterialTheme.typography.labelSmall.copy(
                                    textDirection = TextDirection.Content,
                                ),
                                color = TextLo.copy(alpha = 0.7f),
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
            if (q.custom && !sent) {
                OutlinedTextField(
                    value = typed[key].orEmpty(),
                    onValueChange = { value ->
                        typed[key] = value
                        if (!q.multiSelect) {
                            if (value.isBlank()) answers.remove(key) else answers[key] = value
                        }
                    },
                    placeholder = {
                        Text(
                            "Type an answer…",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextLo.copy(alpha = 0.6f),
                        )
                    },
                    singleLine = true,
                    textStyle = MaterialTheme.typography.bodySmall.copy(
                        color = TextHi,
                        textDirection = TextDirection.Content,
                    ),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        if (!sent) {
            Box(
                Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .background(
                        if (complete) Brush.linearGradient(listOf(Accent, Violet))
                        else Brush.linearGradient(listOf(Line, Line))
                    )
                    .clickable(enabled = complete) { submit() }
                    .padding(horizontal = 14.dp, vertical = 8.dp),
            ) {
                Text(
                    "Send answer",
                    style = MaterialTheme.typography.labelMedium,
                    color = if (complete) Ink else TextLo,
                )
            }
        } else {
            Text("Sent to the session", style = MaterialTheme.typography.labelSmall, color = Mint)
        }
    }
}

@Composable
private fun AskQuestionBody(
    q: AskQuestion,
    answer: String?,
    enabled: Boolean,
    onAnswer: (String) -> Unit,
) {
    val values = remember(answer) { answerPairs(answer) }
    // A multi-choice question collects taps first and sends one answer line;
    // a single-choice one answers the moment an option is tapped.
    var picked by remember(q.question) { mutableStateOf(setOf<String>()) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        q.header?.let {
            Text(
                it.uppercase(),
                style = MaterialTheme.typography.labelSmall,
                color = Accent,
                modifier = Modifier
                    .background(Accent.copy(alpha = 0.12f), RoundedCornerShape(5.dp))
                    .padding(horizontal = 7.dp, vertical = 3.dp),
            )
        }
        Text(
            q.question,
            style = MaterialTheme.typography.bodyMedium.copy(textDirection = TextDirection.Content),
            color = TextHi,
        )
        q.options.forEach { option ->
            val selected = values.any { it == option.label } || option.label in picked
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .clickable(enabled = enabled) {
                        if (q.multiSelect) {
                            picked = if (option.label in picked) {
                                picked - option.label
                            } else {
                                picked + option.label
                            }
                        } else {
                            onAnswer(option.label)
                        }
                    }
                    .padding(horizontal = 3.dp, vertical = 3.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Box(
                    Modifier
                        .padding(top = 2.dp)
                        .size(15.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    if (selected) {
                        Box(
                            Modifier
                                .size(15.dp)
                                .background(Accent, CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(
                                Modifier
                                    .size(6.dp)
                                    .background(Ink, CircleShape)
                            )
                        }
                    } else {
                        Box(
                            Modifier
                                .size(13.dp)
                                .border(1.3.dp, Line, CircleShape)
                        )
                    }
                }
                Spacer(Modifier.width(9.dp))
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        option.label,
                        style = MaterialTheme.typography.bodyMedium.copy(
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                            textDirection = TextDirection.Content,
                        ),
                        color = if (selected) TextHi else TextLo,
                    )
                    option.description?.let {
                        Text(
                            it,
                            style = MaterialTheme.typography.labelSmall.copy(
                                textDirection = TextDirection.Content,
                            ),
                            color = TextLo.copy(alpha = 0.7f),
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
        if (q.multiSelect && picked.isNotEmpty() && answer == null) {
            Box(
                Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .background(Brush.linearGradient(listOf(Accent, Violet)))
                    .clickable(enabled = enabled) { onAnswer(picked.joinToString(", ")) }
                    .padding(horizontal = 14.dp, vertical = 8.dp),
            ) {
                Text(
                    "Send answer",
                    style = MaterialTheme.typography.labelMedium,
                    color = Ink,
                )
            }
        } else if (answer == null && enabled && q.options.isNotEmpty()) {
            Text(
                if (q.multiSelect) "Pick one or more, then send" else "Tap an option to answer",
                style = MaterialTheme.typography.labelSmall,
                color = TextLo.copy(alpha = 0.6f),
            )
        }
        answerDisplay(answer, values)?.let { shown ->
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                Text(
                    "Answer",
                    style = MaterialTheme.typography.labelSmall,
                    color = Mint,
                    modifier = Modifier
                        .background(Mint.copy(alpha = 0.12f), RoundedCornerShape(5.dp))
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    shown,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontSize = 13.sp,
                        lineHeight = 18.sp,
                        textDirection = TextDirection.Content,
                    ),
                    color = TextHi,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

/** The tool result of an answered question reads: The user answered: "Q"="A". */
private fun answerPairs(answer: String?): List<String> {
    if (answer == null) return emptyList()
    return Regex("\"([^\"]+)\"=\"([^\"]*)\"")
        .findAll(answer)
        .map { it.groupValues[2].trim() }
        .filter { it.isNotBlank() }
        .toList()
}

private fun answerDisplay(answer: String?, values: List<String>): String? {
    if (answer.isNullOrBlank()) return null
    if (values.isNotEmpty()) return values.joinToString(" · ")
    val trimmed = answer.trim()
    return trimmed.take(400)
}

/* ---------------------------------------------------------------------------
 * Tool activity, grouped the way the Code tab groups it: one collapsible row
 * ("Editing remote-access.md · 50m 13s") over a run of tool calls and results.
 * Each step inside the group opens in turn, so a long run stays one quiet
 * block that can still be read down to the tool and its output.
 * ------------------------------------------------------------------------- */

private sealed interface TimelineRow {
    val key: String

    data class Message(
        override val key: String,
        val role: String,
        val isMeta: Boolean,
        val ts: String?,
        val text: String,
    ) : TimelineRow

    data class Activity(override val key: String, val steps: List<Step>) : TimelineRow

    /** "Edited README.md +11 -4", drawn inline like the Code tab, not folded. */
    data class Edit(override val key: String, val diff: EditDiff, val ts: String?) : TimelineRow

    /** OpenCode's "Thought 13s" line, expandable to the reasoning itself. */
    data class Thought(
        override val key: String,
        val text: String,
        val ms: Long?,
        val ts: String?,
    ) : TimelineRow

    /** A picture a tool returned or a prompt attached; it loads when tapped. */
    data class Image(
        override val key: String,
        val ref: String,
        val mime: String?,
        val ts: String?,
    ) : TimelineRow

    /** The "Conversation compacted" divider the Code tab draws after a compaction. */
    data class Compact(
        override val key: String,
        val info: CompactInfo?,
        val ts: String?,
    ) : TimelineRow

    data class Question(
        override val key: String,
        val id: String?,
        val ask: Ask?,
        val turn: Turn?,
        val answer: String?,
        val ts: String?,
    ) : TimelineRow
}

private data class Step(
    val id: String?,
    val name: String?,
    val summary: String,
    val desc: String?,
    val result: String?,
    val ts: String?,
    // A failed call, so its row reads red and a group can count it.
    val error: Boolean = false,
    // The child session a subagent/task call runs in, when the tool reported
    // one; the row opens that chat over the parent.
    val subagentId: String? = null,
)

private fun buildTimeline(entries: List<TranscriptEntry>): List<TimelineRow> {
    val rows = mutableListOf<TimelineRow>()
    var steps = mutableListOf<Step>()
    val planIds = HashSet<String>()
    val editIds = HashSet<String>()
    val questionAt = HashMap<String, Int>()
    // A transcript can repeat a tool id (retries, compaction); keys must still
    // be unique or the lazy list refuses to lay out.
    val usedKeys = HashSet<String>()
    fun freshKey(base: String): String {
        var key = base
        var n = 2
        while (!usedKeys.add(key)) {
            key = "$base#$n"
            n++
        }
        return key
    }

    fun flush() {
        if (steps.isNotEmpty()) {
            // Key on the oldest step. The live group grows at its end as tool
            // calls arrive, and keys it by the newest step would give it a new
            // identity on every call — resetting the row's expanded state and
            // closing a group the reader had opened. Prepending history can
            // still merge an older trailing run into a group's front; that
            // group is at the top of the newest page and normally collapsed.
            val first = steps.first()
            rows.add(
                TimelineRow.Activity(
                    freshKey(first.id ?: "act-${rows.size}"),
                    steps.toList(),
                )
            )
            steps = mutableListOf()
        }
    }

    for (entry in entries) {
        val base = entry.uuid.ifBlank { entry.ts ?: "entry" }
        entry.blocks.forEachIndexed { bi, block ->
            when (block.type) {
                "compact" -> {
                    flush()
                    rows.add(
                        TimelineRow.Compact(
                            key = freshKey("$base:compact"),
                            info = block.compact,
                            ts = entry.ts,
                        )
                    )
                }
                "text" -> if (block.text.isNotBlank()) {
                    flush()
                    rows.add(
                        TimelineRow.Message(
                            key = freshKey("$base:t$bi"),
                            role = entry.role,
                            isMeta = entry.isMeta,
                            ts = entry.ts,
                            text = block.text,
                        )
                    )
                }
                "thinking" -> {
                    flush()
                    rows.add(
                        TimelineRow.Thought(
                            key = freshKey("$base:th$bi"),
                            text = block.text,
                            ms = block.ms,
                            ts = entry.ts,
                        )
                    )
                }
                "image" -> {
                    val ref = block.ref
                    if (ref != null) {
                        // The picture is a row of its own, between tool runs:
                        // close the run so it is not swallowed by the group.
                        flush()
                        rows.add(
                            TimelineRow.Image(
                                key = freshKey("$base:i$bi"),
                                ref = ref,
                                mime = block.mime,
                                ts = entry.ts,
                            )
                        )
                    } else if (block.text.isNotBlank()) {
                        flush()
                        rows.add(
                            TimelineRow.Message(
                                key = freshKey("$base:t$bi"),
                                role = entry.role,
                                isMeta = entry.isMeta,
                                ts = entry.ts,
                                text = block.text,
                            )
                        )
                    }
                }
                "tool_use" -> {
                    when {
                        block.plan != null -> block.id?.let { planIds.add(it) }
                        block.edit != null -> {
                            // Edits are the interesting part of a run: show them
                            // inline with their diff instead of a tool one-liner.
                            flush()
                            block.id?.let { editIds.add(it) }
                            rows.add(
                                TimelineRow.Edit(
                                    freshKey(block.id ?: "$base:e$bi"),
                                    block.edit,
                                    entry.ts,
                                )
                            )
                        }
                        block.ask != null || block.turn != null -> {
                            flush()
                            block.id?.let { questionAt[it] = rows.size }
                            rows.add(
                                TimelineRow.Question(
                                    key = freshKey(block.id ?: "$base:q$bi"),
                                    id = block.id,
                                    ask = block.ask,
                                    turn = block.turn,
                                    answer = null,
                                    ts = entry.ts,
                                )
                            )
                        }
                        else -> steps.add(
                            Step(
                                block.id,
                                block.name,
                                block.text,
                                block.desc,
                                null,
                                entry.ts,
                                subagentId = block.subagentId,
                            )
                        )
                    }
                }
                "tool_result" -> {
                    val at = block.id?.let { questionAt[it] }
                    val question = at?.let { rows.getOrNull(it) as? TimelineRow.Question }
                    if (block.error && at != null && block.id != null) {
                        // A refused wrap-up (or a failed ask) never asked
                        // anything, so the error text is not its answer: drop
                        // the card instead of leaving a question the user
                        // cannot sensibly answer.
                        rows.removeAt(at)
                        questionAt.remove(block.id)
                        for (key in questionAt.keys.toList()) {
                            val pos = questionAt[key] ?: continue
                            if (pos > at) questionAt[key] = pos - 1
                        }
                    } else if (question != null && at != null) {
                        rows[at] = question.copy(answer = block.text)
                    } else if (block.id != null && (block.id in planIds || block.id in editIds)) {
                        // Plan and edit results are noise: the call itself is
                        // what the card shows.
                    } else {
                        val index =
                            if (block.id == null) -1 else steps.indexOfLast { it.id == block.id }
                        if (index >= 0) {
                            steps[index] = steps[index].copy(result = block.text, error = block.error)
                        } else {
                            steps.add(Step(block.id, null, "", null, block.text, entry.ts, block.error))
                        }
                    }
                }
            }
        }
    }
    flush()
    return rows
}

@Composable
private fun ActivityGroup(
    steps: List<Step>,
    live: Boolean,
    expanded: Boolean,
    onToggle: () -> Unit,
    onOpenSubagent: (String) -> Unit = {},
) {
    val latest = steps.lastOrNull { !it.name.isNullOrBlank() }
    val failed = steps.count { it.error }
    // The Code tab's spoken label for the run. OpenCode sessions never reach
    // this group: they draw every tool inline below.
    val header = actionLabel(latest, live)
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    val lifecycleOwner = LocalLifecycleOwner.current
    // The run's elapsed time, refreshed five times rarer than once a second.
    // Every refresh recomposes this header and draws a frame; a one-second
    // tick was sixty of them a minute on a screen that was otherwise still.
    // The timer follows the screen: once the app is backgrounded it stops
    // waking the CPU until the reader comes back.
    LaunchedEffect(live, lifecycleOwner) {
        if (!live) return@LaunchedEffect
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                now = System.currentTimeMillis()
                delay(5_000)
            }
        }
    }
    val duration = durationText(
        start = steps.firstOrNull()?.ts,
        end = steps.lastOrNull()?.ts,
        live = live,
        now = now,
    )

    Column(
        Modifier
            .fillMaxWidth()
            .background(InkSurface, RoundedCornerShape(12.dp))
            .border(1.dp, Line, RoundedCornerShape(12.dp))
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .clickable(onClick = onToggle)
                .padding(horizontal = 11.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                actionIcon(latest?.name),
                contentDescription = null,
                tint = Amber,
                modifier = Modifier.size(15.dp),
            )
            Spacer(Modifier.width(8.dp))
            Text(
                header,
                style = MaterialTheme.typography.labelMedium,
                color = if (failed > 0) Rose else TextHi,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (duration != null) {
                Spacer(Modifier.width(8.dp))
                Text(
                    duration,
                    style = MaterialTheme.typography.labelSmall,
                    color = TextLo,
                )
            }
            Spacer(Modifier.width(4.dp))
            Icon(
                if (expanded) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                contentDescription = if (expanded) "Collapse" else "Expand",
                tint = TextLo,
                modifier = Modifier.size(16.dp),
            )
        }
        AnimatedVisibility(expanded) {
            Column(
                Modifier.padding(start = 11.dp, end = 11.dp, bottom = 9.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                steps.forEachIndexed { index, step ->
                    StepRow(
                        step,
                        live = live && index == steps.lastIndex,
                        onOpen = step.subagentId?.let { id -> { onOpenSubagent(id) } },
                    )
                }
            }
        }
    }
}

/**
 * An OpenCode run, drawn the way OpenCode's desktop transcript draws it:
 * quiet grey labels — "Read 1 file", "Shell", "Script" — a command in a
 * rounded monospace box under its Shell row, and everything else folded
 * behind a tap. No glyphs and no "Used N tools" fold: the rows are the tools
 * the model's script called, in the order it called them.
 */
@Composable
private fun OpenCodeActivity(steps: List<Step>, onOpenSubagent: (String) -> Unit) {
    val rows = remember(steps) { openCodeRows(steps) }
    Column(
        Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        rows.forEach { row -> OpenCodeRow(row, onOpenSubagent) }
    }
}

/** One row of an OpenCode run, after the same flattening the desktop does. */
private sealed interface OpenCodeRunRow {
    val key: String

    /** Consecutive reads, one quiet row: "Read 2 files". */
    data class Reads(
        override val key: String,
        val paths: List<String>,
        val error: Boolean,
    ) : OpenCodeRunRow

    /** A shell call inside the script: label "Shell", command behind it. */
    data class Shell(
        override val key: String,
        val command: String,
        val error: Boolean,
    ) : OpenCodeRunRow

    /** The script itself, when its calls are not listed: label "Script". */
    data class Script(
        override val key: String,
        val code: String,
        val output: String?,
        val error: Boolean,
    ) : OpenCodeRunRow

    /** Any other tool: "WebFetch", "Grep", "Subagent", … */
    data class Tool(override val key: String, val step: Step) : OpenCodeRunRow

    /** Output whose call was cut off by a transcript page. */
    data class Orphan(override val key: String, val step: Step) : OpenCodeRunRow
}

private fun openCodeRows(steps: List<Step>): List<OpenCodeRunRow> {
    val rows = mutableListOf<OpenCodeRunRow>()
    var reads = mutableListOf<Step>()
    fun flushReads() {
        if (reads.isEmpty()) return
        val first = reads.first()
        rows.add(
            OpenCodeRunRow.Reads(
                key = first.id ?: first.ts ?: "reads-${rows.size}",
                paths = reads.map { it.summary.trim() }.filter { it.isNotBlank() },
                error = reads.any { it.error },
            )
        )
        reads = mutableListOf()
    }
    for (step in steps) {
        val name = step.name?.lowercase().orEmpty()
        if (step.name.isNullOrBlank()) {
            flushReads()
            rows.add(OpenCodeRunRow.Orphan(step.id ?: step.ts ?: "out-${rows.size}", step))
            continue
        }
        if (name == "read" && !step.error) {
            reads.add(step)
            continue
        }
        flushReads()
        val key = step.id ?: step.ts ?: step.summary.take(60)
        when {
            name == "bash" || name == "shell" ->
                rows.add(OpenCodeRunRow.Shell(key, step.summary.trim(), step.error))
            name == "execute" -> rows.add(
                OpenCodeRunRow.Script(
                    key,
                    step.summary.trim(),
                    step.result?.takeIf { it.isNotBlank() },
                    step.error,
                )
            )
            else -> rows.add(OpenCodeRunRow.Tool(key, step))
        }
    }
    flushReads()
    return rows
}

@Composable
private fun OpenCodeRow(row: OpenCodeRunRow, onOpenSubagent: (String) -> Unit) {
    when (row) {
        is OpenCodeRunRow.Reads -> {
            val count = row.paths.size.coerceAtLeast(1)
            OpenCodeLabelRow(
                stateKey = row.key,
                label = "Read $count ${if (count == 1) "file" else "files"}",
                error = row.error,
                expandable = row.paths.isNotEmpty(),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    row.paths.forEach { path ->
                        Text(
                            path,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            lineHeight = 16.sp,
                            color = TextLo.copy(alpha = 0.8f),
                        )
                    }
                }
            }
        }
        is OpenCodeRunRow.Shell -> OpenCodeLabelRow(
            stateKey = row.key,
            label = "Shell",
            error = row.error,
            expandable = row.command.isNotBlank(),
            openByDefault = true,
        ) {
            OpenCodeMonoBox(row.command, error = row.error)
        }
        is OpenCodeRunRow.Script -> OpenCodeLabelRow(
            stateKey = row.key,
            label = "Script",
            error = row.error,
            expandable = row.code.isNotBlank() || row.output != null,
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (row.code.isNotBlank()) OpenCodeMonoBox(row.code, error = row.error)
                row.output?.let { out ->
                    var showAll by rememberSaveable(row.key + ":all") { mutableStateOf(false) }
                    val preview = remember(out) { collapseToolOutput(out, 16, 2_000) }
                    OpenCodeOutputBox(out, preview, showAll, row.error) { showAll = !showAll }
                }
            }
        }
        is OpenCodeRunRow.Tool -> {
            val step = row.step
            val result = step.result?.takeIf { it.isNotBlank() }
            val failed = step.error && result != null
            val subagent = step.subagentId?.takeIf { it.isNotBlank() }
            OpenCodeLabelRow(
                stateKey = row.key,
                label = openCodeRowTitle(step),
                detail = openCodeRowDetail(step),
                error = step.error,
                expandable = result != null,
                openByDefault = failed,
                onOpen = subagent?.let { id -> { onOpenSubagent(id) } },
            ) {
                if (failed) {
                    // A failed call keeps its error in view, without a second tap.
                    Text(
                        result.orEmpty(),
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        lineHeight = 16.sp,
                        color = Rose.copy(alpha = 0.92f),
                        maxLines = 8,
                        overflow = TextOverflow.Ellipsis,
                    )
                } else if (result != null) {
                    var showAll by rememberSaveable(row.key + ":all") { mutableStateOf(false) }
                    val preview = remember(result) { collapseToolOutput(result, 6, 600) }
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        openCodeInput(step).takeIf { it.isNotBlank() }?.let { input ->
                            Text(
                                input,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.sp,
                                lineHeight = 16.sp,
                                color = TextLo.copy(alpha = 0.75f),
                            )
                        }
                        OpenCodeOutputBox(result, preview, showAll, step.error) {
                            showAll = !showAll
                        }
                    }
                }
            }
        }
        is OpenCodeRunRow.Orphan -> OpenCodeOrphanOutput(row.step)
    }
}

/**
 * One quiet OpenCode row: a muted label, an optional one-line detail, and a
 * small chevron right after them when there is something behind a tap. The
 * body opens below at the same left edge — the desktop's spacing, no glyphs.
 */
@Composable
private fun OpenCodeLabelRow(
    stateKey: String,
    label: String,
    detail: String? = null,
    error: Boolean = false,
    expandable: Boolean = false,
    openByDefault: Boolean = false,
    // When set, the row is a link into another chat (a subagent) instead of
    // an expander; tapping it navigates.
    onOpen: (() -> Unit)? = null,
    body: @Composable () -> Unit,
) {
    var expanded by rememberSaveable(stateKey) { mutableStateOf(openByDefault) }
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .then(
                    when {
                        onOpen != null -> Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(onClick = onOpen)
                        expandable -> Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable { expanded = !expanded }
                        else -> Modifier
                    }
                )
                .padding(vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                label,
                style = MaterialTheme.typography.labelMedium,
                color = when {
                    error -> Rose
                    onOpen != null -> Accent
                    else -> TextLo
                },
            )
            if (!detail.isNullOrBlank()) {
                Spacer(Modifier.width(6.dp))
                Text(
                    detail,
                    style = MaterialTheme.typography.labelMedium,
                    color = if (error) Rose.copy(alpha = 0.85f) else TextLo.copy(alpha = 0.8f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
            }
            if (onOpen != null) {
                Spacer(Modifier.width(3.dp))
                Icon(
                    Icons.AutoMirrored.Filled.KeyboardArrowRight,
                    contentDescription = "Open subagent",
                    tint = Accent.copy(alpha = 0.8f),
                    modifier = Modifier.size(16.dp),
                )
            } else if (expandable) {
                Spacer(Modifier.width(3.dp))
                Icon(
                    if (expanded) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                    contentDescription = if (expanded) "Collapse" else "Expand",
                    tint = if (error) Rose.copy(alpha = 0.7f) else TextLo.copy(alpha = 0.55f),
                    modifier = Modifier.size(14.dp),
                )
            }
        }
        if (expandable && expanded) {
            Column(Modifier.padding(top = 7.dp)) { body() }
        }
    }
}

/** A command or script, in the desktop's rounded monospace box. */
@Composable
private fun OpenCodeMonoBox(text: String, error: Boolean = false) {
    Text(
        text,
        fontFamily = FontFamily.Monospace,
        fontSize = 12.sp,
        lineHeight = 18.sp,
        color = if (error) Rose.copy(alpha = 0.92f) else TextHi.copy(alpha = 0.92f),
        modifier = Modifier
            .fillMaxWidth()
            .background(Ink.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
            .border(
                1.dp,
                if (error) Rose.copy(alpha = 0.3f) else Line.copy(alpha = 0.8f),
                RoundedCornerShape(10.dp),
            )
            .padding(horizontal = 12.dp, vertical = 10.dp),
    )
}

@Composable
private fun OpenCodeOrphanOutput(step: Step) {
    val result = step.result?.takeIf { it.isNotBlank() } ?: return
    var showAll by rememberSaveable(step.id ?: step.ts ?: result) { mutableStateOf(false) }
    val preview = remember(result) { collapseToolOutput(result, 10, 1_200) }
    OpenCodeOutputBox(result, preview, showAll, step.error) { showAll = !showAll }
}

@Composable
private fun OpenCodeOutputBox(
    result: String,
    preview: ToolOutputPreview,
    showAll: Boolean,
    error: Boolean,
    onToggle: () -> Unit,
) {
    Column(Modifier.fillMaxWidth()) {
        Box(
            Modifier
                .fillMaxWidth()
                .background(
                    if (error) Rose.copy(alpha = 0.08f) else Ink.copy(alpha = 0.5f),
                    RoundedCornerShape(8.dp),
                )
                .border(
                    1.dp,
                    if (error) Rose.copy(alpha = 0.28f) else Line.copy(alpha = 0.55f),
                    RoundedCornerShape(8.dp),
                )
                .padding(horizontal = 10.dp, vertical = 8.dp),
        ) {
            Text(
                if (showAll) result else preview.text,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.sp,
                lineHeight = 16.sp,
                color = if (error) Rose.copy(alpha = 0.92f) else TextLo.copy(alpha = 0.85f),
            )
        }
        if (preview.overflow) {
            Text(
                if (showAll) "Show less" else "Show all ${preview.lines} lines",
                style = MaterialTheme.typography.labelSmall,
                color = if (error) Rose else Mint,
                modifier = Modifier
                    .padding(top = 3.dp)
                    .clip(RoundedCornerShape(5.dp))
                    .clickable(onClick = onToggle)
                    .padding(horizontal = 2.dp, vertical = 2.dp),
            )
        }
    }
}

private data class ToolOutputPreview(val text: String, val overflow: Boolean, val lines: Int)

/**
 * OpenCode's own rule for a long output: show the head, mark that something
 * was held back, and let the reader open the rest.
 */
private fun collapseToolOutput(output: String, maxLines: Int, maxChars: Int): ToolOutputPreview {
    val clean = output.trim('\n', '\r')
    val lines = clean.split('\n')
    val overflow = lines.size > maxLines || clean.length > maxChars
    if (!overflow) return ToolOutputPreview(clean, false, lines.size)
    var text = lines.take(maxLines).joinToString("\n")
    if (text.length > maxChars) text = text.take(maxChars)
    return ToolOutputPreview(text.trimEnd() + "\n…", true, lines.size)
}

/** The desktop's quiet label for a tool step: "Shell", "Script", "WebFetch". */
private fun openCodeRowTitle(step: Step): String {
    val name = step.name?.lowercase().orEmpty()
    return when (name) {
        "bash", "shell" -> "Shell"
        "execute" -> "Script"
        "read" -> "Read"
        "glob" -> "Glob"
        "grep" -> "Grep"
        "webfetch", "fetch" -> "WebFetch"
        "websearch" -> "Web Search"
        "subagent", "task" -> "Subagent"
        "skill" -> "Skill"
        "question" -> "Question"
        "todowrite", "todoread" -> "Todo"
        "list" -> "List"
        else -> openCodeToolTitle(step.name)
    }
}

/** The one-line muted detail after a row's label, e.g. `"foo" in src (3 matches)`. */
private fun openCodeRowDetail(step: Step): String? {
    val name = step.name?.lowercase().orEmpty()
    val summary = step.summary.trim()
    val params = openCodeParams(step)
    fun value(key: String): String? = paramValue(params, key)
    val detail = when (name) {
        "bash", "shell", "execute", "question", "todowrite", "todoread" -> null
        "read" -> summary.ifBlank { value("filePath") ?: value("path") ?: "" }
        "glob", "grep" -> buildString {
            val pattern = summary.ifBlank { value("pattern") ?: "" }
            if (pattern.isNotBlank()) append('"').append(pattern).append('"')
            value("path")?.let { append(" in ").append(it) }
            append(openCodeMatchCount(step))
        }
        "webfetch", "fetch" -> summary.ifBlank { value("url") ?: "" }
        "websearch" -> summary.ifBlank { value("query") ?: "" }
        "subagent", "task" -> summary
        "skill" -> summary.ifBlank { value("name") ?: value("id") ?: "" }
        "list" -> summary.ifBlank { value("path") ?: "" }
        else -> params.ifBlank { summary }
    }
    return detail?.trim()?.takeIf { it.isNotBlank() }
}

/** " (3 matches)" for a finished search, from the lines the tool returned. */
private fun openCodeMatchCount(step: Step): String {
    val result = step.result?.trim().orEmpty()
    if (result.isEmpty()) return ""
    Regex("^Found (\\d+) files?").find(result)?.let {
        val n = it.groupValues[1]
        return " ($n ${if (n == "1") "match" else "matches"})"
    }
    val lineRe = Regex("""^(.+?):\d+:""")
    val hits = result.lineSequence().count { lineRe.containsMatchIn(it) }
    if (hits > 0) return " ($hits ${if (hits == 1) "match" else "matches"})"
    // A glob's result is its file list, one path per line. Counting paths is
    // exact; a grep without "path:line:" lines gets no invented count.
    if (step.name.equals("glob", true)) {
        val files = result.lineSequence().count { it.isNotBlank() }
        if (files > 0) return " ($files ${if (files == 1) "match" else "matches"})"
    }
    return ""
}

private fun openCodeParams(step: Step): String {
    val desc = step.desc?.trim().orEmpty()
    val at = desc.indexOf('[')
    return if (at >= 0) desc.substring(at + 1).trimEnd(']').trim() else ""
}

private fun paramValue(params: String, key: String): String? =
    Regex("(?:^|,\\s*)" + Regex.escape(key) + "=([^,\\]]*)")
        .find(params)
        ?.groupValues
        ?.get(1)
        ?.trim()
        ?.takeIf { it.isNotEmpty() }

/** OpenCode's tool names, written the way its own transcript writes them. */
private fun openCodeToolTitle(name: String?): String {
    val raw = shortToolName(name ?: return "Tool")
    return when (val lower = raw.lowercase()) {
        "bash", "shell" -> "Bash"
        "multiedit" -> "Multi-edit"
        "webfetch", "fetch" -> "WebFetch"
        "websearch" -> "WebSearch"
        "todowrite", "todoread" -> "Todo"
        "subagent" -> "Subagent"
        else -> raw.split(' ').joinToString(" ") { word ->
            word.replaceFirstChar { it.uppercaseChar() }
        }
    }
}

/**
 * The params line under a generic tool: OpenCode writes the call's identifying
 * params as `[key=value, …]`; bash keeps its whole command from the row
 * summary so a 300-character command is not cut to the 110 of the params line.
 */
private fun openCodeInput(step: Step): String {
    val name = step.name?.lowercase().orEmpty()
    val summary = step.summary.trim()
    if (name == "bash" || name == "shell") return summary
    val desc = step.desc?.trim().orEmpty()
    val at = desc.indexOf('[')
    if (at >= 0) return desc.substring(at).trim()
    return summary
}

/**
 * The Code tab's file-edit card: "Edited README.md +11 -4", opening to the
 * hunk with removed lines red and added lines green. OpenCode sessions draw
 * it the desktop's way instead: a quiet row with the path, its +N/-N and a
 * chevron, the patch folding out into the same rounded box the commands use.
 * The bridge already trimmed the common head and tail, so this shows the
 * actual change.
 */
@Composable
private fun EditCard(row: TimelineRow.Edit, openByDefault: Boolean = false, openCode: Boolean = false) {
    var expanded by rememberSaveable(row.key) { mutableStateOf(openByDefault) }
    val diff = row.diff
    val shape = RoundedCornerShape(12.dp)

    Column(
        Modifier
            .fillMaxWidth()
            .then(
                if (openCode) {
                    Modifier
                } else {
                    Modifier
                        .background(InkSurface, shape)
                        .border(1.dp, Line, shape)
                        .animateContentSize()
                }
            ),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .clickable { expanded = !expanded }
                .padding(
                    horizontal = if (openCode) 0.dp else 11.dp,
                    vertical = if (openCode) 2.dp else 9.dp,
                ),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (!openCode) {
                Icon(
                    Icons.Filled.Edit,
                    contentDescription = null,
                    tint = Amber,
                    modifier = Modifier.size(15.dp),
                )
                Spacer(Modifier.width(8.dp))
            }
            Text(
                if (openCode) {
                    diff.path
                } else if (diff.created) {
                    "Created ${diff.file}"
                } else {
                    "Edited ${diff.file}"
                },
                style = MaterialTheme.typography.labelMedium,
                color = if (openCode) TextHi.copy(alpha = 0.9f) else TextHi,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (diff.added > 0) {
                Text(
                    "+${diff.added}",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (openCode) Mint.copy(alpha = 0.9f) else Mint,
                    fontFamily = FontFamily.Monospace,
                )
                Spacer(Modifier.width(6.dp))
            }
            if (diff.removed > 0) {
                Text(
                    "−${diff.removed}",
                    style = MaterialTheme.typography.labelSmall,
                    color = Rose,
                    fontFamily = FontFamily.Monospace,
                )
                Spacer(Modifier.width(4.dp))
            }
            Icon(
                when {
                    expanded -> Icons.Filled.KeyboardArrowDown
                    openCode -> Icons.AutoMirrored.Filled.KeyboardArrowRight
                    else -> Icons.Filled.KeyboardArrowDown
                },
                contentDescription = if (expanded) "Collapse" else "Expand",
                tint = if (openCode) TextLo.copy(alpha = 0.6f) else TextLo,
                modifier = Modifier.size(if (openCode) 15.dp else 16.dp),
            )
        }
        AnimatedVisibility(expanded) {
            val scroll = rememberScrollState()
            Column(
                if (openCode) {
                    Modifier
                        .fillMaxWidth()
                        .padding(top = 7.dp)
                        .background(Ink.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
                        .border(1.dp, Line.copy(alpha = 0.8f), RoundedCornerShape(10.dp))
                        .padding(horizontal = 8.dp, vertical = 8.dp)
                } else {
                    Modifier.padding(start = 8.dp, end = 8.dp, bottom = 8.dp)
                },
            ) {
                // One horizontal pan for the whole hunk, so a drag anywhere on
                // the diff reveals the rest of every long line.
                Column(
                    Modifier.horizontalScroll(scroll),
                    verticalArrangement = Arrangement.spacedBy(1.dp),
                ) {
                    diff.lines.forEach { line ->
                        val (background, color) = when (line.kind) {
                            "-" -> Rose.copy(alpha = 0.14f) to Rose
                            "+" -> Mint.copy(alpha = 0.13f) to Mint
                            else -> Color.Transparent to TextLo.copy(alpha = 0.75f)
                        }
                        Text(
                            (if (line.kind == " ") "  " else line.kind + " ") + line.text,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            lineHeight = 16.sp,
                            color = color,
                            maxLines = 1,
                            softWrap = false,
                            modifier = Modifier
                                .background(background, RoundedCornerShape(3.dp))
                                .padding(horizontal = 6.dp, vertical = 1.dp),
                        )
                    }
                }
                if (diff.truncated) {
                    Text(
                        "… diff shortened",
                        style = MaterialTheme.typography.labelSmall,
                        color = TextLo.copy(alpha = 0.6f),
                        modifier = Modifier.padding(start = 6.dp, top = 3.dp),
                    )
                }
            }
        }
    }
}

/**
 * The OpenCode TUI's "Thought 13s": one quiet line between tool runs, with
 * the reasoning itself kept behind a tap. The desktop writes it as the bare
 * word "Thought"; Claude sessions keep the title-and-duration line.
 */
@Composable
private fun ThoughtRow(row: TimelineRow.Thought, live: Boolean = false, openCode: Boolean = false) {
    var expanded by rememberSaveable(row.key) { mutableStateOf(false) }
    // OpenCode heads a settled thought with what it was about: "Thought: the
    // failing test · 13s". The first line is that title for our purposes.
    val title = remember(row.text) {
        row.text.lineSequence()
            .map { it.trim().trimStart('#', '*', '`', '-', ' ').trim() }
            .firstOrNull { it.isNotBlank() }
            ?.take(90)
    }
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(9.dp))
            .clickable(enabled = row.text.isNotBlank()) { expanded = !expanded }
            .padding(horizontal = 4.dp, vertical = 3.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                // OpenCode says "Thinking" while the thought is still being
                // written and "Thought: title · 13s" once it settles; the
                // desktop settles on just "Thought".
                when {
                    live -> "Thinking…"
                    openCode -> "Thought"
                    else -> buildString {
                        append("Thought")
                        title?.takeIf { it.isNotBlank() }?.let { append(": ").append(it) }
                        row.ms?.let { append(" · ").append(msText(it)) }
                    }
                },
                style = MaterialTheme.typography.labelMedium,
                color = if (live) Amber else TextLo,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (row.text.isNotBlank()) {
                Spacer(Modifier.width(6.dp))
                Icon(
                    if (expanded) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                    contentDescription = if (expanded) "Collapse" else "Expand",
                    tint = TextLo.copy(alpha = 0.6f),
                    modifier = Modifier.size(13.dp),
                )
            }
        }
        AnimatedVisibility(expanded) {
            Text(
                row.text,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.sp,
                lineHeight = 16.sp,
                color = TextLo.copy(alpha = 0.7f),
                modifier = Modifier.padding(top = 5.dp, start = 2.dp, end = 2.dp),
            )
        }
    }
}

private fun msText(ms: Long): String {
    val seconds = (ms / 1000).coerceAtLeast(0)
    return when {
        seconds < 60 -> "${seconds}s"
        seconds < 3600 -> "${seconds / 60}m ${seconds % 60}s"
        else -> "${seconds / 3600}h ${(seconds % 3600) / 60}m"
    }
}

@Composable
private fun StepRow(step: Step, live: Boolean, onOpen: (() -> Unit)? = null) {
    var expanded by rememberSaveable { mutableStateOf(false) }
    var showAllResult by rememberSaveable { mutableStateOf(false) }

    Column(
        Modifier
            .fillMaxWidth()
            .background(Ink.copy(alpha = 0.35f), RoundedCornerShape(9.dp))
            .clickable { if (onOpen != null) onOpen() else expanded = !expanded }
            .animateContentSize(),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 9.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                actionIcon(step.name),
                contentDescription = null,
                tint = if (step.error) Rose else Amber,
                modifier = Modifier.size(13.dp),
            )
            Spacer(Modifier.width(7.dp))
            Text(
                actionLabel(step, live),
                style = MaterialTheme.typography.labelMedium,
                color = TextHi,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Icon(
                when {
                    onOpen != null -> Icons.AutoMirrored.Filled.KeyboardArrowRight
                    expanded -> Icons.Filled.KeyboardArrowUp
                    else -> Icons.Filled.KeyboardArrowDown
                },
                contentDescription = when {
                    onOpen != null -> "Open subagent"
                    expanded -> "Collapse"
                    else -> "Expand"
                },
                tint = TextLo.copy(alpha = 0.7f),
                modifier = Modifier.size(14.dp),
            )
        }
        AnimatedVisibility(expanded) {
            Column(
                Modifier.padding(start = 9.dp, end = 9.dp, bottom = 8.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                if (!step.name.isNullOrBlank() || step.summary.isNotBlank()) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (!step.name.isNullOrBlank()) {
                            Text(
                                shortToolName(step.name),
                                style = MaterialTheme.typography.labelSmall,
                                color = Mint,
                                fontFamily = FontFamily.Monospace,
                                modifier = Modifier
                                    .background(Mint.copy(alpha = 0.12f), RoundedCornerShape(5.dp))
                                    .padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                            Spacer(Modifier.width(8.dp))
                        }
                        if (step.summary.isNotBlank()) {
                            Text(
                                step.summary,
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = TextLo,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
                step.result?.takeIf { it.isNotBlank() }?.let { result ->
                    // Tool output is capped so one result cannot fill the
                    // screen, but the cap is no longer a dead end: long output
                    // gets a "Show all" toggle, like the Code tab's output pane.
                    val long = remember(result) {
                        result.length > 400 || result.count { it == '\n' } >= 6
                    }
                    // The TUI's "Output N lines", above the preview.
                    val lineCount = remember(result) { result.count { it == '\n' } + 1 }
                    Text(
                        "Output $lineCount ${if (lineCount == 1) "line" else "lines"}",
                        style = MaterialTheme.typography.labelSmall,
                        color = TextLo.copy(alpha = 0.6f),
                    )
                    Text(
                        result,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        lineHeight = 16.sp,
                        color = TextLo.copy(alpha = 0.75f),
                        maxLines = if (showAllResult) Int.MAX_VALUE else 6,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (long) {
                        Text(
                            if (showAllResult) "Show less" else "Show all",
                            style = MaterialTheme.typography.labelSmall,
                            color = Mint,
                            modifier = Modifier
                                .clip(RoundedCornerShape(5.dp))
                                .clickable { showAllResult = !showAllResult }
                                .padding(vertical = 2.dp, horizontal = 2.dp),
                        )
                    }
                }
            }
        }
    }
}

private fun shortToolName(name: String): String =
    name.substringAfterLast("__").replace('_', ' ')

private fun actionIcon(name: String?): ImageVector =
    when (name?.lowercase()) {
        "edit", "multiedit", "write", "notebookedit" -> Icons.Filled.Edit
        "bash", "shell", "execute" -> Icons.Filled.PlayArrow
        "grep", "glob", "search" -> Icons.Filled.Search
        "read" -> Icons.Filled.List
        "fetch", "webfetch", "websearch" -> Icons.Filled.Search
        else -> Icons.Filled.Build
    }

/**
 * A step row's wording, following the Code tab: present tense while the step
 * runs, past tense once its result is in, and the concrete thing it touched —
 * the search pattern, the file with its line span, the command — rather than
 * a bare verb. A finished search adds the outcome ("· 9 matches in 2 files").
 */
private fun actionLabel(step: Step?, live: Boolean): String {
    if (step == null) return "Working"
    val name = step.name ?: return "Working"
    val desc = step.desc?.trim().orEmpty()
    val target = step.summary.lineSequence().firstOrNull()?.trim().orEmpty()
    val done = !live && step.result != null
    val verb = { ing: String, ed: String -> if (done) ed else ing }
    val label = when (name.lowercase()) {
        "edit", "multiedit", "write", "notebookedit" ->
            "${verb("Editing", "Edited")} ${fileName(target)}"
        "read" ->
            "${verb("Reading", "Read")} ${fileName(target.replace(READ_RANGE, ""))}${readRange(target)}"
        "bash", "shell", "execute" -> desc.ifBlank {
            if (target.isBlank()) {
                verb("Running a command", "Ran a command")
            } else {
                "${verb("Running", "Ran")} ${target.take(46)}"
            }
        }
        "grep", "glob" -> if (target.isBlank()) {
            verb("Searching", "Searched")
        } else {
            "${verb("Searching", "Searched")} ${target.take(40)}"
        }
        "webfetch", "websearch", "fetch" -> if (target.isBlank()) {
            verb("Browsing the web", "Browsed the web")
        } else {
            "${verb("Fetching", "Fetched")} ${target.take(46)}"
        }
        "task", "agent" -> verb("Delegating", "Delegated")
        else -> desc.ifBlank { shortToolName(name) }
    }
    return if (done) label + searchOutcome(step) else label
}

private val READ_RANGE = Regex("""\s*\((\d+)[–\-](\d+)\)\s*$""")

/** " (100–149)" from a ranged Read summary; blank for a whole-file read. */
private fun readRange(summary: String): String {
    val m = READ_RANGE.find(summary) ?: return ""
    return " (${m.groupValues[1]}–${m.groupValues[2]})"
}

/**
 * The tail the Code tab puts after a finished search. The bridge caps tool
 * results, so a huge result may be truncated and the count approximate; the
 * row still reads better with "· 12 matches in 3 files" than with nothing.
 */
private fun searchOutcome(step: Step): String {
    val result = step.result?.trim().orEmpty()
    if (result.isEmpty()) return ""
    when (step.name) {
        "Grep", "Glob" -> {
            Regex("^Found (\\d+) files?").find(result)?.let {
                val n = it.groupValues[1]
                return " · $n ${if (n == "1") "file" else "files"}"
            }
            // In content mode each line reads "path:line:content"; count lines
            // as matches, but distinct captured paths as files — distinct
            // "path:line:" strings would just re-count matches.
            val lineRe = Regex("""^(.+?):\d+:""")
            val paths = result.lineSequence()
                .mapNotNull { lineRe.find(it)?.groupValues?.get(1) }
                .toList()
            if (paths.isNotEmpty()) {
                val matches = paths.size
                val files = paths.distinct().size
                return " · $matches ${if (matches == 1) "match" else "matches"} in $files ${if (files == 1) "file" else "files"}"
            }
        }
    }
    return ""
}

private fun fileName(path: String): String {
    val clean = path.trim().trim('"', '\'')
    val name = clean.replace('\\', '/').substringAfterLast('/')
    return name.ifBlank { "a file" }
}

private fun durationText(start: String?, end: String?, live: Boolean, now: Long): String? {
    val from = parseTimestamp(start) ?: return null
    val to = if (live) now else (parseTimestamp(end) ?: from)
    val seconds = ((to - from).coerceAtLeast(0)) / 1000
    return when {
        seconds < 60 -> "${seconds}s"
        seconds < 3600 -> "${seconds / 60}m ${seconds % 60}s"
        else -> "${seconds / 3600}h ${(seconds % 3600) / 60}m"
    }
}

private fun parseTimestamp(iso: String?): Long? {
    if (iso == null) return null
    return runCatching { java.time.Instant.parse(iso).toEpochMilli() }.getOrNull()
}

@Composable
private fun MessageRow(row: TimelineRow.Message, kind: String = "claude") {
    val isUser = row.role == "user"
    // Cross-session messages arrive wrapped in Claude Code's safety note. The
    // "Session message / via bridge" label already says where they came from,
    // so show only what the peer actually wrote.
    val body = if (row.isMeta) remember(row.text) { stripPeerWrapper(row.text) } else row.text

    Column(
        Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                when {
                    isUser && row.isMeta -> "Session message"
                    isUser -> "You"
                    row.role == "system" -> "System"
                    kind == "opencode" -> "OpenCode"
                    kind == "codex" -> "Codex"
                    else -> "Claude"
                },
                style = MaterialTheme.typography.labelMedium,
                color = if (isUser) Accent else TextLo,
            )
            if (row.isMeta) {
                Spacer(Modifier.width(6.dp))
                Text(
                    "via bridge",
                    style = MaterialTheme.typography.labelSmall,
                    color = TextLo.copy(alpha = 0.6f),
                )
            }
            Spacer(Modifier.weight(1f))
            row.ts?.let {
                Text(
                    formatTime(it),
                    style = MaterialTheme.typography.labelSmall,
                    color = TextLo.copy(alpha = 0.55f),
                )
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
                MarkdownBody(body, TextHi)
            }
        } else {
            MarkdownBody(body, TextHi)
        }
    }
}

private const val PEER_HEADER = "Another Claude session sent a message:"
private const val PEER_FOOTER = "\n\nThis came from another Claude session"

/** Removes the wrapper Claude Code adds around cross-session messages. */
private fun stripPeerWrapper(text: String): String {
    var body = text
    if (body.startsWith(PEER_HEADER)) body = body.removePrefix(PEER_HEADER).trimStart()
    val footerAt = body.indexOf(PEER_FOOTER)
    if (footerAt >= 0) body = body.substring(0, footerAt)
    return body.trim()
}

/**
 * A picture from the session. The transcript carries only a reference, so the
 * card starts as a tap target; the bytes cross the bridge's sealed transport
 * only when the reader asks. A loaded picture opens full screen on tap, where
 * a tall screenshot is not cropped to the card's shape and pinch zooms in.
 */
@Composable
@OptIn(ExperimentalFoundationApi::class)
private fun SessionImageCard(
    row: TimelineRow.Image,
    state: ChatImageState?,
    onLoad: () -> Unit,
) {
    Column(
        Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Image",
                style = MaterialTheme.typography.labelMedium,
                color = TextLo,
            )
            row.mime?.substringAfter('/')?.takeIf { it.isNotBlank() }?.let { kind ->
                Spacer(Modifier.width(6.dp))
                Text(
                    kind.uppercase(),
                    style = MaterialTheme.typography.labelSmall,
                    color = TextLo.copy(alpha = 0.55f),
                )
            }
            Spacer(Modifier.weight(1f))
            row.ts?.let {
                Text(
                    formatTime(it),
                    style = MaterialTheme.typography.labelSmall,
                    color = TextLo.copy(alpha = 0.55f),
                )
            }
        }
        val shape = RoundedCornerShape(14.dp)
        when (state) {
            is ChatImageState.Ready -> {
                var zoom by remember { mutableStateOf(false) }
                val context = LocalContext.current
                val scope = rememberCoroutineScope()
                val ready = state
                val share: () -> Unit = { scope.launch { shareChatImage(context, ready) } }
                val bitmap = remember(state.bitmap) { state.bitmap.asImageBitmap() }
                Image(
                    bitmap = bitmap,
                    contentDescription = "Image from the session",
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .fillMaxWidth()
                        .aspectRatio((bitmap.width.toFloat() / bitmap.height).coerceIn(0.5f, 3f))
                        .clip(shape)
                        .border(1.dp, Line, shape)
                        .combinedClickable(
                            onClickLabel = "View image",
                            onLongClickLabel = "Share image",
                            onClick = { zoom = true },
                            onLongClick = share,
                        ),
                )
                if (zoom) {
                    Dialog(
                        onDismissRequest = { zoom = false },
                        properties = DialogProperties(usePlatformDefaultWidth = false),
                    ) {
                        ZoomedImage(bitmap, onDismiss = { zoom = false }, onShare = share)
                    }
                }
            }
            is ChatImageState.Loading -> Box(
                Modifier
                    .fillMaxWidth()
                    .clip(shape)
                    .background(InkSurface)
                    .border(1.dp, Line, shape)
                    .padding(vertical = 28.dp),
                contentAlignment = Alignment.Center,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        color = Accent,
                        strokeWidth = 2.dp,
                    )
                    Spacer(Modifier.width(10.dp))
                    Text(
                        "Loading image…",
                        style = MaterialTheme.typography.bodyMedium,
                        color = TextLo,
                    )
                }
            }
            else -> {
                val failed = state as? ChatImageState.Failed
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(shape)
                        .background(InkSurface)
                        .border(1.dp, if (failed != null) Rose.copy(alpha = 0.35f) else Line, shape)
                        .clickable(onClick = onLoad)
                        .padding(horizontal = 16.dp, vertical = 22.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Text(
                        if (failed != null) "Could not load this image" else "Tap to load image",
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (failed != null) Rose else TextHi,
                        textAlign = TextAlign.Center,
                    )
                    Text(
                        failed?.message ?: "Read from the computer only when you tap.",
                        style = MaterialTheme.typography.labelSmall,
                        color = TextLo.copy(alpha = 0.7f),
                        textAlign = TextAlign.Center,
                    )
                    if (failed != null) {
                        Text(
                            "Tap to try again",
                            style = MaterialTheme.typography.labelSmall,
                            color = Accent,
                        )
                    }
                }
            }
        }
    }
}

/**
 * The full-screen picture: pinch zooms (up to 6x), dragging pans, and the
 * pan is clamped so the picture cannot be flung off the screen. A tap at fit
 * closes the viewer; while zoomed a tap returns to fit, and a double tap
 * jumps between fit and 2.5x.
 */
@Composable
private fun ZoomedImage(bitmap: ImageBitmap, onDismiss: () -> Unit, onShare: () -> Unit) {
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    var view by remember { mutableStateOf(IntSize.Zero) }
    val ratio = bitmap.width.toFloat() / bitmap.height
    val haptics = LocalHapticFeedback.current
    val currentOnShare by rememberUpdatedState(onShare)

    fun fitted(): Size {
        val boxW = view.width.toFloat()
        val boxH = view.height.toFloat()
        if (boxW <= 0f || boxH <= 0f) return Size.Zero
        return if (ratio > boxW / boxH) Size(boxW, boxW / ratio) else Size(boxH * ratio, boxH)
    }

    fun clamp(value: Offset, at: Float): Offset {
        val fit = fitted()
        val maxX = ((fit.width * at - view.width) / 2f).coerceAtLeast(0f)
        val maxY = ((fit.height * at - view.height) / 2f).coerceAtLeast(0f)
        return Offset(value.x.coerceIn(-maxX, maxX), value.y.coerceIn(-maxY, maxY))
    }

    fun reset() {
        scale = 1f
        offset = Offset.Zero
    }

    val transform = rememberTransformableState { zoomChange, panChange, _ ->
        scale = (scale * zoomChange).coerceIn(1f, 6f)
        offset = if (scale <= 1.01f) Offset.Zero else clamp(offset + panChange, scale)
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(Ink.copy(alpha = 0.96f))
            .onSizeChanged { view = it }
            .transformable(transform)
            .pointerInput(Unit) {
                detectTapGestures(
                    onTap = { if (scale > 1.01f) reset() else onDismiss() },
                    onDoubleTap = { if (scale > 1.01f) reset() else scale = 2.5f },
                    onLongPress = {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        currentOnShare()
                    },
                )
            },
        contentAlignment = Alignment.Center,
    ) {
        Image(
            bitmap = bitmap,
            contentDescription = "Image from the session, full screen",
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    scaleX = scale
                    scaleY = scale
                    translationX = offset.x
                    translationY = offset.y
                },
        )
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

/** A photo that already sits on the computer; only its path travels in the prompt. */
private data class PhotoReady(val path: String, val name: String, val thumb: ImageBitmap?)

/** The picked document's own file name, purely for the attachment chip. */
private fun displayName(context: Context, uri: Uri): String {
    val own = runCatching {
        context.contentResolver
            .query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
    }.getOrNull()
    return own?.takeIf { it.isNotBlank() } ?: "photo"
}

@Composable
private fun QueuedMessagesPanel(
    items: List<QueuedMessage>,
    busyId: String?,
    onEdit: (QueuedMessage) -> Unit,
    onDelete: (QueuedMessage) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(Amber.copy(alpha = 0.06f), RoundedCornerShape(16.dp))
            .border(1.dp, Amber.copy(alpha = 0.25f), RoundedCornerShape(16.dp))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Queued",
                style = MaterialTheme.typography.labelMedium,
                color = Amber,
            )
            Spacer(Modifier.width(6.dp))
            Text(
                items.size.toString(),
                style = MaterialTheme.typography.labelSmall,
                color = Amber.copy(alpha = 0.8f),
            )
            Spacer(Modifier.weight(1f))
            Text(
                "Runs after this turn",
                style = MaterialTheme.typography.labelSmall,
                color = TextLo.copy(alpha = 0.75f),
            )
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 176.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items.forEach { item ->
                val busy = busyId == item.id
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Amber.copy(alpha = 0.09f), RoundedCornerShape(12.dp))
                        .border(1.dp, Amber.copy(alpha = 0.30f), RoundedCornerShape(12.dp))
                        .padding(start = 11.dp, top = 9.dp, end = 4.dp, bottom = 9.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Text(
                        item.text,
                        style = MaterialTheme.typography.bodyMedium,
                        color = TextHi,
                        maxLines = 4,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (busy) {
                        Box(
                            modifier = Modifier.size(36.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = Amber,
                            )
                        }
                    } else {
                        IconButton(
                            onClick = { onEdit(item) },
                            enabled = item.canEdit,
                            modifier = Modifier.size(36.dp),
                        ) {
                            Icon(
                                Icons.Filled.Edit,
                                contentDescription = "Edit queued message",
                                tint = if (item.canEdit) TextLo else TextLo.copy(alpha = 0.35f),
                                modifier = Modifier.size(17.dp),
                            )
                        }
                        IconButton(
                            onClick = { onDelete(item) },
                            modifier = Modifier.size(36.dp),
                        ) {
                            Icon(
                                Icons.Filled.Delete,
                                contentDescription = "Delete queued message",
                                tint = TextLo,
                                modifier = Modifier.size(17.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Composer(
    input: String,
    onInput: (String) -> Unit,
    onSend: () -> Unit,
    photo: PhotoReady?,
    uploading: Boolean,
    photoError: String?,
    onPick: () -> Unit,
    onDropPhoto: () -> Unit,
) {
    val canSend = input.isNotBlank() || photo != null
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 10.dp),
    ) {
        // The attachment line reports the upload, then the ready photo, and
        // only ever asks for space while there is something to say.
        when {
            uploading -> AttachmentRow {
                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                Spacer(Modifier.width(10.dp))
                Text(
                    "Uploading photo…",
                    style = MaterialTheme.typography.bodySmall,
                    color = TextLo,
                )
            }
            photoError != null -> AttachmentRow {
                Text(
                    photoError,
                    style = MaterialTheme.typography.bodySmall,
                    color = Rose,
                )
            }
            photo != null -> AttachmentRow {
                if (photo.thumb != null) {
                    Image(
                        bitmap = photo.thumb,
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier
                            .size(36.dp)
                            .clip(RoundedCornerShape(9.dp)),
                    )
                } else {
                    Box(
                        Modifier
                            .size(36.dp)
                            .clip(RoundedCornerShape(9.dp))
                            .background(Line)
                    )
                }
                Spacer(Modifier.width(10.dp))
                Text(
                    photo.name,
                    style = MaterialTheme.typography.bodySmall,
                    color = TextHi,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                IconButton(onClick = onDropPhoto, modifier = Modifier.size(30.dp)) {
                    Icon(
                        Icons.Filled.Close,
                        contentDescription = "Remove the photo",
                        tint = TextLo,
                        modifier = Modifier.size(17.dp),
                    )
                }
            }
        }
        Row(verticalAlignment = Alignment.Bottom) {
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .background(Line.copy(alpha = 0.45f), CircleShape)
                    .clickable(enabled = !uploading, onClick = onPick),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    Icons.Filled.Add,
                    contentDescription = "Attach a photo",
                    tint = TextLo,
                    modifier = Modifier.size(23.dp),
                )
            }
            Spacer(Modifier.width(8.dp))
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
                        if (canSend) {
                            Brush.linearGradient(listOf(Accent, Violet))
                        } else {
                            Brush.linearGradient(listOf(Line, Line))
                        },
                        CircleShape,
                    )
                    .clickable(enabled = canSend, onClick = onSend),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    Icons.AutoMirrored.Filled.Send,
                    contentDescription = "Send",
                    tint = if (canSend) Ink else TextLo,
                )
            }
        }
    }
}

@Composable
private fun AttachmentRow(content: @Composable RowScope.() -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 8.dp)
            .background(InkElevated, RoundedCornerShape(12.dp))
            .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

/** 169784 -> "169.8k", 26041 -> "26k". */
private fun compactTokens(tokens: Long): String {
    if (tokens < 1_000) return tokens.toString()
    val k = tokens / 1_000.0
    return String.format(java.util.Locale.US, "%.1f", k).removeSuffix(".0") + "k"
}

private fun formatTime(iso: String): String = runCatching {
    java.time.Instant.parse(iso)
        .atZone(java.time.ZoneId.systemDefault())
        .format(java.time.format.DateTimeFormatter.ofPattern("HH:mm"))
}.getOrDefault("")
