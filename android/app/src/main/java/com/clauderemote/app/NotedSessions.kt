package com.clauderemote.app

import android.content.Context

/**
 * Session ids whose "finished" notification has not been opened yet.
 *
 * The background watcher and the FCM service both post through
 * [Notifications.finished]; marking there means the session list can show a
 * static bell after the app is opened, without any polling or animation. The
 * set is tiny (one string per unread session) and lives in the same
 * SharedPreferences file as the pairing and notification switches.
 */
object NotedSessions {

    const val KEY = "notedSessions"
    private const val PREFS = "claude-remote"

    fun all(context: Context): Set<String> =
        prefs(context).getStringSet(KEY, emptySet())?.toSet().orEmpty()

    @Synchronized
    fun mark(context: Context, sessionId: String) {
        if (sessionId.isBlank()) return
        update(context) { it + sessionId }
    }

    @Synchronized
    fun clear(context: Context, sessionId: String) {
        update(context) { it - sessionId }
    }

    /** Drops notes for sessions the bridge no longer lists. */
    @Synchronized
    fun retain(context: Context, live: Set<String>) {
        val current = all(context)
        val stale = current - live
        if (stale.isEmpty()) return
        prefs(context).edit().putStringSet(KEY, current - stale).apply()
    }

    private fun update(context: Context, block: (Set<String>) -> Set<String>) {
        val current = all(context)
        val next = block(current)
        if (next == current) return
        prefs(context).edit().putStringSet(KEY, next).apply()
    }

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
