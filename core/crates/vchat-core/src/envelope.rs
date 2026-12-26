//! What's inside an MLS application message. Versioned, so new types
//! (roster changes, agent messages) can come later; an unknown type is
//! shown as "update vChat to see this message".
//!
//! Types: `text`, `photo` (body = caption; several photos are `photos`, with
//! the first also in `photo` so older versions show it), `reaction` (body = the emoji,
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
    /// Two or more photos in one message (the first is also `photo`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub photos: Vec<PhotoRef>,
    /// A text or photo quoting another message: its id, and a short preview
    /// so a reply to something this device never had still shows what it was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_preview: Option<ReplyPreview>,
}

/// What a reply quotes: who sent it (handle) and the start of its text.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReplyPreview {
    pub sender: String,
    pub text: String,
}

/// How much of the quoted text a reply carries.
pub const REPLY_PREVIEW_CHARS: usize = 80;
/// A message id a reply may point at (ours are 36-character UUIDs).
pub const MESSAGE_ID_CHARS: usize = 64;
/// The most photos in one message.
pub const MAX_PHOTOS: usize = 10;
/// The longest blurred preview kept from a sender (base64; ours are ~1 KB).
pub const PHOTO_PREVIEW_CHARS: usize = 8192;

/// A reply's target id, cut to [`MESSAGE_ID_CHARS`] before it's looked up or kept.
pub fn reply_id(id: &str) -> String {
    id.chars().take(MESSAGE_ID_CHARS).collect()
}

/// One line of plain text: control and direction-override characters become
/// spaces, runs of whitespace one space.
fn one_line(text: &str) -> String {
    let spaced: String = text
        .chars()
        .map(|c| if c.is_control() || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}') { ' ' } else { c })
        .collect();
    spaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl ReplyPreview {
    /// The preview of a message: its text cut to [`REPLY_PREVIEW_CHARS`], or
    /// "Photo" for a photo without a caption.
    pub fn of(sender: &str, body: &str, photo: bool) -> Self {
        let body = one_line(body);
        let text = if body.is_empty() && photo {
            "Photo".to_string()
        } else if body.chars().count() > REPLY_PREVIEW_CHARS {
            let cut: String = body.chars().take(REPLY_PREVIEW_CHARS - 1).collect();
            format!("{}…", cut.trim_end())
        } else {
            body
        };
        Self {
            sender: one_line(sender).chars().take(64).collect(),
            text,
        }
    }

    /// A sender's preview, kept within the limits; `None` if nothing's left.
    pub fn checked(self) -> Option<Self> {
        let preview = Self::of(&self.sender, &self.text, false);
        (!preview.sender.is_empty() && !preview.text.is_empty()).then_some(preview)
    }
}

/// The picture types a photo may say it is (`PhotoRef::mime`); without
/// one it's a JPEG.
pub const PHOTO_MIMES: [&str; 4] = ["image/jpeg", "image/png", "image/gif", "image/webp"];

impl PhotoRef {
    /// A sender's photo, kept within the limits: an oversized preview is
    /// dropped, and so is a type that isn't a picture's.
    pub fn checked(mut self) -> Self {
        if self.preview.len() > PHOTO_PREVIEW_CHARS {
            self.preview.clear();
        }
        if self.mime.as_deref().is_some_and(|m| !PHOTO_MIMES.contains(&m)) {
            self.mime = None;
        }
        self
    }

    /// An animated GIF (sent as itself, not re-encoded as a JPEG).
    pub fn is_gif(&self) -> bool {
        self.mime.as_deref() == Some("image/gif")
    }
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
    /// What the picture is when it isn't a JPEG: "image/gif" for a GIF sent
    /// as itself (animated). Older versions ignore it and show the picture
    /// as a photo (WebViews go by the bytes, so a GIF still plays there).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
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
            photos: Vec::new(),
            reply_to: None,
            reply_preview: None,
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
        Self::photos(caption, vec![photo])
    }

    /// One message with several photos. One photo goes exactly as before
    /// (`photo` only); more also list them all in `photos`.
    pub fn photos(caption: &str, photos: Vec<PhotoRef>) -> Self {
        let mut message = Self::new("photo", caption);
        message.mentions = mentions(caption);
        message.photo = photos.first().cloned();
        if photos.len() > 1 {
            message.photos = photos;
        }
        message
    }

    /// All of a message's photos, checked: `photos` (at most [`MAX_PHOTOS`]),
    /// or else the one `photo` (an older sender's, or a single one).
    pub fn all_photos(&self) -> Vec<PhotoRef> {
        let all: Vec<PhotoRef> = if self.photos.is_empty() {
            self.photo.iter().cloned().collect()
        } else {
            self.photos.iter().take(MAX_PHOTOS).cloned().collect()
        };
        all.into_iter().map(PhotoRef::checked).collect()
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

#[cfg(target_arch = "wasm32")]
pub fn now_ms() -> i64 {
    js_sys::Date::now() as i64
}

#[cfg(not(target_arch = "wasm32"))]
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
        assert!(message.photos.is_empty() && message.reply_to.is_none() && message.reply_preview.is_none());
        // A photo message from before several photos: one photo.
        let old = r#"{"v":1,"id":"y","type":"photo","body":"","client_ts":1,
            "photo":{"blob":"b","key":"k","nonce":"n","sha256":"s","size":1,"width":2,"height":3}}"#;
        let message: AppMessage = serde_json::from_str(old).unwrap();
        assert_eq!(message.all_photos().len(), 1);
    }

    fn photo_ref(blob: &str) -> PhotoRef {
        PhotoRef {
            blob: blob.into(),
            key: "k".into(),
            nonce: "n".into(),
            sha256: "s".into(),
            size: 1,
            width: 4,
            height: 3,
            preview: String::new(),
            mime: None,
        }
    }

    #[test]
    fn reply_round_trip() {
        let mut message = AppMessage::text("Thai!");
        message.reply_to = Some("m1".into());
        message.reply_preview = Some(ReplyPreview::of("AveryQuinn", "Pizza or Thai?", false));
        let json = serde_json::to_string(&message).unwrap();
        assert!(json.contains(r#""reply_to":"m1""#));
        let back: AppMessage = serde_json::from_str(&json).unwrap();
        assert_eq!(back, message);
        // Not a reply: no fields at all, so the JSON is what older versions sent.
        let plain = serde_json::to_string(&AppMessage::text("hi")).unwrap();
        assert!(!plain.contains("reply") && !plain.contains("photos"));
    }

    #[test]
    fn reply_previews() {
        let long = "word ".repeat(40);
        let preview = ReplyPreview::of("a", &long, false);
        assert_eq!(preview.text.chars().count(), REPLY_PREVIEW_CHARS);
        assert!(preview.text.ends_with('…'));
        assert_eq!(ReplyPreview::of("a", "", true).text, "Photo");
        assert_eq!(ReplyPreview::of("a", "two\nlines", false).text, "two lines");
        // A sender's preview: control and direction-override characters go;
        // nothing left, no preview.
        let sent = ReplyPreview { sender: "Az\u{202E}ure\u{0}".into(), text: "hi\u{7}\tthere".into() };
        assert_eq!(sent.checked(), Some(ReplyPreview { sender: "Az ure".into(), text: "hi there".into() }));
        assert_eq!(ReplyPreview { sender: "a".into(), text: " \n ".into() }.checked(), None);
        assert_eq!(ReplyPreview { sender: "\u{0}".into(), text: "x".into() }.checked(), None);
        assert_eq!(reply_id(&"x".repeat(500)).len(), MESSAGE_ID_CHARS);
    }

    #[test]
    fn photos_from_a_sender_are_checked() {
        let mut big = photo_ref("a");
        big.preview = "A".repeat(PHOTO_PREVIEW_CHARS + 1);
        let mut message = AppMessage::photos("", vec![big, photo_ref("b")]);
        // photos without photo (a sender that left it out) still count.
        message.photo = None;
        let all = message.all_photos();
        assert_eq!(all.len(), 2);
        assert!(all[0].preview.is_empty());
        message.photos = (0..15).map(|n| photo_ref(&n.to_string())).collect();
        assert_eq!(message.all_photos().len(), MAX_PHOTOS);
    }

    #[test]
    fn gif_mime_round_trips() {
        let mut gif = photo_ref("g");
        gif.mime = Some("image/gif".into());
        let message = AppMessage::photo("", gif.clone());
        let json = serde_json::to_string(&message).unwrap();
        assert!(json.contains(r#""mime":"image/gif""#));
        let back: AppMessage = serde_json::from_str(&json).unwrap();
        assert_eq!(back.all_photos(), vec![gif]);
        assert!(back.all_photos()[0].is_gif());
        // A photo without one: no field, exactly what older versions sent.
        let plain = serde_json::to_string(&AppMessage::photo("", photo_ref("p"))).unwrap();
        assert!(!plain.contains("mime"));
        // An older version's message (no mime) is a JPEG.
        let old = r#"{"v":1,"id":"y","type":"photo","body":"","client_ts":1,
            "photo":{"blob":"b","key":"k","nonce":"n","sha256":"s","size":1,"width":2,"height":3,"preview":""}}"#;
        let old: AppMessage = serde_json::from_str(old).unwrap();
        assert_eq!(old.all_photos()[0].mime, None);
        // What an older version sees of a GIF: its PhotoRef, without the
        // field, still parses (serde ignores fields it doesn't know).
        #[derive(Deserialize)]
        #[allow(dead_code)]
        struct OldRef {
            blob: String,
            key: String,
            nonce: String,
            sha256: String,
            size: u64,
            width: u32,
            height: u32,
            #[serde(default)]
            preview: String,
        }
        #[derive(Deserialize)]
        struct Old {
            photo: Option<OldRef>,
        }
        let old: Old = serde_json::from_str(&json).unwrap();
        assert_eq!(old.photo.unwrap().blob, "g");
        // A sender's type that isn't a picture's is dropped.
        let mut odd = photo_ref("o");
        odd.mime = Some("text/html".into());
        assert_eq!(AppMessage::photo("", odd).all_photos()[0].mime, None);
    }

    #[test]
    fn several_photos_round_trip() {
        let photos = vec![photo_ref("a"), photo_ref("b"), photo_ref("c")];
        let message = AppMessage::photos("Zoo day", photos.clone());
        // Older versions read `photo`: the first one.
        assert_eq!(message.photo, Some(photos[0].clone()));
        let json = serde_json::to_string(&message).unwrap();
        let back: AppMessage = serde_json::from_str(&json).unwrap();
        assert_eq!(back.all_photos(), photos);
        // What an older version sees: the same JSON without `photos`.
        #[derive(Deserialize)]
        struct Old {
            photo: Option<PhotoRef>,
        }
        let old: Old = serde_json::from_str(&json).unwrap();
        assert_eq!(old.photo.unwrap().blob, "a");
        // One photo: exactly the old shape.
        let single = serde_json::to_string(&AppMessage::photo("", photo_ref("a"))).unwrap();
        assert!(!single.contains("photos"));
    }
}
