package com.clauderemote.app

import android.app.Application

/**
 * One process entry point, so a push that wakes the app finds Firebase ready
 * before Play Services hands the message to [PushService].
 */
class ClaudeRemoteApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Push.ensure(this)
    }
}
