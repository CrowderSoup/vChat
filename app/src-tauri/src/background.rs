//! Work done with no window open: after an FCM wake-up, and when FCM hands
//! the app a new token. Called from the push service (android_push.rs), on
//! its own thread, with the app's data directory.

use crate::api::{Api, Authed};
use crate::session::Store;
use serde::Serialize;
use std::path::Path;
use vchat_core::Event;

/// One notification for Kotlin to post (`Notifications.show`). Desktop uses
/// title and body; Android stacks a chat's messages into one conversation
/// (MessagingStyle) from `name`, `sender`, `text`, `channel` and `at`.
#[derive(Serialize, Default)]
pub struct Notice {
    pub id: i32,
    pub title: String,
    pub body: String,
    pub chat: String,
    /// The chat's name: their name for a DM, the channel's without "#".
    pub name: String,
    /// Who wrote it (a channel's sender; for a DM, `name`).
    pub sender: String,
    /// The message alone, without "sender: ".
    pub text: String,
    pub channel: bool,
    /// When it was sent (ms since the epoch).
    pub at: i64,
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
        let name = chat.title.clone().or(chat.peer_handle.clone()).unwrap_or_else(|| "vChat".into());
        let text = if message.kind == "photo" {
            if message.body.is_empty() { "📷 Photo".to_string() } else { format!("📷 {}", message.body) }
        } else {
            message.body.clone()
        };
        let channel = chat.kind == "channel";
        let (title, body, sender) = if channel {
            (format!("#{name}"), format!("{}: {text}", message.sender_handle), message.sender_handle.clone())
        } else {
            (name.clone(), text.clone(), name.clone())
        };
        notices.push(Notice {
            id: notice_id(&message.chat),
            title,
            body,
            chat: message.chat.clone(),
            name,
            sender,
            text,
            channel,
            at: message.sent_at,
        });
    }
    Ok(notices)
}

#[derive(Serialize, Default)]
struct Wake {
    notices: Vec<Notice>,
    /// Decrypted photos to save to the gallery (chats with "save photos" on).
    saves: Vec<String>,
}

/// Sync, and say what to notify about and which photos to save:
/// JSON `{"notices": [Notice], "saves": [path]}`.
pub fn on_wake(data_dir: &Path) -> String {
    let mut wake = Wake::default();

    // New messages, decrypted on this phone.
    let synced = crate::core::with(data_dir, |client| {
        let before = pending_ids(client);
        let events = client.sync()?;
        let mut found = Wake::default();
        for event in &events {
            let Event::Message { message } = event else { continue };
            let Ok(chat) = client.chat_info(&message.chat) else { continue };
            if message.photo.is_some() && chat.save_photos && !message.outgoing {
                if let Ok(path) = client.photo_file(&message.id) {
                    found.saves.push(path.to_string_lossy().into_owned());
                }
            }
        }
        found.notices = notices_for(client, &events)?;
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
        assert_eq!(super::on_wake(&dir), r#"{"notices":[],"saves":[]}"#);
        super::on_new_token(&dir, "fcm-1"); // no session: nothing to do, no panic
    }

    #[test]
    fn notice_ids_are_stable_and_positive() {
        let a = super::notice_id("6e72e92c-cea9-45bc-ab50-1c418d7d5811");
        assert_eq!(a, super::notice_id("6e72e92c-cea9-45bc-ab50-1c418d7d5811"));
        assert!(a >= 0);
        assert_ne!(a, super::notice_id("0af7a443-1947-4112-b2a9-8290b95e3a2a"));
    }
}
