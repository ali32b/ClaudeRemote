package com.clauderemote.app.data

/** What a bridge calls itself, from the signed GET /api/ping. */
data class Meta(val name: String, val version: String?)

/**
 * A one-shot message for the phone screen about a pairing attempt. `failed`
 * pairs attempts are never errors of the user's own doing — an expired code
 * and an unreachable bridge look the same on a scan — so the copy keeps both
 * doors open (rescan, or enter the token by hand).
 */
data class PairNotice(val text: String, val failed: Boolean)
