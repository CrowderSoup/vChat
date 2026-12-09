package com.crowdersoup.vchat.push

import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import java.io.File

/**
 * Saves a decrypted photo into the gallery (Pictures/vChat). Only when the
 * person asks ("Save to phone") or turned on a chat's "Save photos to phone":
 * once there, Google Photos may back it up unencrypted (plan decision 13).
 * MediaStore needs no storage permission on Android 10+; older phones would,
 * and vChat doesn't ask, so there this does nothing.
 */
object PhotoSaver {
    fun save(context: Context, path: String): Boolean {
        if (Build.VERSION.SDK_INT < 29) return false
        val file = File(path)
        if (!file.isFile) return false
        // A GIF is saved as a GIF (it plays in the gallery); the rest are JPEGs.
        val (mime, extension) = kind(file)
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, "vChat-${file.nameWithoutExtension}.$extension")
            put(MediaStore.Images.Media.MIME_TYPE, mime)
            put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/vChat")
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: return false
        return try {
            resolver.openOutputStream(uri)?.use { out -> file.inputStream().use { it.copyTo(out) } }
            values.clear()
            values.put(MediaStore.Images.Media.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
            true
        } catch (e: Exception) {
            resolver.delete(uri, null, null)
            false
        }
    }

    /** The picture's type and extension, from its first bytes. */
    private fun kind(file: File): Pair<String, String> {
        val head = ByteArray(12)
        val n = try {
            file.inputStream().use { it.read(head) }
        } catch (e: Exception) {
            0
        }
        fun at(i: Int, text: String) = n >= i + text.length && String(head, i, text.length, Charsets.ISO_8859_1) == text
        return when {
            at(0, "GIF8") -> Pair("image/gif", "gif")
            at(1, "PNG") -> Pair("image/png", "png")
            at(0, "RIFF") && at(8, "WEBP") -> Pair("image/webp", "webp")
            else -> Pair("image/jpeg", "jpg")
        }
    }
}
