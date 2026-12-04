//! What's inside an MLS application message. Versioned, so new types
//! (photos, roster changes, agent messages) can come later; an unknown type
//! is shown as "update vChat to see this message".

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
}

impl AppMessage {
    pub fn text(body: &str) -> Self {
        Self {
            v: 1,
            id: uuid::Uuid::new_v4().to_string(),
            kind: "text".into(),
            body: body.into(),
            client_ts: now_ms(),
        }
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
