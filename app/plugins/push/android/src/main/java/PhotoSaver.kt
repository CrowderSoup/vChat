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
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, "vChat-${file.nameWithoutExtension}.jpg")
            put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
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
}
