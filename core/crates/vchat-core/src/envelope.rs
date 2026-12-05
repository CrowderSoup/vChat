//! What's inside an MLS application message. Versioned, so new types
//! (roster changes, agent messages) can come later; an unknown type is
//! shown as "update vChat to see this message".
//!
//! Types: `text`, `photo` (body = caption), `reaction` (body = the emoji,
//! `target` = the message, `remove` to take it back), `chat.info` (what a
//! chat is: a DM, a space, or a channel in a space, and its name; never
//! shown as a message), `chat.leave` (the sender is leaving: their other
//! devices forget the chat, everyone else's take them out of the group).
//! The server never sees any of it.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AppMessage {
    pub v: u32,
    /// Chosen by the sender; the same message delivered twice is one message.
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub body: String,
    /// The sender's clock, milliseconds since the epoch.
    pub client_ts: i64,
    /// Handles @mentioned in the body.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub photo: Option<PhotoRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub info: Option<ChatInfo>,
    /// A reaction's message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// A reaction taken back.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub remove: bool,
    /// A text's link card, made by the sender (see [`crate::link`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<crate::link::LinkPreview>,
}

/// An encrypted photo in the bucket, and what it takes to read it. The key
/// only ever travels inside the MLS message.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PhotoRef {
    /// The server's blob id.
    pub blob: String,
    /// AES-256-GCM key and nonce, base64.
    pub key: String,
    pub nonce: String,
    /// SHA-256 of the ciphertext, hex: what was uploaded is what comes back.
    pub sha256: String,
    pub size: u64,
    pub width: u32,
    pub height: u32,
    /// A tiny blurred JPEG, base64, shown until the photo loads.
    #[serde(default)]
    pub preview: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChatInfo {
    /// "dm", "space" or "channel".
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// A channel's space (the space's group id, base64).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space: Option<String>,
}

impl AppMessage {
    fn new(kind: &str, body: &str) -> Self {
        Self {
            v: 1,
            id: uuid::Uuid::new_v4().to_string(),
            kind: kind.into(),
            body: body.into(),
            client_ts: now_ms(),
            mentions: Vec::new(),
            photo: None,
            info: None,
            target: None,
            remove: false,
            link: None,
        }
    }

    pub fn reaction(target: &str, emoji: &str, remove: bool) -> Self {
        let mut message = Self::new("reaction", emoji);
        message.target = Some(target.into());
        message.remove = remove;
        message
    }

    pub fn text(body: &str) -> Self {
        let mut message = Self::new("text", body);
        message.mentions = mentions(body);
        message
    }

    pub fn photo(caption: &str, photo: PhotoRef) -> Self {
        let mut message = Self::new("photo", caption);
        message.mentions = mentions(caption);
        message.photo = Some(photo);
        message
    }

    pub fn leave() -> Self {
        Self::new("chat.leave", "")
    }

    pub fn info(info: ChatInfo) -> Self {
        let mut message = Self::new("chat.info", "");
        message.info = Some(info);
        message
    }
}

/// The handles @mentioned in a text: `@name` up to a character that can't
/// be in a handle.
pub fn mentions(text: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for word in text.split_whitespace() {
        let Some(rest) = word.strip_prefix('@') else { continue };
        let handle: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
            .collect();
        let handle = handle.trim_end_matches('.').to_string();
        if !handle.is_empty() && !found.iter().any(|h| h.eq_ignore_ascii_case(&handle)) {
            found.push(handle);
        }
    }
    found
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_mentions() {
        assert_eq!(mentions("hey @AveryQuinn, @aaron. and @aaron"), vec!["AveryQuinn", "aaron"]);
        assert_eq!(mentions("email me@home or @ alone"), Vec::<String>::new());
        assert_eq!(mentions("@vchat-test-1: ok"), vec!["vchat-test-1"]);
    }

    #[test]
    fn old_messages_still_parse() {
        let old = r#"{"v":1,"id":"x","type":"text","body":"hi","client_ts":1}"#;
        let message: AppMessage = serde_json::from_str(old).unwrap();
        assert!(message.mentions.is_empty() && message.photo.is_none());
    }
}
