package com.clauderemote.app

import android.content.Context
import com.clauderemote.app.data.Session

/** What the widget and the tile show: the last session list any surface saw. */
data class BridgeSummary(
    val paired: Boolean,
    val connected: Boolean,
    val busy: Int,
    val live: Int,
    val machine: String?,
)

/**
 * A tiny summary of the bridge, shared by the home-screen widget and the
 * Quick Settings tile. The visible app and the background watcher write it
 * whenever a session list arrives; both surfaces read it without waking the
 * app — the widget even when the app process is gone. Only real changes are
 * written and announced, so a busy poll loop does not rebind the tile every
 * few seconds.
 */
object WidgetStatus {

    private const val FILE = "widget-status"

    fun publish(context: Context, connected: Boolean, sessions: List<Session>, machine: String?) {
        val busy = sessions.count { it.status == "busy" }
        val prefs = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
        val unchanged = prefs.contains("connected") &&
            prefs.getBoolean("connected", false) == connected &&
            prefs.getInt("busy", 0) == busy &&
            prefs.getInt("live", 0) == sessions.size &&
            prefs.getString("machine", null) == machine
        if (unchanged) return
        prefs.edit()
            .putBoolean("connected", connected)
            .putInt("busy", busy)
            .putInt("live", sessions.size)
            .putString("machine", machine)
            .putLong("at", System.currentTimeMillis())
            .apply()
        StatusWidgetProvider.refresh(context)
        StatusTileService.refresh(context)
    }

    fun read(context: Context): BridgeSummary {
        val prefs = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
        val app = context.getSharedPreferences("claude-remote", Context.MODE_PRIVATE)
        val paired = app.getString("token", null)?.isNotBlank() == true
        return BridgeSummary(
            paired = paired,
            connected = prefs.getBoolean("connected", false),
            busy = prefs.getInt("busy", 0),
            live = prefs.getInt("live", 0),
            machine = prefs.getString("machine", null)?.takeIf { it.isNotBlank() },
        )
    }
}
