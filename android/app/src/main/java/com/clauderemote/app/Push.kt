package com.clauderemote.app

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import org.json.JSONObject

/**
 * Initializes Firebase from a bundled google-services.json.
 *
 * The Gradle google-services plugin is deliberately not used: the app must
 * build and run with no Firebase config at all, and on networks where Google
 * Maven is blocked its plugin marker may be unreachable. The same JSON file
 * still works — we read the values the plugin would have baked in and set
 * them up here. Without the file [available] stays false and the foreground
 * watcher remains in charge, exactly as before.
 */
object Push {

    @Volatile
    private var attempted = false

    /** Idempotent; called from Application.onCreate and before registration. */
    fun ensure(context: Context) {
        if (attempted) return
        attempted = true
        if (runCatching { FirebaseApp.getApps(context).isNotEmpty() }.getOrDefault(false)) return
        val options = runCatching { readOptions(context) }.getOrNull() ?: return
        runCatching { FirebaseApp.initializeApp(context, options) }
    }

    fun available(context: Context): Boolean {
        ensure(context)
        return runCatching { FirebaseApp.getApps(context).isNotEmpty() }.getOrDefault(false)
    }

    private fun readOptions(context: Context): FirebaseOptions? {
        val text = context.assets.open(ASSET).bufferedReader().use { it.readText() }
        val root = JSONObject(text)
        val projectInfo = root.optJSONObject("project_info") ?: return null
        val client = root.optJSONArray("client")?.optJSONObject(0) ?: return null
        val clientInfo = client.optJSONObject("client_info") ?: return null
        val packageName = clientInfo.optJSONObject("android_client_info")?.optString("package_name")
        if (packageName != context.packageName) return null
        val appId = clientInfo.optString("mobilesdk_app_id")
        val projectId = projectInfo.optString("project_id")
        val senderId = projectInfo.optString("project_number")
        if (appId.isBlank() || projectId.isBlank() || senderId.isBlank()) return null
        val apiKey = client.optJSONArray("api_key")?.optJSONObject(0)
            ?.optString("current_key").orEmpty()

        val builder = FirebaseOptions.Builder()
            .setApplicationId(appId)
            .setProjectId(projectId)
            .setGcmSenderId(senderId)
        if (apiKey.isNotBlank()) builder.setApiKey(apiKey)
        return builder.build()
    }

    private const val ASSET = "google-services.json"
}
