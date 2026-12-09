package com.crowdersoup.vchat.push

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONArray

/** What the app's Rust asks of Android: the FCM token and the permission. */
@InvokeArg
class SaveArgs {
    lateinit var path: String
}

@InvokeArg
class ChatArgs {
    lateinit var chat: String
    var name: String? = null
    var channel: Boolean = false
}

@TauriPlugin
class PushPlugin(private val activity: Activity) : Plugin(activity) {

    override fun load(webView: WebView) {
        super.load(webView)
        // Before Rust opens the vChat core, which signs with this key.
        PushBridge.ensureKeys()
        Notifications.cleanUp(activity)
        remember(activity.intent)
        // The WebView doesn't follow Android's font size on its own. Keep its
        // zoom at 100% (so it can never double up); the page asks for the
        // phone's scale instead (fontScale) and sizes text from it.
        webView.settings.textZoom = 100
        watchKeyboard(webView)
    }

    /** Android's font size setting, as a multiplier (1.0 = default). */
    @Command
    fun fontScale(invoke: Invoke) {
        val result = JSObject()
        result.put("scale", activity.resources.configuration.fontScale.toDouble())
        invoke.resolve(result)
    }

    // The app draws edge to edge, so the WebView isn't resized for the
    // keyboard and bottom sheets end up under it. Tell the page how tall the
    // keyboard is (--kb-native, CSS px); +layout.svelte turns it into --kb.
    private var lastKeyboard = -1f

    private fun watchKeyboard(webView: WebView) {
        val root = activity.window.decorView
        // Insets lag a layout pass behind (seen on Android 12: the keyboard's
        // height arrived one change late), so read them after layout
        // settles: on the next frame, and once more a moment later.
        val read = Runnable {
            val insets = ViewCompat.getRootWindowInsets(root) ?: return@Runnable
            val visible = insets.isVisible(WindowInsetsCompat.Type.ime())
            val ime = if (visible) insets.getInsets(WindowInsetsCompat.Type.ime()).bottom else 0
            val px = ime / root.resources.displayMetrics.density
            if (px != lastKeyboard) {
                lastKeyboard = px
                webView.evaluateJavascript(
                    "document.documentElement.style.setProperty('--kb-native','${px}px');" +
                        "window.dispatchEvent(new Event('vchat-keyboard'))",
                    null,
                )
            }
        }
        root.viewTreeObserver.addOnGlobalLayoutListener {
            root.post(read)
            root.postDelayed(read, 250)
        }
    }

    // A notification tapped, or a share, while the app was running.
    override fun onNewIntent(intent: Intent) {
        remember(intent)
    }

    private fun remember(intent: Intent?) {
        // Reopened from Recents: Android hands back the intent that first
        // started the task, an old share or notification tap. Not again.
        if (intent == null || (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return
        intent.getStringExtra(Notifications.EXTRA_OPEN_CHAT)?.let {
            openChat = it
            intent.removeExtra(Notifications.EXTRA_OPEN_CHAT)
        }
        if (Sharing.isShare(intent)) {
            Sharing.receive(activity, intent)
            // Taken: a recreated activity mustn't share it twice.
            intent.setAction(Intent.ACTION_MAIN)
        }
    }

    /** What another app shared into vChat, once: {chat, text, files}. */
    @Command
    fun takeShare(invoke: Invoke) {
        // Waits for the photos to finish copying, so not on the main thread.
        Thread {
            val share = Sharing.take()
            val result = JSObject()
            result.put("chat", share?.optString("chat") ?: "")
            result.put("text", share?.optString("text") ?: "")
            result.put("files", share?.optJSONArray("files") ?: JSONArray())
            result.put("skipped", share?.optInt("skipped") ?: 0)
            invoke.resolve(result)
        }.start()
    }

    /** Pictures a keyboard inserted (RichContent), once: {files}. */
    @Command
    fun takeReceived(invoke: Invoke) {
        val result = JSObject()
        result.put("files", JSONArray(RichContent.take()))
        invoke.resolve(result)
    }

    /** A chat was opened (read): clear its notification, refresh its shortcut. */
    @Command
    fun openedChat(invoke: Invoke) {
        val args = invoke.parseArgs(ChatArgs::class.java)
        Notifications.opened(activity, args.chat, args.name ?: "", args.channel)
        invoke.resolve(JSObject())
    }

    /** Signed out: drop every chat's notification and shortcut, and any
     *  shared photos still in the cache. */
    @Command
    fun forgetChats(invoke: Invoke) {
        Notifications.forgetAll(activity)
        Sharing.clear(activity)
        invoke.resolve(JSObject())
    }

    @Command
    fun saveImage(invoke: Invoke) {
        val path = invoke.parseArgs(SaveArgs::class.java).path
        if (PhotoSaver.save(activity, path)) invoke.resolve(JSObject()) else invoke.reject("couldn't save")
    }

    /** The chat a tapped notification asked to open, once. */
    @Command
    fun takeOpenChat(invoke: Invoke) {
        val result = JSObject()
        result.put("chat", openChat ?: "")
        openChat = null
        invoke.resolve(result)
    }

    companion object {
        @Volatile private var openChat: String? = null
    }

    @Command
    fun token(invoke: Invoke) {
        try {
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                if (task.isSuccessful && task.result != null) {
                    val result = JSObject()
                    result.put("token", task.result)
                    invoke.resolve(result)
                } else {
                    invoke.reject(task.exception?.message ?: "No FCM token")
                }
            }
        } catch (e: Exception) {
            invoke.reject(e.message ?: "FCM unavailable")
        }
    }

    @Command
    fun permission(invoke: Invoke) {
        val result = JSObject()
        result.put("granted", NotificationManagerCompat.from(activity).areNotificationsEnabled())
        invoke.resolve(result)
    }

    @Command
    fun requestPermission(invoke: Invoke) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 4711)
        }
        invoke.resolve(JSObject())
    }
}
