package com.clauderemote.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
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
 * the app's own style, and a tap opens the session it belongs to.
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
        // With a screen open the chat is already live; a notification would be
        // noise. The UI polls while it is visible, and that is the only time.
        if (AppVisibility.foreground) return

        val pairing = prefs.getString("token", null)?.trim().orEmpty()
        if (pairing.isBlank()) return
        val sealed = message.data["p"] ?: return
        val payload = runCatching {
            JSONObject(Transport(pairing).open(PAYLOAD_AAD, sealed))
        }.getOrNull() ?: return
        if (payload.optString("type") != "finished") return

        notifyFinished(
            sessionId = payload.optString("sessionId"),
            name = payload.optString("name").ifBlank { "Claude session" },
        )
    }

    private fun prefs() = getSharedPreferences("claude-remote", MODE_PRIVATE)

    private fun ensureChannel() {
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(
                CHANNEL_EVENTS,
                "Session updates",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "Tells you when a Claude session finishes working."
            }
        )
    }

    private fun notifyFinished(sessionId: String, name: String) {
        ensureChannel()
        val notification = Notification.Builder(this, CHANNEL_EVENTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(name)
            .setContentText("Finished working — tap to open")
            .setAutoCancel(true)
            .setContentIntent(openApp(sessionId))
            .build()
        getSystemService(NotificationManager::class.java)
            .notify(sessionId.hashCode(), notification)
    }

    private fun openApp(sessionId: String?): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            sessionId?.let { putExtra(WatchService.EXTRA_SESSION_ID, it) }
        }
        return PendingIntent.getActivity(
            this,
            sessionId?.hashCode() ?: 0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private companion object {
        const val CHANNEL_EVENTS = "events"
        /** Must match PAYLOAD_AAD in bridge/src/push.mjs. */
        const val PAYLOAD_AAD = "push-v1"
    }
}
