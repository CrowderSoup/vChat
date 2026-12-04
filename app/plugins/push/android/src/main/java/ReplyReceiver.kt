package com.crowdersoup.vchat.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput

/**
 * The notification's Reply and Mark as read buttons. Rust does the work
 * (PushBridge.reply encrypts and sends like any message), off the main
 * thread, with the app possibly closed.
 */
class ReplyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val chat = intent.getStringExtra(EXTRA_CHAT) ?: return
        val notificationId = intent.getIntExtra(EXTRA_NOTIFICATION, 0)
        val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(KEY_REPLY)?.toString()?.trim()
        val dataDir = context.applicationInfo.dataDir
        val pending = goAsync()
        Thread {
            try {
                PushBridge.ensureKeys()
                when (intent.action) {
                    ACTION_REPLY -> if (!text.isNullOrEmpty()) {
                        val sent = PushBridge.reply(dataDir, chat, text)
                        if (sent) {
                            PushBridge.markRead(dataDir, chat)
                            NotificationManagerCompat.from(context).cancel(notificationId)
                        } else {
                            Notifications.replyFailed(context, notificationId)
                        }
                    }
                    ACTION_READ -> {
                        PushBridge.markRead(dataDir, chat)
                        NotificationManagerCompat.from(context).cancel(notificationId)
                    }
                }
            } catch (e: Throwable) {
                Log.e("vChatPush", "reply failed", e)
            } finally {
                pending.finish()
            }
        }.start()
    }

    companion object {
        const val ACTION_REPLY = "com.crowdersoup.vchat.REPLY"
        const val ACTION_READ = "com.crowdersoup.vchat.MARK_READ"
        const val EXTRA_CHAT = "chat"
        const val EXTRA_NOTIFICATION = "notification"
        const val KEY_REPLY = "reply"
    }
}
