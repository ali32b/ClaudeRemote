package com.clauderemote.app

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import org.json.JSONObject

/**
 * Initializes Firebase from a google-services.json that either ships in the
 * app's assets or was pasted into Settings.
 *
 * The Gradle google-services plugin is deliberately not used: the app must
 * build and run with no Firebase config at all, and on networks where Google
 * Maven is blocked its plugin marker may be unreachable. The same JSON file
 * still works — we read the values the plugin would have baked in and set
 * them up here. Without a config [available] stays false and the foreground
 * watcher remains in charge, exactly as before.
 *
 * A config saved from Settings lives in the app's private preferences and
 * wins over the bundled asset, so a published APK can carry no account data
 * and still get push once the owner brings their own file. Nothing is ever
 * uploaded; the file stays on the phone.
 */
object Push {

    private const val PREFS = "claude-remote"
    private const val PREF_JSON = "googleServicesJson"
    private const val PREF_TOKEN = "fcmToken"
    private const val PREF_REGISTERED = "pushRegistered"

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

    /** Project id of the active config, for display in Settings; null when push is off. */
    fun projectId(context: Context): String? =
        runCatching { readOptions(context)?.projectId }.getOrNull()

    /**
     * Validates and stores a google-services.json pasted or picked in
     * Settings. Returns the project id on success, null when the text is not
     * a config for this app. Takes effect immediately.
     */
    fun configure(context: Context, text: String): String? {
        val trimmed = text.trim()
        val options = runCatching { optionsFrom(context, trimmed) }.getOrNull() ?: return null
        prefs(context)
            .edit()
            .putString(PREF_JSON, trimmed)
            // A cached token belongs to whichever project was active before;
            // a fresh one is fetched on the next registration.
            .remove(PREF_TOKEN)
            .remove(PREF_REGISTERED)
            .apply()
        restart(context)
        return options.projectId
    }

    /**
     * Removes the config saved in Settings. A private build that bundles one
     * in its assets falls back to it; a public build turns push off and the
     * foreground watcher takes over.
     */
    fun forget(context: Context) {
        prefs(context)
            .edit()
            .remove(PREF_JSON)
            .remove(PREF_TOKEN)
            .remove(PREF_REGISTERED)
            .apply()
        restart(context)
    }

    /** Swap the default Firebase app for one built from the current sources. */
    private fun restart(context: Context) {
        runCatching { FirebaseApp.getInstance().delete() }
        attempted = false
        ensure(context)
    }

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun readOptions(context: Context): FirebaseOptions? {
        val saved = prefs(context).getString(PREF_JSON, null)
        if (!saved.isNullOrBlank()) {
            runCatching { optionsFrom(context, saved) }.getOrNull()?.let { return it }
        }
        val bundled = runCatching {
            context.assets.open(ASSET).bufferedReader().use { it.readText() }
        }.getOrNull() ?: return null
        return optionsFrom(context, bundled)
    }

    private fun optionsFrom(context: Context, text: String): FirebaseOptions? {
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
