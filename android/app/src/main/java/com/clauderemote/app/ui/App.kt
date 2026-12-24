package com.clauderemote.app.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.Crossfade
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.clauderemote.app.AppVisibility
import com.clauderemote.app.AppViewModel
import com.clauderemote.app.PushRegistrar
import com.clauderemote.app.WatchService
import com.clauderemote.app.data.PairLink
import com.clauderemote.app.data.Session

sealed interface Route {
    data object Connect : Route
    data object AddMachine : Route
    data object Sessions : Route
    data object Settings : Route
    // A subagent chat is pushed over its parent: back returns to the parent
    // chat instead of the list.
    data class Chat(val session: Session, val parent: Session? = null) : Route
}

/** The parent session of [session] when it is in the current list. */
private fun parentOf(session: Session, sessions: List<Session>): Session? {
    val parentId = session.parentId ?: return null
    return sessions.firstOrNull { it.sessionId == parentId }
}

@Composable
fun AppRoot(
    vm: AppViewModel,
    openSessionId: String? = null,
    onSessionOpened: () -> Unit = {},
    pairLink: PairLink? = null,
    onPairHandled: () -> Unit = {},
) {
    val connectState by vm.connect.collectAsStateWithLifecycle()
    val sessions by vm.sessions.collectAsStateWithLifecycle()
    val notifyEnabled by vm.notify.collectAsStateWithLifecycle()
    val pairNotice by vm.pairNotice.collectAsStateWithLifecycle()
    val context = LocalContext.current

    // Fast polling belongs to a visible screen only. Tell the view model and
    // the background watcher when we are gone, so exactly one of them talks to
    // the bridge at a time: the UI on screen, the watcher in the background.
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> {
                    AppVisibility.foreground = true
                    AppVisibility.openSessionId = vm.openSessionId
                    vm.setUiVisible(true)
                }
                Lifecycle.Event.ON_STOP -> {
                    AppVisibility.foreground = false
                    AppVisibility.openSessionId = null
                    vm.setUiVisible(false)
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        // The observer only sees future events. If the activity is already
        // started when it is attached, record the current state now — otherwise
        // the watcher would keep polling behind a visible screen until the
        // first stop/start cycle.
        AppVisibility.foreground =
            lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        AppVisibility.openSessionId = if (AppVisibility.foreground) vm.openSessionId else null
        if (AppVisibility.foreground) vm.setUiVisible(true)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    // Pairing is the one-time gate. Once paired, the sessions screen stays up
    // and the connection appears and recovers on its own behind it.
    // The chat the view model still has open comes back after a configuration
    // change: its entries live in the view model, so rebuilding this screen
    // must not drop to the list while a hidden chat loop keeps polling.
    var route by remember {
        mutableStateOf<Route>(
            when {
                !connectState.paired -> Route.Connect
                else -> vm.openSessionId
                    ?.let { id -> sessions.firstOrNull { it.sessionId == id } }
                    ?.let { s -> Route.Chat(s, parentOf(s, sessions)) }
                    ?: Route.Sessions
            }
        )
    }

    // Pairing flips this; a fresh composition after a configuration change
    // starts at the current value and must not overwrite the restored chat.
    var wasPaired by remember { mutableStateOf(connectState.paired) }
    LaunchedEffect(connectState.paired) {
        if (connectState.paired == wasPaired) return@LaunchedEffect
        wasPaired = connectState.paired
        route = if (connectState.paired) Route.Sessions else Route.Connect
    }

    // A scanned QR arrives as clauderemote://pair?... — from a cold start or
    // while the app is already open (singleTop). The link is redeemed once and
    // handed back so a recomposition cannot redeem the same ticket again.
    LaunchedEffect(pairLink) {
        val link = pairLink ?: return@LaunchedEffect
        vm.redeemPair(link)
        onPairHandled()
    }

    // A successful pairing adopts a computer, so the sessions screen is where
    // the user lands — whether they started at Connect or at Add a computer.
    LaunchedEffect(pairNotice) {
        if (pairNotice?.failed == false) route = Route.Sessions
    }

    // A tapped "finished" notification opens that session directly.
    LaunchedEffect(openSessionId, sessions, connectState.paired) {
        val id = openSessionId ?: return@LaunchedEffect
        if (!connectState.paired) return@LaunchedEffect
        val session = sessions.firstOrNull { it.sessionId == id } ?: return@LaunchedEffect
        // Open the chat before the route swaps so its cached transcript is
        // already in place for the first frame.
        if (vm.openSessionId != id) vm.openChat(id)
        route = Route.Chat(session, parentOf(session, sessions))
        onSessionOpened()
    }

    // System back inside a chat returns to its parent chat when it is a
    // subagent, otherwise to the session list; on the list itself back keeps
    // its normal "leave the app" meaning.
    val closeChat: () -> Unit = {
        val current = route as? Route.Chat
        val parent = current?.parent
        if (parent != null) {
            vm.openChat(parent.sessionId)
            route = Route.Chat(parent, parentOf(parent, sessions))
        } else {
            vm.closeChat()
            route = Route.Sessions
        }
    }
    BackHandler(
        enabled = route is Route.Chat || route is Route.AddMachine || route is Route.Settings
    ) {
        when {
            route is Route.Chat -> closeChat()
            route is Route.AddMachine -> {
                // Backing out of the Add screen must restore the live
                // computer's token that the blank form replaced.
                vm.cancelAddingComputer()
                route = Route.Sessions
            }
            else -> route = Route.Sessions
        }
    }

    // FCM is the battery-free path: Google Play Services wakes the app only
    // when a session finishes, so nothing polls in the background. Builds
    // without a Firebase config keep the foreground watcher, which polls
    // slowly by design.
    fun startBackground() {
        if (PushRegistrar.available(context)) {
            WatchService.stop(context)
        } else {
            WatchService.start(context)
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        vm.setNotificationsEnabled(granted)
        if (granted) startBackground() else WatchService.stop(context)
    }

    // Start background updates once paired. Android 13+ needs the runtime
    // permission first; a denied request turns the bell off instead of
    // retrying forever.
    LaunchedEffect(connectState.paired, notifyEnabled) {
        if (!connectState.paired || !notifyEnabled) {
            WatchService.stop(context)
            return@LaunchedEffect
        }
        val needsPermission = Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        if (needsPermission) {
            permissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            startBackground()
        }
    }

    Crossfade(targetState = route, label = "route") { current ->
        when (current) {
            Route.Connect -> ConnectScreen(vm)
            Route.AddMachine -> ConnectScreen(
                vm = vm,
                adding = true,
                onBack = {
                    vm.cancelAddingComputer()
                    route = Route.Sessions
                },
            )
            Route.Sessions -> SessionsScreen(
                vm = vm,
                notifyEnabled = notifyEnabled,
                onToggleNotify = { vm.setNotificationsEnabled(!notifyEnabled) },
                onOpen = {
                    // Start the chat before the route changes so the screen
                    // draws the cached transcript on its very first frame.
                    vm.openChat(it.sessionId)
                    route = Route.Chat(it)
                },
                onDisconnect = { vm.disconnect() },
                onAddComputer = { route = Route.AddMachine },
                onOpenSettings = { route = Route.Settings },
            )
            Route.Settings -> SettingsScreen(vm, onBack = { route = Route.Sessions })
            is Route.Chat -> ChatScreen(
                vm = vm,
                // The list's copy, so the header's working state keeps up;
                // the route only remembers which chat is open.
                session = sessions.firstOrNull { it.sessionId == current.session.sessionId }
                    ?: current.session,
                onBack = closeChat,
                onOpenSubagent = { id ->
                    val parent = current.session
                    val known = sessions.firstOrNull { it.sessionId == id }
                    if (known != null) {
                        vm.openChat(id)
                        route = Route.Chat(known, parent)
                    } else {
                        vm.sessionInfo(id) { info ->
                            // The reader may have left this chat while the
                            // record was on the wire.
                            if ((route as? Route.Chat)?.session?.sessionId != parent.sessionId) {
                                return@sessionInfo
                            }
                            val child = info ?: Session(
                                sessionId = id,
                                name = "Subagent",
                                cwd = parent.cwd,
                                status = "idle",
                                kind = parent.kind,
                                startedAt = 0,
                                parentId = parent.sessionId,
                            )
                            vm.openChat(id)
                            route = Route.Chat(child, parent)
                        }
                    }
                },
            )
        }
    }
}
