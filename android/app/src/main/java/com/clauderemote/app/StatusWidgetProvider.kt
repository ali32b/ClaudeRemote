package com.clauderemote.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

/**
 * The "sessions at a glance" home-screen widget: connection state and the
 * working/live counts the bridge last reported. It reads the summary kept by
 * [WidgetStatus] at refresh time, so it never opens a socket itself; tapping
 * it opens the app. The launcher also refreshes it every 30 minutes.
 */
class StatusWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        appWidgetManager.updateAppWidget(appWidgetIds, buildViews(context))
    }

    companion object {

        fun refresh(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(
                ComponentName(context, StatusWidgetProvider::class.java)
            )
            if (ids.isEmpty()) return
            manager.updateAppWidget(ids, buildViews(context))
        }

        private fun buildViews(context: Context): RemoteViews {
            val summary = WidgetStatus.read(context)
            val views = RemoteViews(context.packageName, R.layout.widget_status)

            val state: String
            val stateColor: Int
            val detail: String
            when {
                !summary.paired -> {
                    state = "Not paired"
                    stateColor = context.getColor(R.color.amber)
                    detail = "Open to connect"
                }
                summary.connected && summary.busy > 0 -> {
                    state = "Live"
                    stateColor = context.getColor(R.color.mint)
                    detail = "${summary.busy} working · ${summary.live} live"
                }
                summary.connected -> {
                    state = "Live"
                    stateColor = context.getColor(R.color.mint)
                    detail = if (summary.live > 0) {
                        "${summary.live} live · idle"
                    } else {
                        "No live sessions"
                    }
                }
                else -> {
                    state = "Offline"
                    stateColor = context.getColor(R.color.text_lo)
                    detail = "Waiting for your bridge"
                }
            }

            views.setTextViewText(R.id.widget_state, state)
            views.setTextColor(R.id.widget_state, stateColor)
            views.setTextViewText(R.id.widget_detail, detail)
            views.setTextColor(
                R.id.widget_detail,
                context.getColor(if (summary.connected) R.color.accent else R.color.text_hi),
            )
            views.setTextViewText(
                R.id.widget_hint,
                summary.machine?.let { "$it · tap to open" }
                    ?: context.getString(R.string.widget_hint),
            )
            views.setOnClickPendingIntent(R.id.widget_root, openApp(context))
            return views
        }

        private fun openApp(context: Context): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
            return PendingIntent.getActivity(
                context,
                0,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}
