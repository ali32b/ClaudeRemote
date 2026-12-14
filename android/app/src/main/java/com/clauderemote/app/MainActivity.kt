package com.clauderemote.app

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalView
import androidx.lifecycle.viewmodel.compose.viewModel
import com.clauderemote.app.data.PairLink
import com.clauderemote.app.ui.AppRoot
import com.clauderemote.app.ui.theme.ClaudeRemoteTheme

class MainActivity : ComponentActivity() {

    // A tapped notification carries the session it is about; the root consumes
    // it once the live session list is loaded.
    private var openSessionId by mutableStateOf<String?>(null)

    // A scanned QR opens clauderemote://pair?... ; the root redeems it.
    private var pairLink by mutableStateOf<PairLink?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        openSessionId = intent?.getStringExtra(WatchService.EXTRA_SESSION_ID)
        pairLink = PairLink.from(intent)
        setContent {
            ClaudeRemoteTheme {
                val vm: AppViewModel = viewModel()
                val keepScreenOn by vm.keepScreenOn.collectAsState()
                val view = LocalView.current
                // The flag lives on this window only, so it cannot wake the
                // screen once the app is gone, and it costs nothing while off.
                DisposableEffect(keepScreenOn, view) {
                    val window = (view.context as? Activity)?.window
                    if (keepScreenOn) {
                        window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    } else {
                        window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    }
                    onDispose {
                        window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    }
                }
                AppRoot(
                    vm = vm,
                    openSessionId = openSessionId,
                    onSessionOpened = { openSessionId = null },
                    pairLink = pairLink,
                    onPairHandled = { pairLink = null },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openSessionId = intent.getStringExtra(WatchService.EXTRA_SESSION_ID)
        // An unrelated intent (a notification tap) must not clear a pairing
        // link that has not been redeemed yet.
        PairLink.from(intent)?.let { pairLink = it }
    }
}
