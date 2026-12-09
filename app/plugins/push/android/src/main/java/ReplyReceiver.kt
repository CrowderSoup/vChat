package com.crowdersoup.vchat.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.RemoteInput
import org.json.JSONObject

/**
 * The notification's Reply and Mark as read buttons, and swiping it away.
 * Rust does the work (PushBridge.reply encrypts and sends like any message),
 * off the main thread, with the app possibly closed.
 */
class ReplyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val chat = intent.getStringExtra(EXTRA_CHAT) ?: return
        if (intent.action == ACTION_DISMISS) {
            Notifications.dismissed(context, chat)
            return
        }
        val notificationId = intent.getIntExtra(EXTRA_NOTIFICATION, 0)
        val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(KEY_REPLY)?.toString()?.trim()
        val dataDir = context.applicationInfo.dataDir
        val pending = goAsync()
        Thread {
            try {
                PushBridge.ensureKeys()
                when (intent.action) {
                    ACTION_REPLY -> if (!text.isNullOrEmpty()) {
                        val result = JSONObject(PushBridge.reply(dataDir, chat, text, Notifications.since(context, chat)))
                        if (result.optBoolean("sent")) {
                            PushBridge.markRead(dataDir, chat)
                            // Keep the conversation up with your reply in it
                            // (design screen 10); opening the chat clears it.
                            Notifications.replied(context, chat, result.optJSONObject("notice"))
                        } else {
                            Notifications.replyFailed(context, notificationId)
                        }
                    }
                    ACTION_READ -> {
                        PushBridge.markRead(dataDir, chat)
                        Notifications.read(context, chat)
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
        const val ACTION_DISMISS = "com.crowdersoup.vchat.DISMISSED"
        const val EXTRA_CHAT = "chat"
        const val EXTRA_NOTIFICATION = "notification"
        const val KEY_REPLY = "reply"
    }
}
