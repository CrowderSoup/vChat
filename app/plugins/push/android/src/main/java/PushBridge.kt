package com.crowdersoup.vchat.push

/**
 * Into the app's Rust (app/src-tauri/src/android_push.rs), from the
 * messaging service: works with no window open, since it only needs the
 * library and the app's data directory.
 */
object PushBridge {
    init {
        System.loadLibrary("vchat_app_lib")
    }

    /** Sync; JSON {"notices": [{"id","title","body","chat"}], "saves": [path]}. */
    @JvmStatic
    external fun onWake(dataDir: String): String

    /** Give Rust the Keystore signing key (DeviceKeys). Idempotent. */
    @JvmStatic
    external fun registerKeys(keys: DeviceKeys)

    @Volatile private var registered = false

    /** Register DeviceKeys once per process. */
    @JvmStatic
    fun ensureKeys() {
        if (!registered) {
            registerKeys(DeviceKeys())
            registered = true
        }
    }

    /** Encrypt and send a reply from a notification. True once the server has it. */
    @JvmStatic
    external fun reply(dataDir: String, chat: String, text: String): Boolean

    /** Mark a chat read (from a notification). */
    @JvmStatic
    external fun markRead(dataDir: String, chat: String)

    /** Tell the server about a new FCM token (if signed in). */
    @JvmStatic
    external fun onNewToken(dataDir: String, token: String)
}
