//! Work done with no window open: after an FCM wake-up, and when FCM hands
//! the app a new token. Called from the push service (android_push.rs), on
//! its own thread, with the app's data directory.

use crate::api::{Api, Authed};
use crate::session::Store;
use serde::Serialize;
use std::path::Path;
use vchat_core::Event;

/// One notification for Kotlin to post (`Notifications.show`). Desktop uses
/// title and body. On Android a chat's notice is its whole conversation
/// (MessagingStyle): `lines`, from this phone's encrypted database, since
/// Kotlin keeps no message content of its own.
#[derive(Serialize, Default)]
pub struct Notice {
    pub id: i32,
    pub title: String,
    pub body: String,
    pub chat: String,
    /// The chat's name: their name for a DM, the channel's without "#".
    pub name: String,
    pub channel: bool,
    /// The message this notice is about (not sent to Kotlin).
    #[serde(skip)]
    pub message: String,
    /// The conversation so far: the last few lines since `since`.
    pub lines: Vec<Line>,
    /// The id of the message the conversation starts at. Kotlin keeps it
    /// (an id, no content) while the notification shows and hands it back.
    pub since: String,
}

/// One line of a notification's conversation.
#[derive(Serialize, Default, Debug, PartialEq)]
pub struct Line {
    /// Who wrote it (empty for yours).
    pub who: String,
    pub text: String,
    /// When it was sent (ms since the epoch).
    pub at: i64,
    /// Yours (a reply from the notification, or from another of your devices).
    pub you: bool,
}

/// How many lines a notification shows.
const STACK: usize = 5;

/// A message as one line of notification text.
fn line_text(message: &vchat_core::Message) -> String {
    if message.kind == "photo" {
        let gifs = !message.photos.is_empty() && message.photos.iter().all(|p| p.is_gif());
        let what = match (message.photos.len(), gifs) {
            (0 | 1, false) => "Photo".to_string(),
            (0 | 1, true) => "GIF".to_string(),
            (n, false) => format!("{n} photos"),
            (n, true) => format!("{n} GIFs"),
        };
        if message.body.is_empty() { format!("📷 {what}") } else { format!("📷 {}", message.body) }
    } else {
        message.body.clone()
    }
}

/// A chat's conversation for its notification: the messages from `since`
/// on (or from `fallback` if `since` isn't there: a new notification), the
/// last STACK of them. Yours are kept, so a reply from the notification
/// shows; of the others only those that would notify (a "mentions only"
/// channel shows just the mentions). Returns where it starts, and the lines.
pub fn stack_of(
    messages: &[vchat_core::Message],
    since: &str,
    fallback: &str,
    notifies: impl Fn(&vchat_core::Message) -> bool,
    name: &str,
    channel: bool,
) -> (String, Vec<Line>) {
    let start = messages
        .iter()
        .position(|m| !since.is_empty() && m.id == since)
        .or_else(|| messages.iter().position(|m| m.id == fallback));
    let Some(start) = start else { return (String::new(), Vec::new()) };
    let mut lines: Vec<Line> = messages[start..]
        .iter()
        .filter(|m| m.outgoing || notifies(m))
        .map(|m| Line {
            who: match (m.outgoing, channel) {
                (true, _) => String::new(),
                (false, true) => m.sender_handle.clone(),
                (false, false) => name.to_string(),
            },
            text: line_text(m),
            at: m.sent_at,
            you: m.outgoing,
        })
        .collect();
    if lines.len() > STACK {
        lines.drain(..lines.len() - STACK);
    }
    (messages[start].id.clone(), lines)
}

/// A chat's name, and whether it's a channel.
fn chat_name(chat: &vchat_core::Chat) -> (String, bool) {
    let name = chat.title.clone().or(chat.peer_handle.clone()).unwrap_or_else(|| "vChat".into());
    (name, chat.kind == "channel")
}

/// Fill in a chat notice's conversation (`since`: where Kotlin's showing
/// notification starts, if one is up).
pub fn fill_stack(client: &vchat_core::Client<crate::keys::AppSigner>, notice: &mut Notice, since: &str) -> vchat_core::Result<()> {
    let messages = client.messages(&notice.chat)?;
    let (start, lines) = stack_of(
        &messages,
        since,
        &notice.message,
        |m| client.should_notify(m).unwrap_or(false),
        &notice.name,
        notice.channel,
    );
    notice.since = start;
    notice.lines = lines;
    Ok(())
}

/// A chat's notice after you replied to it from the notification: its
/// conversation with your reply (`reply`, the message id) at the end.
pub fn replied_notice(
    client: &vchat_core::Client<crate::keys::AppSigner>,
    chat: &str,
    since: &str,
    reply: &str,
) -> vchat_core::Result<Notice> {
    let (name, channel) = chat_name(&client.chat_info(chat)?);
    let mut notice = Notice {
        id: notice_id(chat),
        title: if channel { format!("#{name}") } else { name.clone() },
        chat: chat.to_string(),
        name,
        channel,
        message: reply.to_string(),
        ..Default::default()
    };
    fill_stack(client, &mut notice, since)?;
    Ok(notice)
}

fn runtime() -> Option<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread().enable_all().build().ok()
}

/// A stable notification id for a chat.
fn notice_id(key: &str) -> i32 {
    let mut hash: u32 = 2166136261;
    for b in key.bytes() {
        hash = (hash ^ b as u32).wrapping_mul(16777619);
    }
    (hash & 0x7fff_ffff) as i32
}

/// Your devices that started waiting for approval during a sync (`before` is
/// what was pending ahead of it): one notification each, opening the app.
pub fn device_notices(client: &vchat_core::Client<crate::keys::AppSigner>, before: &[String]) -> Vec<Notice> {
    client
        .pending_devices()
        .unwrap_or_default()
        .into_iter()
        .filter(|d| !before.contains(&d.id))
        .map(|d| Notice {
            id: notice_id(&d.id),
            title: "New device signed in as you".into(),
            body: format!("{}: open vChat to approve it or sign it out.", d.name),
            ..Default::default()
        })
        .collect()
}

pub fn pending_ids(client: &vchat_core::Client<crate::keys::AppSigner>) -> Vec<String> {
    client.pending_devices().unwrap_or_default().into_iter().map(|d| d.id).collect()
}

/// What to notify about, from a sync's events: the chat's setting
/// (everything / mentions / nothing), one notification per chat, channel
/// ones as "#general" / "sender: text". Shared by Android's push service and
/// the desktop app.
pub fn notices_for(client: &vchat_core::Client<crate::keys::AppSigner>, events: &[Event]) -> vchat_core::Result<Vec<Notice>> {
    let mut notices = Vec::new();
    for event in events {
        let Event::Message { message } = event else { continue };
        if !client.should_notify(message)? {
            continue;
        }
        let Ok(chat) = client.chat_info(&message.chat) else { continue };
        let (name, channel) = chat_name(&chat);
        let text = line_text(message);
        let (title, body) = if channel {
            (format!("#{name}"), format!("{}: {text}", message.sender_handle))
        } else {
            (name.clone(), text)
        };
        notices.push(Notice {
            id: notice_id(&message.chat),
            title,
            body,
            chat: message.chat.clone(),
            name,
            channel,
            message: message.id.clone(),
            ..Default::default()
        });
    }
    Ok(notices)
}

/// Android: one notice per chat (its first new message in this sync starts
/// a new conversation), each with its conversation filled in. `since` is
/// chat id → where the notification already showing for it starts.
fn per_chat(
    client: &vchat_core::Client<crate::keys::AppSigner>,
    notices: Vec<Notice>,
    since: &std::collections::HashMap<String, String>,
) -> Vec<Notice> {
    let mut out: Vec<Notice> = Vec::new();
    for mut notice in notices {
        if notice.chat.is_empty() {
            out.push(notice);
            continue;
        }
        if out.iter().any(|n| n.chat == notice.chat) {
            continue;
        }
        let from = since.get(&notice.chat).map(String::as_str).unwrap_or("");
        if let Err(e) = fill_stack(client, &mut notice, from) {
            log::warn!("couldn't read the chat for its notification: {e}");
        }
        out.push(notice);
    }
    out
}

#[derive(Serialize, Default)]
struct Wake {
    notices: Vec<Notice>,
    /// Photos to save to the gallery (chats with "save photos" on), for
    /// Kotlin to fetch with photo_file once the notifications are up.
    saves: Vec<Save>,
}

#[derive(Serialize)]
struct Save {
    message: String,
    index: usize,
}

/// Sync, and say what to notify about and which photos to save:
/// JSON `{"notices": [Notice], "saves": [{"message", "index"}]}`. `since` (JSON, chat id →
/// message id) is where each notification still showing starts.
pub fn on_wake(data_dir: &Path, since: &str) -> String {
    let mut wake = Wake::default();
    let since: std::collections::HashMap<String, String> = serde_json::from_str(since).unwrap_or_default();

    // New messages, decrypted on this phone.
    let synced = crate::core::with(data_dir, |client| {
        let before = pending_ids(client);
        let events = client.sync()?;
        let mut found = Wake::default();
        for event in &events {
            let Event::Message { message } = event else { continue };
            let Ok(chat) = client.chat_info(&message.chat) else { continue };
            // Not downloaded here: that would hold up the notifications.
            if chat.save_photos && !message.outgoing {
                for index in 0..message.photos.len() {
                    found.saves.push(Save {
                        message: message.id.clone(),
                        index,
                    });
                }
            }
        }
        found.notices = per_chat(client, notices_for(client, &events)?, &since);
        found.notices.extend(device_notices(client, &before));
        Ok(found)
    });
    match synced {
        Ok(found) => wake = found,
        Err(e) => log::warn!("sync after wake failed: {e}"),
    }

    // Test notices (You → Test it).
    if let (Some(session), Some(rt), Ok(api)) = (Store::new(data_dir).load(), runtime(), Api::new()) {
        if let Ok(Authed::Ok(test)) = rt.block_on(api.claim_notices(&session.token)) {
            wake.notices.extend(test.into_iter().map(|n| Notice {
                id: n.id as i32,
                title: n.title,
                body: n.body,
                ..Default::default()
            }));
        }
    }
    serde_json::to_string(&wake).unwrap_or_else(|_| "{}".into())
}

/// A photo to save to the gallery after a wake: its decrypted file's path,
/// downloaded if need be without holding the core (so the app, if it
/// opens meanwhile, isn't stuck behind it). None if it can't be had.
pub fn photo_file(data_dir: &Path, message: &str, index: usize) -> Option<String> {
    let fetch = crate::core::with(data_dir, |client| client.photo_fetch(message, index)).ok()?;
    match fetch.run() {
        Ok(path) => Some(path.to_string_lossy().into_owned()),
        Err(e) => {
            log::warn!("couldn't fetch a photo to save: {e}");
            None
        }
    }
}

/// Register a new FCM token with the server, if signed in.
pub fn on_new_token(data_dir: &Path, fcm_token: &str) {
    let Some(session) = Store::new(data_dir).load() else {
        return;
    };
    if let (Some(rt), Ok(api)) = (runtime(), Api::new()) {
        let _ = rt.block_on(api.set_push_token(&session.token, fcm_token));
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn signed_out_wakes_to_nothing() {
        let dir = std::env::temp_dir().join(format!("vchat-wake-{}", std::process::id()));
        assert_eq!(super::on_wake(&dir, "{}"), r#"{"notices":[],"saves":[]}"#);
        super::on_new_token(&dir, "fcm-1"); // no session: nothing to do, no panic
    }

    fn message(id: &str, sender: &str, body: &str, outgoing: bool) -> vchat_core::Message {
        vchat_core::Message {
            id: id.into(),
            chat: "c".into(),
            sender_handle: sender.into(),
            body: body.into(),
            kind: "text".into(),
            sent_at: id.len() as i64,
            outgoing,
            state: "sent".into(),
            delivered: false,
            mentions: vec![],
            photo: None,
            photos: vec![],
            reply_to: None,
            reply_preview: None,
            reply_found: false,
            link: None,
            reactions: vec![],
        }
    }

    #[test]
    fn a_stack_runs_from_where_the_notification_started() {
        let messages = vec![
            message("m1", "avery", "old, already seen", false),
            message("m2", "avery", "Running late", false),
            message("m3", "avery", "Start the rice?", false),
            message("m4", "me", "Got it", true),
            message("m5", "avery", "Thanks!", false),
        ];
        let all = |_: &vchat_core::Message| true;
        // A new notification: from the first new message.
        let (since, lines) = super::stack_of(&messages, "", "m2", all, "Avery", false);
        assert_eq!(since, "m2");
        assert_eq!(lines.len(), 4);
        assert_eq!((lines[0].who.as_str(), lines[0].text.as_str()), ("Avery", "Running late"));
        assert!(lines[2].you && lines[2].who.is_empty());
        // One already up keeps its start, even when the newest is later.
        let (since, lines) = super::stack_of(&messages, "m2", "m5", all, "Avery", false);
        assert_eq!((since.as_str(), lines.len()), ("m2", 4));
        // Gone (a chat cleared): start again at the fallback.
        let (since, _) = super::stack_of(&messages, "gone", "m5", all, "Avery", false);
        assert_eq!(since, "m5");
        // Only the ones that notify, and your own; at most five.
        let mentions = |m: &vchat_core::Message| m.body.contains("rice");
        let (_, lines) = super::stack_of(&messages, "", "m1", mentions, "general", true);
        let texts: Vec<_> = lines.iter().map(|l| l.text.as_str()).collect();
        assert_eq!(texts, ["Start the rice?", "Got it"]);
        assert_eq!(lines[0].who, "avery");
        let many: Vec<_> = (0..9).map(|i| message(&format!("x{i}"), "a", &i.to_string(), false)).collect();
        let (_, lines) = super::stack_of(&many, "", "x0", all, "A", false);
        assert_eq!(lines.first().unwrap().text, "4");
        assert_eq!(lines.len(), 5);
    }

    #[test]
    fn gifs_say_gif() {
        let photo = |mime: Option<&str>| vchat_core::PhotoRef {
            blob: "b".into(),
            key: "k".into(),
            nonce: "n".into(),
            sha256: "s".into(),
            size: 1,
            width: 1,
            height: 1,
            preview: String::new(),
            mime: mime.map(String::from),
        };
        let mut m = message("g", "avery", "", false);
        m.kind = "photo".into();
        m.photos = vec![photo(Some("image/gif"))];
        assert_eq!(super::line_text(&m), "📷 GIF");
        m.photos.push(photo(Some("image/gif")));
        assert_eq!(super::line_text(&m), "📷 2 GIFs");
        m.photos.push(photo(None));
        assert_eq!(super::line_text(&m), "📷 3 photos");
        m.photos = vec![photo(None)];
        assert_eq!(super::line_text(&m), "📷 Photo");
    }

    #[test]
    fn notice_ids_are_stable_and_positive() {
        let a = super::notice_id("6e72e92c-cea9-45bc-ab50-1c418d7d5811");
        assert_eq!(a, super::notice_id("6e72e92c-cea9-45bc-ab50-1c418d7d5811"));
        assert!(a >= 0);
        assert_ne!(a, super::notice_id("0af7a443-1947-4112-b2a9-8290b95e3a2a"));
    }
}
