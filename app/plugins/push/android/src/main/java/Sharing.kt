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
import java.util.concurrent.atomic.AtomicReference

/**
 * Text and photos shared into vChat from another app (design screen 12).
 * The photos are copied into the app's cache, since the other app's
 * permission to read them lasts only as long as this activity; Rust hands
 * them to the window (shared_photo), which deletes each once read. At most
 * 15 MB each and 25 MB in all; the rest are counted as skipped.
 */
object Sharing {
    private const val TAG = "vChatPush"
    private const val MAX_PHOTOS = 10
    // The window holds each photo in memory (base64) to send it.
    private const val MAX_BYTES = 15L * 1024 * 1024
    private const val MAX_TOTAL = 25L * 1024 * 1024
    private const val MAX_TEXT = 20_000

    @Volatile private var copying: Thread? = null
    // Taken once: the window asks on start and on coming to the front,
    // which can overlap.
    private val found = AtomicReference<JSONObject?>(null)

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
        found.set(null)
        val job = Thread {
            val files = JSONArray()
            val copied = copy(app, uris, type)
            for (path in copied) files.put(path)
            found.set(
                JSONObject().put("chat", chat).put("text", text).put("files", files)
                    .put("skipped", uris.size - copied.size),
            )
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
        return found.getAndSet(null)
    }

    /** Signed out: no shared photos left in the cache. */
    fun clear(context: Context) {
        found.set(null)
        File(context.cacheDir, "shared").listFiles()?.forEach { it.delete() }
        RichContent.clear(context)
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
        var room = MAX_TOTAL
        for ((i, uri) in uris.withIndex()) {
            try {
                val file = File(dir, "photo-$i-${System.currentTimeMillis()}")
                val total = copyImage(context, uri, shareType, file, minOf(MAX_BYTES, room))
                if (total > 0) {
                    room -= total
                    paths.add(file.absolutePath)
                }
            } catch (e: Exception) {
                Log.w(TAG, "couldn't copy a shared photo", e)
            }
        }
        return paths
    }

    /** Copy one image another app (or a keyboard) handed vChat into [file],
     *  as it is (a GIF stays a GIF). Only other apps' content: URIs, never
     *  file: or vChat's own, so nothing can pull out vChat's private files.
     *  Returns the bytes copied, or 0 (and no file) if it isn't an image,
     *  is over [limit] bytes, or can't be read. */
    fun copyImage(context: Context, uri: Uri, typeHint: String, file: File, limit: Long): Long {
        if (uri.scheme != "content") return 0
        val authority = uri.authority ?: return 0
        val owner = context.packageManager.resolveContentProvider(authority, 0)?.packageName
        if (owner == context.packageName) return 0
        val type = context.contentResolver.getType(uri) ?: typeHint
        if (!type.startsWith("image/")) return 0
        val input = context.contentResolver.openInputStream(uri) ?: return 0
        var total = 0L
        var tooBig = false
        try {
            input.use { from ->
                FileOutputStream(file).use { to ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val n = from.read(buffer)
                        if (n < 0) break
                        total += n
                        if (total > limit) {
                            tooBig = true
                            break
                        }
                        to.write(buffer, 0, n)
                    }
                }
            }
        } catch (e: Exception) {
            file.delete()
            throw e
        }
        if (tooBig || total == 0L) {
            file.delete()
            return 0
        }
        return total
    }
}
