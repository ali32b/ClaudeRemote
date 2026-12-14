package com.clauderemote.app

import com.clauderemote.app.data.Transport
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * FCM entry point. The bridge sends one data-only message — sealed with the
 * pairing token, so its text never leaves either machine in the clear — when a
 * session goes busy → idle. Google Play Services starts this process only for
 * that message; between notifications the app is fully asleep.
 *
 * Data-only messages are used on purpose: the notification is built here, in
 * the app's own style (see [Notifications]), and offers an inline reply.
 */
class PushService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        prefs().edit().putString("fcmToken", token).apply()
        // The bridge may be unreachable right now; the next app open retries.
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            PushRegistrar.register(applicationContext)
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val prefs = prefs()
        if (!prefs.getBoolean("notify", true)) return

        val pairing = prefs.getString("token", null)?.trim().orEmpty()
        if (pairing.isBlank()) return
        val sealed = message.data["p"] ?: return
        val payload = runCatching {
            JSONObject(Transport(pairing).open(PAYLOAD_AAD, sealed))
        }.getOrNull() ?: return
        if (payload.optString("type") != "finished") return

        val sessionId = payload.optString("sessionId")
        if (sessionId.isBlank()) return

        if (AppVisibility.foreground) {
            // The option is off by default. When on, every finish is announced
            // except the chat already on screen - that transcript is the
            // notification, and a banner over it would only be noise.
            if (!prefs.getBoolean("notifyWhileOpen", false)) return
            if (AppVisibility.openSessionId == sessionId) return
        }

        Notifications.finished(
            this,
            sessionId,
            payload.optString("name").ifBlank { "Claude session" },
        )
    }

    private fun prefs() = getSharedPreferences("claude-remote", MODE_PRIVATE)

    private companion object {
        /** Must match PAYLOAD_AAD in bridge/src/push.mjs. */
        const val PAYLOAD_AAD = "push-v1"
    }
}
