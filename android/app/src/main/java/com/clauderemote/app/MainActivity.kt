package com.clauderemote.app

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.viewmodel.compose.viewModel
import com.clauderemote.app.ui.AppRoot
import com.clauderemote.app.ui.theme.ClaudeRemoteTheme

class MainActivity : ComponentActivity() {

    // A tapped notification carries the session it is about; the root consumes
    // it once the live session list is loaded.
    private var openSessionId by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        openSessionId = intent?.getStringExtra(WatchService.EXTRA_SESSION_ID)
        setContent {
            ClaudeRemoteTheme {
                val vm: AppViewModel = viewModel()
                AppRoot(
                    vm = vm,
                    openSessionId = openSessionId,
                    onSessionOpened = { openSessionId = null },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openSessionId = intent.getStringExtra(WatchService.EXTRA_SESSION_ID)
    }
}
