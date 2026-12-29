package com.clauderemote.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import com.clauderemote.app.data.BridgeClient
import com.clauderemote.app.data.BridgeFinder
import com.clauderemote.app.data.Machines
import com.clauderemote.app.data.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Keeps a connection to the bridge while the app is in the background and
 * raises a notification when a session stops working. It is a foreground
 * service so Android does not freeze the poll loop; the persistent
 * notification is silent and low priority.
 *
 * The service reads the same preferences as the app, so pairing once is still
 * the only setup. It resolves the bridge the same way: remembered LAN, then
 * the sealed rendezvous records, then the tunnel.
 */
class WatchService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var client: BridgeClient? = null
    // The token this connection was built with. The user can switch machines
    // in the app while this loop runs; the saved token then changes under it.
    private var clientToken = ""
    private var lastStatus = mutableMapOf<String, String>()
    private var watchText = ""

    override fun onCreate() {
        super.onCreate()
        createChannels()
        val started = runCatching { startForegroundNow("Looking for your bridge…") }.isSuccess
        if (!started) {
            stopSelf()
            return
        }
        scope.launch { watch() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    /**
     * Background poll loop, shaped around the phone's radio.
     *
     * A fixed 4 s poll kept the modem busy all day for no benefit: most of the
     * time nothing changes. This loop backs off while the session list is
     * unchanged (up to [IDLE_MAX_MS]) and polls quickly only when something is
     * actually working, so a finish is still noticed within seconds. While an
     * activity is visible the UI polls by itself and this loop sleeps — the app
     * never runs two poll loops at once. Failed lookups back off too, instead
     * of hammering discovery every few seconds while the bridge is away.
     */
    private suspend fun watch() {
        val prefs = getSharedPreferences("claude-remote", MODE_PRIVATE)
        var quietMs = POLL_MIN_MS
        var retryMs = RETRY_MIN_MS
        var snapshot = ""
        // After time in the foreground the first poll refreshes the baseline
        // without announcing a finish the user already watched happen.
        var resuming = false

        while (currentCoroutineContext().isActive) {
            val token = prefs.getString("token", null)?.trim().orEmpty()
            if (token.isBlank()) {
                stopSelf()
                return
            }
            if (client != null && clientToken != token) {
                // The app switched computers (or paired again) while this loop
                // was asleep. The old connection's sessions are not this
                // phone's anymore, and its statuses must not seed a finish.
                client = null
                lastStatus.clear()
                snapshot = ""
                resuming = true
            }

            if (AppVisibility.foreground) {
                resuming = true
                delay(5_000)
                continue
            }

            if (client == null) {
                setWatch("Looking for your bridge…")
                client = BridgeFinder.locate(
                    token,
                    prefs.getString("duckName", "").orEmpty(),
                    BridgeFinder.loadLan(this),
                    BridgeFinder.loadTunnels(this),
                )
                if (client == null) {
                    delay(retryMs)
                    retryMs = (retryMs * 2).coerceAtMost(RETRY_MAX_MS)
                    continue
                }
                retryMs = RETRY_MIN_MS
                clientToken = token
            }
            val active = client ?: continue
            val sessions = runCatching { active.sessions() }.getOrNull()
            if (sessions == null) {
                client = null
                setWatch("Waiting for your bridge…")
                WidgetStatus.publish(this, false, emptyList(), null)
                delay(retryMs)
                retryMs = (retryMs * 2).coerceAtMost(RETRY_MAX_MS)
                continue
            }
            retryMs = RETRY_MIN_MS
            run {
                val machines = Machines.load(prefs)
                val machine = machines.firstOrNull { it.id == Machines.activeId(prefs, machines) }
                    ?: machines.firstOrNull()
                WidgetStatus.publish(this, true, sessions, machine?.name)
            }

            if (!resuming) {
                for (session in sessions) {
                    if (lastStatus[session.sessionId] == "busy" && session.status == "idle") {
                        notifyFinished(session)
                    }
                }
            }
            resuming = false
            lastStatus = sessions.associate { it.sessionId to it.status }.toMutableMap()

            val busy = sessions.count { it.status == "busy" }
            setWatch(
                when {
                    sessions.isEmpty() -> "No live sessions"
                    busy == 0 -> "${sessions.size} live · idle"
                    else -> "$busy working · ${sessions.size} live"
                }
            )

            val signature = sessions.joinToString("|") { "${it.sessionId}:${it.status}" }
            val changed = signature != snapshot
            snapshot = signature
            quietMs = if (changed) POLL_MIN_MS else (quietMs * 2).coerceAtMost(IDLE_MAX_MS)
            // Working sessions keep a tight cap so "finished" is prompt; an
            // idle list settles at the slow interval.
            delay(if (busy > 0) quietMs.coerceAtMost(BUSY_CAP_MS) else quietMs)
        }
    }

    private fun createChannels() {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_WATCH,
                "Bridge watcher",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Keeps ClaudeRemote connected in the background."
                setShowBadge(false)
            }
        )
        Notifications.ensureChannels(this)
    }

    private fun startForegroundNow(text: String) {
        watchText = text
        val notification = watchNotification(text)
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(WATCH_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(WATCH_ID, notification)
        }
    }

    private fun setWatch(text: String) {
        if (text == watchText) return
        watchText = text
        getSystemService(NotificationManager::class.java).notify(WATCH_ID, watchNotification(text))
    }

    private fun watchNotification(text: String): Notification =
        Notification.Builder(this, CHANNEL_WATCH)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("ClaudeRemote")
            .setContentText(text)
            .setContentIntent(openApp(null))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()

    private fun notifyFinished(session: Session) {
        Notifications.finished(this, session.sessionId, session.name)
    }

    private fun openApp(sessionId: String?): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            sessionId?.let { putExtra(EXTRA_SESSION_ID, it) }
        }
        return PendingIntent.getActivity(
            this,
            sessionId?.hashCode() ?: 0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    companion object {
        private const val CHANNEL_WATCH = "watch"
        private const val WATCH_ID = 7
        const val EXTRA_SESSION_ID = "com.clauderemote.app.SESSION_ID"

        // Poll cadence. The first poll after a change is quick; an unchanged
        // idle list backs off to IDLE_MAX_MS. A working session keeps a short
        // cap so "finished" still lands within BUSY_CAP_MS. Unreachable
        // bridges retry with doubling delays instead of a fixed short loop.
        private const val POLL_MIN_MS = 4_000L
        private const val BUSY_CAP_MS = 8_000L
        private const val IDLE_MAX_MS = 45_000L
        private const val RETRY_MIN_MS = 6_000L
        private const val RETRY_MAX_MS = 60_000L

        fun start(context: Context) {
            context.startForegroundService(Intent(context, WatchService::class.java))
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, WatchService::class.java))
            // If the process died while the foreground notification was posted
            // (an app update, say), stopService alone leaves it stuck in the
            // shade. Cancelling by id is harmless when nothing is posted.
            runCatching {
                context.getSystemService(NotificationManager::class.java)?.cancel(WATCH_ID)
            }
        }
    }
}
