package com.crowdersoup.vchat.push

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * One notification per chat, like a texting app (design screen 10): the
 * chat's conversation in a MessagingStyle, with a long-lived shortcut per
 * chat so it sits in Android's Conversations section and the share sheet.
 * Rust supplies the lines from the encrypted database each time; all this
 * keeps is, per chat with a notification up, the id of the message it
 * starts at (no content), so the next post continues the same conversation.
 */
object Notifications {
    private const val TAG = "vChatPush"
    private const val CHANNEL = "messages"
    private const val GROUP = "vchat_chats"
    // Chat ids are positive hashes and test notices small positive numbers.
    private const val SUMMARY_ID = -7
    private const val PREFS = "vchat_notified"
    // An earlier build kept message text here; it must not linger.
    private const val OLD_PREFS = "vchat_conversations"
    @Volatile private var cleaned = false
    const val EXTRA_OPEN_CHAT = "vchat_open_chat"
    // Matches res/xml/vchat_shortcuts.xml: chats offered in the share sheet.
    const val SHARE_CATEGORY = "com.crowdersoup.vchat.SHARE_TARGET"

    private val TEAL = 0xFF0F766E.toInt()
    private val TEAL_SOFT = 0xFFDDECE9.toInt()
    private val PLUM = 0xFF7C4D8B.toInt()
    private val PLUM_SOFT = 0xFFF0E6F3.toInt()

    private fun channel(context: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = context.getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL) != null) return
        val channel = NotificationChannel(CHANNEL, "Messages", NotificationManager.IMPORTANCE_HIGH)
        channel.description = "New messages in vChat"
        // On the lock screen only the public version shows (see below).
        channel.lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
        manager.createNotificationChannel(channel)
    }

    /** A chat's notification id: the same hash as background.rs's notice_id. */
    fun idFor(chat: String): Int {
        var hash = 0x811C9DC5L.toInt()
        for (b in chat.toByteArray(Charsets.UTF_8)) {
            hash = (hash xor (b.toInt() and 0xff)) * 16777619
        }
        return hash and 0x7fffffff
    }

    // Lock-screen previews are off by default (plan decision 11): with the
    // phone locked, only "vChat · New message" shows.
    private fun lockScreen(context: Context) = NotificationCompat.Builder(context, CHANNEL)
        .setSmallIcon(R.drawable.ic_stat_vchat)
        .setContentTitle("vChat")
        .setContentText("New message")
        .build()

    private fun broadcast(context: Context, action: String, chat: String, id: Int, mutable: Boolean): PendingIntent {
        val intent = Intent(context, ReplyReceiver::class.java)
            .setAction(action)
            .putExtra(ReplyReceiver.EXTRA_CHAT, chat)
            .putExtra(ReplyReceiver.EXTRA_NOTIFICATION, id)
        // RemoteInput fills in the reply, so the Reply intent must be mutable.
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (mutable && Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getBroadcast(context, (action + id).hashCode(), intent, flags)
    }

    private fun replyAction(context: Context, chat: String, id: Int): NotificationCompat.Action {
        val input = RemoteInput.Builder(ReplyReceiver.KEY_REPLY).setLabel("Reply").build()
        return NotificationCompat.Action.Builder(0, "Reply", broadcast(context, ReplyReceiver.ACTION_REPLY, chat, id, mutable = true))
            .addRemoteInput(input)
            .setAllowGeneratedReplies(false)
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
            .setShowsUserInterface(false)
            // Android 12+: unlock first, so nobody holding a locked phone
            // can answer as you (design screen 11). Older phones: as before.
            .setAuthenticationRequired(true)
            .build()
    }

    private fun readAction(context: Context, chat: String, id: Int): NotificationCompat.Action =
        NotificationCompat.Action.Builder(0, "Mark as read", broadcast(context, ReplyReceiver.ACTION_READ, chat, id, mutable = false))
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
            .setShowsUserInterface(false)
            .build()

    /** Opens vChat at `chat` (PushPlugin.takeOpenChat). */
    private fun openIntent(context: Context, chat: String): Intent? =
        context.packageManager.getLaunchIntentForPackage(context.packageName)?.let {
            Intent(it).putExtra(EXTRA_OPEN_CHAT, chat)
        }

    /** A round face with an initial (a person, plum) or "#" (a channel, teal).
     *  `adaptive`: a full square for launcher shortcuts, which mask it
     *  themselves, with the letter inside the safe zone. */
    private fun face(label: String, channel: Boolean, adaptive: Boolean): IconCompat {
        val size = if (adaptive) 216 else 128
        val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val background = Paint(Paint.ANTI_ALIAS_FLAG)
        background.color = if (channel) TEAL_SOFT else PLUM_SOFT
        if (adaptive) canvas.drawColor(background.color) else canvas.drawCircle(size / 2f, size / 2f, size / 2f, background)
        val ink = Paint(Paint.ANTI_ALIAS_FLAG)
        ink.color = if (channel) TEAL else PLUM
        ink.textAlign = Paint.Align.CENTER
        ink.typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
        ink.textSize = size * (if (adaptive) 0.3f else 0.5f)
        val baseline = size / 2f - (ink.descent() + ink.ascent()) / 2f
        canvas.drawText(label, size / 2f, baseline, ink)
        return if (adaptive) IconCompat.createWithAdaptiveBitmap(bitmap) else IconCompat.createWithBitmap(bitmap)
    }

    private fun initial(name: String): String {
        val trimmed = name.trim().trimStart('@', '#')
        if (trimmed.isEmpty()) return "?"
        return String(Character.toChars(trimmed.codePointAt(0))).uppercase()
    }

    private fun person(name: String): Person =
        Person.Builder().setName(name).setKey(name).setIcon(face(initial(name), channel = false, adaptive = false)).build()

    /** The chat's long-lived shortcut: what puts it in Conversations and the
     *  share sheet's top row. Pushing it again also tells Android it's in use. */
    private fun shortcut(context: Context, chat: String, name: String, channel: Boolean) {
        val intent = openIntent(context, chat) ?: return
        val title = if (channel) "#$name" else name
        val builder = ShortcutInfoCompat.Builder(context, chat)
            .setShortLabel(title)
            .setLongLived(true)
            .setIcon(face(if (channel) "#" else initial(name), channel, adaptive = true))
            .setIntent(intent)
            .setCategories(setOf(SHARE_CATEGORY))
        if (!channel) builder.setPerson(person(name))
        try {
            ShortcutManagerCompat.pushDynamicShortcut(context, builder.build())
        } catch (e: Exception) {
            Log.w(TAG, "couldn't add the chat's shortcut", e)
        }
    }

    // --- where each showing notification starts (ids only) ---------------

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Delete what an earlier build stored (message text). Once per process. */
    fun cleanUp(context: Context) {
        if (cleaned) return
        cleaned = true
        try {
            context.deleteSharedPreferences(OLD_PREFS)
        } catch (e: Exception) {
            Log.w(TAG, "couldn't delete old notification data", e)
        }
    }

    /** The message the chat's showing notification starts at, or "". */
    fun since(context: Context, chat: String): String = prefs(context).getString(chat, null) ?: ""

    /** All of them, as JSON (chat id → message id), for PushBridge.onWake. */
    fun sinceJson(context: Context): String {
        val out = JSONObject()
        for ((chat, id) in prefs(context).all) if (id is String) out.put(chat, id)
        return out.toString()
    }

    private fun forget(context: Context, chat: String) {
        prefs(context).edit().remove(chat).apply()
    }

    // --- posting ---------------------------------------------------------

    /** Post a chat's notice (background.rs Notice: name, channel, lines,
     *  since). `quiet`: update it without sound (your own reply). */
    @SuppressLint("MissingPermission")
    private fun postChat(context: Context, notice: JSONObject, quiet: Boolean): Int? {
        val chat = notice.optString("chat")
        val lines = notice.optJSONArray("lines") ?: JSONArray()
        if (chat.isEmpty() || lines.length() == 0) return null
        val manager = NotificationManagerCompat.from(context)
        val id = idFor(chat)
        val name = notice.optString("name").ifEmpty { "vChat" }
        val channel = notice.optBoolean("channel")
        val title = if (channel) "#$name" else name

        val me = Person.Builder().setName("You").setKey("me").build()
        val style = NotificationCompat.MessagingStyle(me)
        if (channel) style.setConversationTitle(title)
        style.setGroupConversation(channel)
        val people = HashMap<String, Person>()
        var last = ""
        for (i in 0 until lines.length()) {
            val line = lines.optJSONObject(i) ?: continue
            // No sender: the line is yours.
            val sender: Person? = if (line.optBoolean("you")) null else {
                val who = line.optString("who").ifEmpty { name }
                people.getOrPut(who) { person(who) }
            }
            last = line.optString("text")
            style.addMessage(last, line.optLong("at", System.currentTimeMillis()), sender)
        }

        shortcut(context, chat, name, channel)
        val builder = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vchat)
            .setColor(TEAL)
            .setContentTitle(title)
            .setContentText(last)
            .setStyle(style)
            .setShortcutId(chat)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(lockScreen(context))
            .setGroup(GROUP)
            .setOnlyAlertOnce(quiet)
            .setAutoCancel(true)
            .addAction(replyAction(context, chat, id))
            .addAction(readAction(context, chat, id))
            // Swiped away: start afresh next time (not read, though).
            .setDeleteIntent(broadcast(context, ReplyReceiver.ACTION_DISMISS, chat, id, mutable = false))
        // Tapping it opens this chat (PushPlugin.takeOpenChat).
        openIntent(context, chat)?.let {
            builder.setContentIntent(PendingIntent.getActivity(context, id, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        }
        try {
            manager.notify(id, builder.build())
        } catch (e: SecurityException) {
            Log.w(TAG, "notification permission missing", e)
            return null
        }
        val since = notice.optString("since")
        if (since.isNotEmpty()) prefs(context).edit().putString(chat, since).apply()
        return id
    }

    /** A notification that isn't a chat (a new device, a test). */
    @SuppressLint("MissingPermission")
    private fun postPlain(context: Context, item: JSONObject, id: Int) {
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
        val builder = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vchat)
            .setColor(TEAL)
            .setContentTitle(item.optString("title", "vChat"))
            .setContentText(item.optString("body"))
            .setStyle(NotificationCompat.BigTextStyle().bigText(item.optString("body")))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(lockScreen(context))
            .setAutoCancel(true)
        launch?.let {
            builder.setContentIntent(PendingIntent.getActivity(context, id, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        }
        try {
            NotificationManagerCompat.from(context).notify(id, builder.build())
        } catch (e: SecurityException) {
            Log.w(TAG, "notification permission missing", e)
        }
    }

    private fun summaryShowing(context: Context): Boolean = try {
        context.getSystemService(NotificationManager::class.java).activeNotifications.any { it.id == SUMMARY_ID }
    } catch (e: Exception) {
        false
    }

    /** With two or more chats showing, Android bundles them under a summary. */
    @SuppressLint("MissingPermission")
    private fun summarize(context: Context, showing: Set<Int>, gone: Int?) {
        val manager = NotificationManagerCompat.from(context)
        val chats = HashSet<Int>(showing)
        try {
            val system = context.getSystemService(NotificationManager::class.java)
            for (n in system.activeNotifications) {
                if (n.notification.group == GROUP && n.id != SUMMARY_ID) chats.add(n.id)
            }
        } catch (e: Exception) {
            Log.w(TAG, "couldn't list notifications", e)
        }
        if (gone != null) chats.remove(gone)
        // Cancelling the summary takes the chats in its group with it, so it
        // stays up (just updated) until the last chat's notification goes.
        // It's first posted once two chats are showing.
        if (chats.isEmpty()) {
            manager.cancel(SUMMARY_ID)
            return
        }
        if (chats.size < 2 && !summaryShowing(context)) return
        val summary = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vchat)
            .setColor(TEAL)
            .setContentTitle("vChat")
            .setContentText(if (chats.size == 1) "New messages" else "New messages in ${chats.size} chats")
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(lockScreen(context))
            .setGroup(GROUP)
            .setGroupSummary(true)
            // The chats make the sound, not the summary.
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
        try {
            manager.notify(SUMMARY_ID, summary.build())
        } catch (e: SecurityException) {
            Log.w(TAG, "notification permission missing", e)
        }
    }

    /** Post what `json` holds ([Notice], background.rs): a chat's whole
     *  conversation as one notification, anything else on its own. */
    fun show(context: Context, json: String) {
        cleanUp(context)
        val items = try { JSONArray(json) } catch (e: Exception) { JSONArray() }
        if (items.length() == 0) return
        channel(context)
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return

        val posted = HashSet<Int>()
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            if (item.optString("chat").isEmpty()) {
                postPlain(context, item, item.optInt("id", i))
                continue
            }
            postChat(context, item, quiet = false)?.let { posted.add(it) }
        }
        if (posted.isNotEmpty()) summarize(context, posted, null)
    }

    /** An inline reply went out: repost the conversation (from Rust, with
     *  your reply in it as yours), so Android shows it sent and stops the
     *  spinner. */
    fun replied(context: Context, chat: String, notice: JSONObject?) {
        if (notice == null || postChat(context, notice, quiet = true) == null) read(context, chat)
    }

    /** The reply didn't go out (offline): say so on the notification. */
    @SuppressLint("MissingPermission")
    fun replyFailed(context: Context, id: Int) {
        val manager = NotificationManagerCompat.from(context)
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vchat)
            .setContentTitle("vChat")
            .setContentText("Your reply will send when you're back online.")
            .setAutoCancel(true)
            .build()
        try { manager.notify(id, notification) } catch (e: SecurityException) {}
    }

    /** The chat was read (opened, or Mark as read): its notification goes. */
    fun read(context: Context, chat: String) {
        forget(context, chat)
        val id = idFor(chat)
        NotificationManagerCompat.from(context).cancel(id)
        summarize(context, emptySet(), id)
    }

    /** Swiped away: the next message starts a new conversation. */
    fun dismissed(context: Context, chat: String) {
        forget(context, chat)
        summarize(context, emptySet(), idFor(chat))
    }

    /** The chat was opened in the app: clear it, and keep its shortcut
     *  fresh so chats you use show up in the share sheet. */
    fun opened(context: Context, chat: String, name: String, channel: Boolean) {
        read(context, chat)
        if (name.isNotEmpty()) shortcut(context, chat, name, channel)
    }

    /** Signed out: no chat names left behind in shortcuts or notifications. */
    fun forgetAll(context: Context) {
        prefs(context).edit().clear().apply()
        NotificationManagerCompat.from(context).cancelAll()
        try {
            val ids = ShortcutManagerCompat.getDynamicShortcuts(context).map { it.id }
            ShortcutManagerCompat.removeAllDynamicShortcuts(context)
            if (ids.isNotEmpty()) ShortcutManagerCompat.removeLongLivedShortcuts(context, ids)
        } catch (e: Exception) {
            Log.w(TAG, "couldn't remove shortcuts", e)
        }
    }
}
