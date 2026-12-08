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
import com.clauderemote.app.data.Session

sealed interface Route {
    data object Connect : Route
    data object Sessions : Route
    data class Chat(val session: Session) : Route
}

@Composable
fun AppRoot(
    vm: AppViewModel,
    openSessionId: String? = null,
    onSessionOpened: () -> Unit = {},
) {
    val connectState by vm.connect.collectAsStateWithLifecycle()
    val sessions by vm.sessions.collectAsStateWithLifecycle()
    val notifyEnabled by vm.notify.collectAsStateWithLifecycle()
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
                    vm.setUiVisible(true)
                }
                Lifecycle.Event.ON_STOP -> {
                    AppVisibility.foreground = false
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
        if (AppVisibility.foreground) vm.setUiVisible(true)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    // Pairing is the one-time gate. Once paired, the sessions screen stays up
    // and the connection appears and recovers on its own behind it.
    var route by remember {
        mutableStateOf<Route>(if (connectState.paired) Route.Sessions else Route.Connect)
    }

    LaunchedEffect(connectState.paired) {
        route = if (connectState.paired) Route.Sessions else Route.Connect
    }

    // A tapped "finished" notification opens that session directly.
    LaunchedEffect(openSessionId, sessions, connectState.paired) {
        val id = openSessionId ?: return@LaunchedEffect
        if (!connectState.paired) return@LaunchedEffect
        val session = sessions.firstOrNull { it.sessionId == id } ?: return@LaunchedEffect
        route = Route.Chat(session)
        onSessionOpened()
    }

    // System back inside a chat returns to the session list instead of closing
    // the app; on the list itself back keeps its normal "leave the app" meaning.
    val closeChat: () -> Unit = {
        vm.closeChat()
        route = Route.Sessions
    }
    BackHandler(enabled = route is Route.Chat, onBack = closeChat)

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
            Route.Sessions -> SessionsScreen(
                vm = vm,
                notifyEnabled = notifyEnabled,
                onToggleNotify = { vm.setNotificationsEnabled(!notifyEnabled) },
                onOpen = { route = Route.Chat(it) },
                onDisconnect = { vm.disconnect() },
            )
            is Route.Chat -> ChatScreen(
                vm = vm,
                session = current.session,
                onBack = closeChat,
            )
        }
    }
}
