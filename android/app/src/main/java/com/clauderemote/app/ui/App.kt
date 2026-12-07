package com.clauderemote.app.ui

import androidx.compose.animation.Crossfade
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.clauderemote.app.AppViewModel
import com.clauderemote.app.data.Session

sealed interface Route {
    data object Connect : Route
    data object Sessions : Route
    data class Chat(val session: Session) : Route
}

@Composable
fun AppRoot(vm: AppViewModel) {
    val connectState by vm.connect.collectAsStateWithLifecycle()
    // Pairing is the one-time gate. Once paired, the sessions screen stays up
    // and the connection appears and recovers on its own behind it.
    var route by remember {
        mutableStateOf<Route>(if (connectState.paired) Route.Sessions else Route.Connect)
    }

    LaunchedEffect(connectState.paired) {
        route = if (connectState.paired) Route.Sessions else Route.Connect
    }

    Crossfade(targetState = route, label = "route") { current ->
        when (current) {
            Route.Connect -> ConnectScreen(vm)
            Route.Sessions -> SessionsScreen(
                vm = vm,
                onOpen = { route = Route.Chat(it) },
                onDisconnect = { vm.disconnect() },
            )
            is Route.Chat -> ChatScreen(
                vm = vm,
                session = current.session,
                onBack = {
                    vm.closeChat()
                    route = Route.Sessions
                },
            )
        }
    }
}
