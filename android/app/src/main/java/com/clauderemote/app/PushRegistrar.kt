package com.clauderemote.app

import android.content.Context
import com.clauderemote.app.data.BridgeClient
import com.clauderemote.app.data.BridgeFinder
import com.google.firebase.messaging.FirebaseMessaging
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume

/**
 * Registers this phone's FCM token with the bridge once. From then on Google
 * Play Services delivers a small push when a session goes busy → idle, and the
 * app does no background polling at all.
 *
 * Everything here is best effort: without a google-services.json (Firebase
 * absent) or with the bridge away, the app simply behaves like before.
 */
object PushRegistrar {

    /** True when this build has a Firebase config and the SDK initialized. */
    fun available(context: Context): Boolean = Push.available(context)

    private fun prefs(context: Context) =
        context.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)

    /**
     * The current FCM token: cached after the first fetch, refreshed by
     * [PushService.onNewToken] whenever Google rotates it.
     */
    private suspend fun fcmToken(context: Context): String? {
        val prefs = prefs(context)
        prefs.getString("fcmToken", null)?.takeIf { it.isNotBlank() }?.let { return it }
        if (!available(context)) return null
        return runCatching {
            suspendCancellableCoroutine<String?> { cont ->
                FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                    if (cont.isActive) cont.resume(if (task.isSuccessful) task.result else null)
                }
            }
        }.getOrNull()?.takeIf { it.isNotBlank() }?.also {
            prefs.edit().putString("fcmToken", it).apply()
        }
    }

    /** Register with whichever bridge address answers right now. */
    suspend fun register(context: Context) {
        if (!available(context)) return
        withContext(Dispatchers.IO) {
            val token = fcmToken(context) ?: return@withContext
            val client = BridgeFinder.locate(context) ?: return@withContext
            registerOn(context, client)
        }
    }

    /** Register over an already-connected client (no second discovery). */
    suspend fun registerOn(context: Context, client: BridgeClient) {
        if (!available(context)) return
        val token = fcmToken(context) ?: return
        runCatching { client.registerPush(token) }
            .onSuccess { ok ->
                if (!ok) return@onSuccess
                prefs(context).edit().putBoolean("pushRegistered", true).apply()
                // Google wakes the app now; nothing needs to poll in the
                // background, so the fallback watcher can go away.
                WatchService.stop(context)
            }
    }
}
