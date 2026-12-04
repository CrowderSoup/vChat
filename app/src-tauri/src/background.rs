//! Work done with no window open: after an FCM wake-up, and when FCM hands
//! the app a new token. Called from the push service (android_push.rs), on
//! its own thread, with the app's data directory.

use crate::api::{Api, Authed};
use crate::session::Store;
use serde::Serialize;
use std::path::Path;
use vchat_core::Event;

/// One notification for Kotlin to post (`Notifications.show`).
#[derive(Serialize)]
pub struct Notice {
    pub id: i32,
    pub title: String,
    pub body: String,
    pub chat: String,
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

/// Sync, and return what to notify about: JSON `[{"id","title","body","chat"}]`,
/// `[]` if nothing (or signed out, or offline).
pub fn on_wake(data_dir: &Path) -> String {
    let mut notices = Vec::new();

    // New messages, decrypted on this phone.
    let synced = crate::core::with(data_dir, |client| {
        let events = client.sync()?;
        let titles: std::collections::HashMap<String, String> = client
            .chats()?
            .into_iter()
            .map(|c| (c.id.clone(), c.title.or(c.peer_handle).unwrap_or_else(|| "vChat".into())))
            .collect();
        Ok(events
            .into_iter()
            .filter_map(|event| match event {
                // One notification per chat: a newer message replaces it.
                Event::Message { message } if !message.outgoing => Some(Notice {
                    id: notice_id(&message.chat),
                    title: titles.get(&message.chat).cloned().unwrap_or(message.sender_handle),
                    body: message.body,
                    chat: message.chat,
                }),
                _ => None,
            })
            .collect::<Vec<_>>())
    });
    match synced {
        Ok(found) => notices.extend(found),
        Err(e) => log::warn!("sync after wake failed: {e}"),
    }

    // Test notices (You → Test it).
    if let (Some(session), Some(rt), Ok(api)) = (Store::new(data_dir).load(), runtime(), Api::new()) {
        if let Ok(Authed::Ok(test)) = rt.block_on(api.claim_notices(&session.token)) {
            notices.extend(test.into_iter().map(|n| Notice {
                id: n.id as i32,
                title: n.title,
                body: n.body,
                chat: String::new(),
            }));
        }
    }
    serde_json::to_string(&notices).unwrap_or_else(|_| "[]".into())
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
        assert_eq!(super::on_wake(&dir), "[]");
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
