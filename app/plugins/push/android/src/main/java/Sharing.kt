package com.crowdersoup.vchat.push

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import androidx.core.content.IntentCompat
import androidx.core.content.pm.ShortcutManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

/**
 * Text and photos shared into vChat from another app (design screen 12).
 * The photos are copied into the app's cache, since the other app's
 * permission to read them lasts only as long as this activity; Rust hands
 * them to the window (shared_photo), which deletes each once read.
 */
object Sharing {
    private const val TAG = "vChatPush"
    private const val MAX_PHOTOS = 10
    private const val MAX_BYTES = 40L * 1024 * 1024
    private const val MAX_TEXT = 20_000

    @Volatile private var copying: Thread? = null
    @Volatile private var found: JSONObject? = null

    fun isShare(intent: Intent?): Boolean =
        intent?.action == Intent.ACTION_SEND || intent?.action == Intent.ACTION_SEND_MULTIPLE

    /** Start taking in a share; copying runs off the main thread. */
    fun receive(context: Context, intent: Intent) {
        // A chat picked in the share sheet's top row: its shortcut id is the chat id.
        val chat = intent.getStringExtra(ShortcutManagerCompat.EXTRA_SHORTCUT_ID) ?: ""
        val text = (intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() ?: "").take(MAX_TEXT)
        val uris = streams(intent)
        val type = intent.type ?: ""
        val app = context.applicationContext
        found = null
        val job = Thread {
            val files = JSONArray()
            for (path in copy(app, uris, type)) files.put(path)
            found = JSONObject().put("chat", chat).put("text", text).put("files", files)
        }
        copying = job
        job.start()
    }

    /** The last share, once (waits for its photos to be copied). */
    fun take(): JSONObject? {
        try {
            copying?.join(30_000)
        } catch (e: InterruptedException) {
        }
        val share = found
        found = null
        copying = null
        return share
    }

    private fun streams(intent: Intent): List<Uri> {
        val out = ArrayList<Uri>()
        if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
            IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let { out.addAll(it) }
        } else {
            IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let { out.add(it) }
        }
        if (out.isEmpty()) {
            intent.clipData?.let { clip ->
                for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let { out.add(it) }
            }
        }
        return out.take(MAX_PHOTOS)
    }

    /** Copy the shared images into cache/shared (emptied first). Only other
     *  apps' content: URIs, never file: or vChat's own, so a share can't
     *  pull out vChat's private files. */
    private fun copy(context: Context, uris: List<Uri>, shareType: String): List<String> {
        val dir = File(context.cacheDir, "shared")
        dir.mkdirs()
        dir.listFiles()?.forEach { it.delete() }
        val paths = ArrayList<String>()
        for ((i, uri) in uris.withIndex()) {
            try {
                if (uri.scheme != "content") continue
                if (uri.authority?.startsWith(context.packageName) == true) continue
                val type = context.contentResolver.getType(uri) ?: shareType
                if (!type.startsWith("image/")) continue
                val file = File(dir, "photo-$i-${System.currentTimeMillis()}")
                val input = context.contentResolver.openInputStream(uri) ?: continue
                var total = 0L
                var tooBig = false
                input.use { from ->
                    FileOutputStream(file).use { to ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val n = from.read(buffer)
                            if (n < 0) break
                            total += n
                            if (total > MAX_BYTES) {
                                tooBig = true
                                break
                            }
                            to.write(buffer, 0, n)
                        }
                    }
                }
                if (tooBig || total == 0L) file.delete() else paths.add(file.absolutePath)
            } catch (e: Exception) {
                Log.w(TAG, "couldn't copy a shared photo", e)
            }
        }
        return paths
    }
}
