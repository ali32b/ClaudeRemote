package com.clauderemote.app.data

import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * One computer running the bridge. The app can hold several; exactly one is
 * active, and the older single-machine keys (`token`, `duckName`, `lanUrls`)
 * are kept in step with it so the watcher, the finder, push and the widget
 * keep reading the same preferences they always did.
 */
data class Machine(
    val id: String,
    val name: String,
    val token: String,
    val duckName: String,
    val lanUrls: List<String>,
    /** The last address that answered: a LAN URL or the tunnel. */
    val origin: String?,
    /**
     * The newest tunnel URL seen in a rendezvous record, even while the phone
     * was at home on the LAN. Away from home this is tried first, so a tunnel
     * that has not changed needs no DNS or ntfy lookup to reconnect.
     */
    val tunnelUrl: String? = null,
)

object Machines {

    private const val KEY = "machines"
    private const val ACTIVE_KEY = "activeMachine"

    /**
     * Loads the machines list, migrating the first single-computer install
     * once. An explicitly saved empty list stays empty — removing every
     * computer must not resurrect it from the legacy keys on next launch.
     */
    fun load(prefs: SharedPreferences): List<Machine> {
        if (prefs.contains(KEY)) return parse(prefs.getString(KEY, null))
        val token = prefs.getString("token", null)?.trim().orEmpty()
        if (token.isBlank()) return emptyList()
        val legacyName = prefs.getString("machineName", null)?.trim()
        val machine = Machine(
            id = UUID.randomUUID().toString(),
            name = legacyName?.takeIf { it.isNotBlank() } ?: "My computer",
            token = token,
            duckName = prefs.getString("duckName", null).orEmpty(),
            lanUrls = parseLan(prefs),
            origin = null,
        )
        save(prefs, listOf(machine))
        prefs.edit().putString(ACTIVE_KEY, machine.id).apply()
        return listOf(machine)
    }

    fun save(prefs: SharedPreferences, machines: List<Machine>) {
        val array = JSONArray()
        for (machine in machines) {
            array.put(
                JSONObject().apply {
                    put("id", machine.id)
                    put("name", machine.name)
                    put("token", machine.token)
                    put("duckName", machine.duckName)
                    put("origin", machine.origin ?: "")
                    put("tunnel", machine.tunnelUrl ?: "")
                    put("lan", JSONArray(machine.lanUrls))
                }
            )
        }
        prefs.edit().putString(KEY, array.toString()).apply()
    }

    fun activeId(prefs: SharedPreferences, machines: List<Machine>): String? {
        val stored = prefs.getString(ACTIVE_KEY, null)
        return machines.firstOrNull { it.id == stored }?.id ?: machines.firstOrNull()?.id
    }

    fun setActive(prefs: SharedPreferences, id: String?) {
        prefs.edit().putString(ACTIVE_KEY, id ?: "").apply()
    }

    /**
     * Mirrors the active machine into the original keys. With no machine they
     * are removed, so the watcher sees "unpaired" and stops instead of
     * talking to a removed computer.
     */
    fun mirror(prefs: SharedPreferences, machine: Machine?) {
        val edit = prefs.edit()
        if (machine == null) {
            edit.remove("token").remove("duckName").remove("lanUrls")
        } else {
            edit.putString("token", machine.token)
            edit.putString("duckName", machine.duckName)
            edit.putString("lanUrls", JSONArray(machine.lanUrls).toString())
        }
        edit.apply()
    }

    private fun parse(raw: String?): List<Machine> {
        if (raw.isNullOrBlank()) return emptyList()
        val array = runCatching { JSONArray(raw) }.getOrNull() ?: return emptyList()
        return buildList {
            for (i in 0 until array.length()) {
                val o = array.optJSONObject(i) ?: continue
                val token = o.optString("token").trim()
                if (token.isBlank()) continue
                val lan = o.optJSONArray("lan")
                val lanUrls = buildList {
                    if (lan != null) {
                        for (j in 0 until lan.length()) {
                            val url = lan.optString(j)
                            if (Discovery.isLanUrl(url)) add(url)
                        }
                    }
                }
                add(
                    Machine(
                        id = o.optString("id").ifBlank { UUID.randomUUID().toString() },
                        name = o.optString("name").ifBlank { "My computer" },
                        token = token,
                        duckName = o.optString("duckName"),
                        lanUrls = lanUrls,
                        origin = o.optString("origin").ifBlank { null },
                        tunnelUrl = o.optString("tunnel").ifBlank { null }
                            ?.takeIf { Discovery.isTunnelUrl(it) },
                    )
                )
            }
        }
    }

    private fun parseLan(prefs: SharedPreferences): List<String> {
        val stored = prefs.getString("lanUrls", null)
        val parsed = runCatching {
            val array = JSONArray(stored ?: return@runCatching emptyList<String>())
            (0 until array.length()).map { array.optString(it) }
        }.getOrNull().orEmpty().filter { Discovery.isLanUrl(it) }
        if (parsed.isNotEmpty()) return parsed
        // Migration from the first app version, which stored a single URL.
        val legacy = prefs.getString("url", null)?.trim()
        return if (legacy != null && Discovery.isLanUrl(legacy)) listOf(legacy) else emptyList()
    }
}
