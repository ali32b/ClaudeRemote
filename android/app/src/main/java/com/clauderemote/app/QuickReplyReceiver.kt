package com.clauderemote.app

import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.clauderemote.app.data.BridgeFinder
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * The finished-notification's inline reply. The shade hands back the typed
 * text; the same signed send the chat screen uses delivers it. A broadcast is
 * short-lived, so the send runs with goAsync() and the outcome is written back
 * into the notification — it disappears when the reply went out, and changes
 * its text when it did not.
 */
class QuickReplyReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == ACTION_DISMISS) {
            val dismissed = intent.getStringExtra(EXTRA_SESSION_ID).orEmpty()
            if (dismissed.isNotBlank()) Notifications.cancel(context, dismissed)
            return
        }
        if (intent.action != ACTION_REPLY) return
        val sessionId = intent.getStringExtra(EXTRA_SESSION_ID).orEmpty()
        if (sessionId.isBlank()) return
        val name = intent.getStringExtra(EXTRA_NAME).orEmpty().ifBlank { "Claude session" }
        val text = RemoteInput.getResultsFromIntent(intent)
            ?.getCharSequence(EXTRA_REPLY)?.toString()?.trim().orEmpty()

        val pending = goAsync()
        val app = context.applicationContext
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                when {
                    // An empty submit just dismisses the reply box.
                    text.isBlank() -> Notifications.finished(app, sessionId, name)
                    send(app, sessionId, text) -> Notifications.cancel(app, sessionId)
                    else -> Notifications.failed(app, sessionId, name)
                }
            } finally {
                pending.finish()
            }
        }
    }

    private suspend fun send(context: Context, sessionId: String, text: String): Boolean {
        val client = BridgeFinder.locate(context) ?: return false
        return runCatching {
            client.send(sessionId, text)
            true
        }.getOrDefault(false)
    }

    companion object {
        const val ACTION_REPLY = "com.clauderemote.app.QUICK_REPLY"
        const val ACTION_DISMISS = "com.clauderemote.app.NOTIFICATION_DISMISSED"
        const val EXTRA_SESSION_ID = "sessionId"
        const val EXTRA_NAME = "sessionName"
        const val EXTRA_REPLY = "replyText"
    }
}
