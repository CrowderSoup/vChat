package com.crowdersoup.vchat.push

import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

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
            PushBridge.onWake(applicationInfo.dataDir)
        } catch (e: Throwable) {
            Log.e(TAG, "wake failed", e)
            "[]"
        }
        Notifications.show(this, waiting)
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
