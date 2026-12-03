package com.crowdersoup.vchat.push

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray

object Notifications {
    private const val CHANNEL = "messages"

    private fun channel(context: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = context.getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL) != null) return
        val channel = NotificationChannel(CHANNEL, "Messages", NotificationManager.IMPORTANCE_HIGH)
        channel.description = "New messages in vChat"
        // On the lock screen only the public version shows (see below).
        channel.lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
        manager.createNotificationChannel(channel)
    }

    /** Post each item of `json` ([{"id","title","body"}]). */
    @SuppressLint("MissingPermission")
    fun show(context: Context, json: String) {
        val items = try { JSONArray(json) } catch (e: Exception) { JSONArray() }
        if (items.length() == 0) return
        channel(context)
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return

        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
        val open = launch?.let {
            PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        for (i in 0 until items.length()) {
            val item = items.getJSONObject(i)
            // Lock-screen previews are off by default (plan decision 11): with
            // the phone locked, only "vChat · New message" shows.
            val public = NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_vchat)
                .setContentTitle("vChat")
                .setContentText("New message")
                .build()
            val notification = NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_vchat)
                .setColor(0xFF0F766E.toInt())
                .setContentTitle(item.optString("title", "vChat"))
                .setContentText(item.optString("body"))
                .setStyle(NotificationCompat.BigTextStyle().bigText(item.optString("body")))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(public)
                .setAutoCancel(true)
                .apply { if (open != null) setContentIntent(open) }
                .build()
            try {
                manager.notify(item.optInt("id", i), notification)
            } catch (e: SecurityException) {
                Log.w("vChatPush", "notification permission missing", e)
            }
        }
    }
}
