package com.crowdersoup.vchat.push

import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

/**
 * FCM delivers here even when vChat is closed. A push only ever says "wake"
 * (no content, plan decision 3): Rust fetches what's waiting over its own
 * connection, and this posts it.
 */
class VchatMessagingService : FirebaseMessagingService() {

    override fun onMessageReceived(message: RemoteMessage) {
        if (message.data["t"] != "wake") return
        val waiting = try {
            PushBridge.ensureKeys()
            JSONObject(PushBridge.onWake(applicationInfo.dataDir, Notifications.sinceJson(this)))
        } catch (e: Throwable) {
            Log.e(TAG, "wake failed", e)
            JSONObject()
        }
        Notifications.show(this, waiting.optJSONArray("notices")?.toString() ?: "[]")
        // After the notifications are up: saving can mean downloading.
        waiting.optJSONArray("saves")?.let { saves ->
            for (i in 0 until saves.length()) {
                val save = saves.optJSONObject(i) ?: continue
                val path = try {
                    PushBridge.photoFile(applicationInfo.dataDir, save.optString("message"), save.optInt("index"))
                } catch (e: Throwable) {
                    Log.e(TAG, "photo for saving failed", e)
                    ""
                }
                if (path.isNotEmpty()) PhotoSaver.save(this, path)
            }
        }
    }

    override fun onNewToken(token: String) {
        try {
            PushBridge.onNewToken(applicationInfo.dataDir, token)
        } catch (e: Throwable) {
            Log.e(TAG, "token upload failed", e)
        }
    }

    companion object {
        private const val TAG = "vChatPush"
    }
}
