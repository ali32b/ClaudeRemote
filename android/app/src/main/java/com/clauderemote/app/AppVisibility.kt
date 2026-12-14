package com.clauderemote.app

/**
 * Whether an activity of the app is currently started (visible to the user).
 *
 * The screen polls the bridge quickly while this is true; the background
 * watcher deliberately does no polling then, so the app never runs two poll
 * loops over the same bridge and the network stays quiet behind a visible UI.
 * In-process on purpose: if Android restarts the watcher service after the
 * process died there is no activity showing, and the default `false` is right.
 */
object AppVisibility {
    @Volatile
    var foreground: Boolean = false

    /**
     * The chat currently on screen, if any. A finish notification for this
     * session is redundant while its transcript is already being read, so the
     * push service stays quiet for exactly this one. Null on the session list
     * and whenever the app is in the background.
     */
    @Volatile
    var openSessionId: String? = null
}
