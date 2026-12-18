package com.clauderemote.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.os.Build

/**
 * The session-finished notification, built in one place so the foreground
 * watcher and FCM push tell the same story and offer the same inline reply.
 * The reply action carries a RemoteInput; [QuickReplyReceiver] gets the typed
 * text back and sends it with the normal signed client.
 */
object Notifications {

    const val CHANNEL_EVENTS = "events"

    fun ensureChannels(context: Context) {
        manager(context).createNotificationChannel(
            NotificationChannel(
                CHANNEL_EVENTS,
                "Session updates",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "Tells you when a Claude, Codex or OpenCode session finishes working."
            }
        )
    }

    /** A session stopped working: tap to open it, or reply right here. */
    fun finished(context: Context, sessionId: String, name: String) {
        NotedSessions.mark(context, sessionId)
        post(context, sessionId, name, "Finished working - tap to open, or reply here")
    }

    /** The inline reply could not be delivered; the notification stays tappable. */
    fun failed(context: Context, sessionId: String, name: String) {
        post(context, sessionId, name, "Reply not sent — tap to open the chat and try there")
    }

    /** Removes the shade notification and its unread bell together. */
    fun cancel(context: Context, sessionId: String) {
        manager(context).cancel(id(sessionId))
        NotedSessions.clear(context, sessionId)
    }

    private fun id(sessionId: String) = sessionId.hashCode()

    private fun post(context: Context, sessionId: String, name: String, text: String) {
        ensureChannels(context)
        val notification = Notification.Builder(context, CHANNEL_EVENTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(name)
            .setContentText(text)
            .setAutoCancel(true)
            .setContentIntent(openApp(context, sessionId))
            .setDeleteIntent(dismissed(context, sessionId))
            .addAction(replyAction(context, sessionId, name))
            .build()
        manager(context).notify(id(sessionId), notification)
    }

    private fun replyAction(context: Context, sessionId: String, name: String): Notification.Action {
        val intent = Intent(context, QuickReplyReceiver::class.java).apply {
            action = QuickReplyReceiver.ACTION_REPLY
            putExtra(QuickReplyReceiver.EXTRA_SESSION_ID, sessionId)
            putExtra(QuickReplyReceiver.EXTRA_NAME, name)
        }
        // The system fills the reply text into this intent, so it must be
        // mutable. Below API 31 pending intents are mutable by default.
        val mutable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
        val pending = PendingIntent.getBroadcast(
            context,
            id(sessionId),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or mutable,
        )
        val input = RemoteInput.Builder(QuickReplyReceiver.EXTRA_REPLY)
            .setLabel("Reply to Claude…")
            .build()
        return Notification.Action.Builder(
            Icon.createWithResource(context, R.drawable.ic_notification),
            "Reply",
            pending,
        ).addRemoteInput(input).build()
    }

    /** A swiped-away notification is no longer an unread session. */
    private fun dismissed(context: Context, sessionId: String): PendingIntent {
        val intent = Intent(context, QuickReplyReceiver::class.java).apply {
            action = QuickReplyReceiver.ACTION_DISMISS
            putExtra(QuickReplyReceiver.EXTRA_SESSION_ID, sessionId)
        }
        return PendingIntent.getBroadcast(
            context,
            id(sessionId),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun openApp(context: Context, sessionId: String?): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            sessionId?.let { putExtra(WatchService.EXTRA_SESSION_ID, it) }
        }
        return PendingIntent.getActivity(
            context,
            sessionId?.hashCode() ?: 0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)
}
