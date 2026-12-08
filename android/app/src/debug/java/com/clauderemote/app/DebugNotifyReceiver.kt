package com.clauderemote.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Debug builds only (see src/debug/AndroidManifest.xml). Posts the same
 * finished notification a real session finish would, so the quick-reply flow
 * can be tested with adb:
 *
 *   adb shell am broadcast -a com.clauderemote.app.DEBUG_NOTIFY \
 *       --es sessionId debug-1 --es name "Test session"
 */
class DebugNotifyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        Notifications.finished(
            context,
            intent.getStringExtra("sessionId") ?: "debug-session",
            intent.getStringExtra("name") ?: "Test session",
        )
    }
}
