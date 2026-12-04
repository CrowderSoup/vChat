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
import androidx.core.app.RemoteInput
import android.content.Intent
import org.json.JSONArray

object Notifications {
    private const val CHANNEL = "messages"
    const val EXTRA_OPEN_CHAT = "vchat_open_chat"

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

    private fun broadcast(context: Context, action: String, chat: String, id: Int, mutable: Boolean): PendingIntent {
        val intent = Intent(context, ReplyReceiver::class.java)
            .setAction(action)
            .putExtra(ReplyReceiver.EXTRA_CHAT, chat)
            .putExtra(ReplyReceiver.EXTRA_NOTIFICATION, id)
        // RemoteInput fills in the reply, so the Reply intent must be mutable.
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (mutable && Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getBroadcast(context, (action + id).hashCode(), intent, flags)
    }

    private fun replyAction(context: Context, chat: String, id: Int): NotificationCompat.Action {
        val input = RemoteInput.Builder(ReplyReceiver.KEY_REPLY).setLabel("Reply").build()
        return NotificationCompat.Action.Builder(0, "Reply", broadcast(context, ReplyReceiver.ACTION_REPLY, chat, id, mutable = true))
            .addRemoteInput(input)
            .setAllowGeneratedReplies(false)
            .build()
    }

    /** The reply didn't go out (offline): say so on the notification. */
    @SuppressLint("MissingPermission")
    fun replyFailed(context: Context, id: Int) {
        val manager = NotificationManagerCompat.from(context)
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vchat)
            .setContentTitle("vChat")
            .setContentText("Your reply will send when you're back online.")
            .setAutoCancel(true)
            .build()
        try { manager.notify(id, notification) } catch (e: SecurityException) {}
    }

    /** Post each item of `json` ([{"id","title","body","chat"}]). */
    @SuppressLint("MissingPermission")
    fun show(context: Context, json: String) {
        val items = try { JSONArray(json) } catch (e: Exception) { JSONArray() }
        if (items.length() == 0) return
        channel(context)
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return

        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
        for (i in 0 until items.length()) {
            val item = items.getJSONObject(i)
            // Lock-screen previews are off by default (plan decision 11): with
            // the phone locked, only "vChat · New message" shows.
            val public = NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_vchat)
                .setContentTitle("vChat")
                .setContentText("New message")
                .build()
            val chat = item.optString("chat")
            val id = item.optInt("id", i)
            // Tapping it opens this chat (PushPlugin.takeOpenChat).
            val open = launch?.let {
                val intent = Intent(it).putExtra(EXTRA_OPEN_CHAT, chat)
                PendingIntent.getActivity(context, id, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            }
            val builder = NotificationCompat.Builder(context, CHANNEL)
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
            if (chat.isNotEmpty()) {
                builder.addAction(replyAction(context, chat, id))
                builder.addAction(
                    NotificationCompat.Action.Builder(0, "Mark as read", broadcast(context, ReplyReceiver.ACTION_READ, chat, id, mutable = false)).build()
                )
            }
            val notification = builder.build()
            try {
                manager.notify(id, notification)
            } catch (e: SecurityException) {
                Log.w("vChatPush", "notification permission missing", e)
            }
        }
    }
}
