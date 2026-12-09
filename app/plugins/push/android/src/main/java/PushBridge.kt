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

    /** Sync; JSON {"notices": [Notice], "saves": [{"message","index"}]} (background.rs).
     *  `since`: JSON chat id → message id, where each notification still
     *  showing starts (Notifications.sinceJson). */
    @JvmStatic
    external fun onWake(dataDir: String, since: String): String

    /** A photo to save from onWake's "saves" ({message, index}): the
     *  decrypted file's path, downloaded if need be; "" if it can't be had. */
    @JvmStatic
    external fun photoFile(dataDir: String, message: String, index: Int): String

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

    /** Encrypt and send a reply from a notification. JSON {"sent": bool,
     *  "notice": Notice|null}: once the server has it, the conversation
     *  with the reply in it, starting at `since`. */
    @JvmStatic
    external fun reply(dataDir: String, chat: String, text: String, since: String): String

    /** Mark a chat read (from a notification). */
    @JvmStatic
    external fun markRead(dataDir: String, chat: String)

    /** Tell the server about a new FCM token (if signed in). */
    @JvmStatic
    external fun onNewToken(dataDir: String, token: String)
}
