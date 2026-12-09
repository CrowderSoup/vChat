package com.crowdersoup.vchat.actions

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.provider.CalendarContract
import android.util.Log
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.mlkit.common.model.DownloadConditions
import com.google.mlkit.nl.entityextraction.DateTimeEntity
import com.google.mlkit.nl.entityextraction.Entity
import com.google.mlkit.nl.entityextraction.EntityExtraction
import com.google.mlkit.nl.entityextraction.EntityExtractionParams
import com.google.mlkit.nl.entityextraction.EntityExtractor
import com.google.mlkit.nl.entityextraction.EntityExtractorOptions
import java.util.TimeZone

@InvokeArg
class ExtractArgs {
    var text: String = ""
    var referenceTimeMs: Long = 0
}

@InvokeArg
class CalendarArgs {
    var title: String = ""
    var beginMs: Long? = null
    var endMs: Long? = null
    var allDay: Boolean = false
    var location: String? = null
    var description: String? = null
}

@InvokeArg
class MapArgs {
    var address: String = ""
}

/**
 * Suggested actions (design screens 13 and 16). Only the app's Rust calls
 * these. Text is read on the phone by ML Kit's offline model; it never leaves
 * the phone. Calendar and Maps are Android's own screens: nothing is saved
 * until the person saves it there.
 */
@TauriPlugin
class ActionsPlugin(private val activity: Activity) : Plugin(activity) {

    // ML Kit is touched only when a message is first checked (Suggest actions
    // on), never at launch, and every call is guarded with Throwable: a
    // missing native library (UnsatisfiedLinkError, NoClassDefFoundError)
    // must turn suggestions off, not crash vChat.
    private var client: EntityExtractor? = null

    private fun extractor(): EntityExtractor? {
        if (broken) return null
        client?.let { return it }
        return try {
            EntityExtraction.getClient(EntityExtractorOptions.Builder(EntityExtractorOptions.ENGLISH).build())
                .also { client = it }
        } catch (t: Throwable) {
            Log.w(TAG, "entity extraction unavailable", t)
            broken = true
            null
        }
    }

    /** Fetch the English model once, on Wi-Fi (or another unmetered
     * network) only; until then there are simply no suggestions. */
    private fun prepare(extractor: EntityExtractor) {
        if (ready || downloading) return
        downloading = true
        try {
            extractor.downloadModelIfNeeded(DownloadConditions.Builder().requireWifi().build())
                .addOnSuccessListener {
                    ready = true
                    downloading = false
                }
                .addOnFailureListener { e ->
                    Log.w(TAG, "entity model download failed", e)
                    downloading = false
                }
        } catch (t: Throwable) {
            Log.w(TAG, "entity model unavailable", t)
            downloading = false
        }
    }

    private fun answer(invoke: Invoke, entities: JSArray, isReady: Boolean) {
        val result = JSObject()
        result.put("entities", entities)
        result.put("ready", isReady)
        invoke.resolve(result)
    }

    /** Dates, addresses, phone numbers… in a message. While the model is
     * still downloading: nothing, and ready=false so the page asks again.
     * Any failure: nothing. */
    @Command
    fun extract(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(ExtractArgs::class.java)
            val extractor = extractor()
            if (extractor == null) {
                // Broken for good on this phone: don't ask again.
                answer(invoke, JSArray(), true)
                return
            }
            if (!ready) {
                prepare(extractor)
                answer(invoke, JSArray(), false)
                return
            }
            val reference = if (args.referenceTimeMs > 0) args.referenceTimeMs else System.currentTimeMillis()
            val params = EntityExtractionParams.Builder(args.text)
                .setReferenceTime(reference)
                .setReferenceTimeZone(TimeZone.getDefault())
                .build()
            extractor.annotate(params)
                .addOnSuccessListener { annotations ->
                    val out = JSArray()
                    try {
                        for (found in annotations) {
                            for (entity in found.entities) {
                                val item = JSObject()
                                item.put("type", typeName(entity.type))
                                item.put("start", found.start)
                                item.put("end", found.end)
                                item.put("text", found.annotatedText)
                                if (entity.type == Entity.TYPE_DATE_TIME) {
                                    val dateTime = entity.asDateTimeEntity()
                                    if (dateTime != null) {
                                        item.put("datetime_ms", dateTime.timestampMillis)
                                        item.put("granularity", granularityName(dateTime.dateTimeGranularity))
                                    }
                                }
                                out.put(item)
                            }
                        }
                    } catch (t: Throwable) {
                        Log.w(TAG, "entity extraction failed", t)
                        answer(invoke, JSArray(), false)
                        return@addOnSuccessListener
                    }
                    answer(invoke, out, true)
                }
                .addOnFailureListener { e ->
                    Log.w(TAG, "entity extraction failed", e)
                    answer(invoke, JSArray(), false)
                }
        } catch (t: Throwable) {
            Log.w(TAG, "entity extraction failed", t)
            answer(invoke, JSArray(), false)
        }
    }

    /** Android's own new-event screen, filled in. */
    @Command
    fun openCalendar(invoke: Invoke) {
        val args = invoke.parseArgs(CalendarArgs::class.java)
        val intent = Intent(Intent.ACTION_INSERT)
            .setData(CalendarContract.Events.CONTENT_URI)
            .putExtra(CalendarContract.Events.TITLE, args.title)
        args.beginMs?.let { intent.putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, it) }
        args.endMs?.let { intent.putExtra(CalendarContract.EXTRA_EVENT_END_TIME, it) }
        if (args.allDay) intent.putExtra(CalendarContract.EXTRA_EVENT_ALL_DAY, true)
        args.location?.let { intent.putExtra(CalendarContract.Events.EVENT_LOCATION, it) }
        args.description?.let { intent.putExtra(CalendarContract.Events.DESCRIPTION, it) }
        try {
            activity.startActivity(intent)
            invoke.resolve(JSObject())
        } catch (e: ActivityNotFoundException) {
            invoke.reject("No calendar app")
        }
    }

    /** The address in Maps (or whatever handles geo:), else in the browser. */
    @Command
    fun openMap(invoke: Invoke) {
        val address = invoke.parseArgs(MapArgs::class.java).address
        val geo = Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=" + Uri.encode(address)))
        try {
            activity.startActivity(geo)
            invoke.resolve(JSObject())
            return
        } catch (e: ActivityNotFoundException) {
            // No maps app: the web instead.
        }
        val web = Intent(
            Intent.ACTION_VIEW,
            Uri.parse("https://www.google.com/maps/search/?api=1&query=" + Uri.encode(address)),
        )
        try {
            activity.startActivity(web)
            invoke.resolve(JSObject())
        } catch (e: ActivityNotFoundException) {
            invoke.reject("No maps app")
        }
    }

    private fun typeName(type: Int): String = when (type) {
        Entity.TYPE_DATE_TIME -> "datetime"
        Entity.TYPE_ADDRESS -> "address"
        Entity.TYPE_PHONE -> "phone"
        Entity.TYPE_TRACKING_NUMBER -> "tracking"
        Entity.TYPE_EMAIL -> "email"
        Entity.TYPE_URL -> "url"
        Entity.TYPE_FLIGHT_NUMBER -> "flight"
        Entity.TYPE_MONEY -> "money"
        else -> "other"
    }

    private fun granularityName(granularity: Int): String = when (granularity) {
        DateTimeEntity.GRANULARITY_YEAR -> "year"
        DateTimeEntity.GRANULARITY_MONTH -> "month"
        DateTimeEntity.GRANULARITY_WEEK -> "week"
        DateTimeEntity.GRANULARITY_DAY -> "day"
        DateTimeEntity.GRANULARITY_HOUR -> "hour"
        DateTimeEntity.GRANULARITY_MINUTE -> "minute"
        DateTimeEntity.GRANULARITY_SECOND -> "second"
        else -> "unknown"
    }

    companion object {
        private const val TAG = "vChat"
        @Volatile private var ready = false
        @Volatile private var downloading = false
        @Volatile private var broken = false
    }
}
