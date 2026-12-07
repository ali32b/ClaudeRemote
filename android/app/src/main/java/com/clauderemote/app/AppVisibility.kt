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
}
