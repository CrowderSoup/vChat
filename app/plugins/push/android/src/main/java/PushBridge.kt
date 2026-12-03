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

    /** Fetch what's waiting for this device; JSON [{"id","title","body"}]. */
    @JvmStatic
    external fun onWake(dataDir: String): String

    /** Tell the server about a new FCM token (if signed in). */
    @JvmStatic
    external fun onNewToken(dataDir: String, token: String)
}
