//! While the app is on screen: a server-sent-events connection that says
//! "something arrived", so it syncs at once. While it's open the server
//! doesn't use FCM for this device; so it's closed the moment the app is
//! hidden (`set(false)`), and push takes over. The same stream brings
//! `delivered` (✓✓ for your messages) and `typing` (someone else in a chat),
//! which only ever arrive this way.

use crate::session::Store as SessionStore;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;

static RUNNING: Mutex<Option<watch::Sender<bool>>> = Mutex::new(None);

/// Your messages that reached everyone in a group (✓✓).
#[derive(Deserialize)]
struct Delivered {
    group_id: String,
    ids: Vec<String>,
}

/// Someone else in a group is typing.
#[derive(Deserialize)]
struct Typing {
    group_id: String,
    handle: String,
}

#[derive(Clone, Serialize)]
struct TypingEvent {
    chat: String,
    handle: String,
}

/// Take one whole event (up to its blank line) off the front of the buffer.
fn next_frame(pending: &mut Vec<u8>) -> Option<Vec<u8>> {
    let end = pending.windows(2).position(|w| w == b"\n\n")?;
    Some(pending.drain(..end + 2).collect())
}

/// One server-sent event: its name and its data (lines joined).
fn parse(event: &str) -> Option<(&str, String)> {
    let mut name = None;
    let mut data = Vec::new();
    for line in event.lines() {
        if let Some(value) = line.strip_prefix("event:") {
            name = Some(value.trim());
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push(value.trim_start());
        }
    }
    name.map(|n| (n, data.join("\n")))
}

/// Start or stop the live connection.
pub fn set(app: &AppHandle, data_dir: PathBuf, on: bool) {
    let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(stop) = running.take() {
        let _ = stop.send(true);
    }
    if !on {
        return;
    }
    let (stop_tx, stop_rx) = watch::channel(false);
    *running = Some(stop_tx);
    let app = app.clone();
    tauri::async_runtime::spawn(run(app, data_dir, stop_rx));
}

async fn run(app: AppHandle, data_dir: PathBuf, mut stop: watch::Receiver<bool>) {
    let http = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .build()
    {
        Ok(h) => h,
        Err(_) => return,
    };
    let mut backoff = 1u64;
    // Sync once on (re)opening: anything that came while hidden.
    crate::sync_and_emit(&app, data_dir.clone());
    loop {
        if *stop.borrow() {
            return;
        }
        let Some(session) = SessionStore::new(&data_dir).load() else {
            return;
        };
        let request = http
            .get(format!("{}/api/events", session.server))
            .bearer_auth(&session.token)
            .header("Accept", "text/event-stream");
        let connected = tokio::select! {
            _ = stop.changed() => return,
            r = request.send() => r,
        };
        match connected {
            Ok(mut response) if response.status().is_success() => {
                backoff = 1;
                // Bytes, not text: a chunk can end halfway through a character.
                let mut pending: Vec<u8> = Vec::new();
                loop {
                    let chunk = tokio::select! {
                        _ = stop.changed() => return, // dropping the response closes the connection
                        c = response.chunk() => c,
                    };
                    match chunk {
                        Ok(Some(bytes)) => {
                            pending.extend_from_slice(&bytes);
                            while let Some(frame) = next_frame(&mut pending) {
                                let event = String::from_utf8_lossy(&frame);
                                match parse(&event) {
                                    Some(("wake", _)) => crate::sync_and_emit(&app, data_dir.clone()),
                                    Some(("delivered", data)) => {
                                        if let Ok(d) = serde_json::from_str::<Delivered>(&data) {
                                            crate::mark_delivered(&app, data_dir.clone(), d.group_id, d.ids);
                                        }
                                    }
                                    // Straight to the window: nothing to store.
                                    Some(("typing", data)) => {
                                        if let Ok(t) = serde_json::from_str::<Typing>(&data) {
                                            let _ = app.emit("vchat-typing", TypingEvent { chat: t.group_id, handle: t.handle });
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        _ => break, // the server ended the stream; reconnect
                    }
                }
            }
            Ok(response) if response.status() == reqwest::StatusCode::UNAUTHORIZED => return,
            _ => {}
        }
        let wait = Duration::from_secs(backoff);
        // Short: after airplane mode, the outbox should go out within seconds.
        backoff = (backoff * 2).min(8);
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(wait) => {}
        }
        let _ = app.emit("vchat-live", false);
    }
}

#[cfg(test)]
mod tests {
    use super::{next_frame, parse};

    #[test]
    fn events_parse() {
        assert_eq!(parse("event: wake\ndata: {}\n\n"), Some(("wake", "{}".to_string())));
        assert_eq!(
            parse("event: typing\ndata: {\"group_id\":\"g\",\"handle\":\"AveryQuinn\"}\n\n"),
            Some(("typing", r#"{"group_id":"g","handle":"AveryQuinn"}"#.to_string()))
        );
        assert_eq!(parse(": ping\n\n"), None);
    }

    #[test]
    fn a_character_split_across_chunks_survives() {
        let whole = "event: typing\ndata: {\"group_id\":\"g\",\"handle\":\"Zoë\"}\n\nevent: wake";
        let bytes = whole.as_bytes();
        let split = whole.find('ë').unwrap() + 1; // between ë's two bytes
        let mut pending = bytes[..split].to_vec();
        assert_eq!(next_frame(&mut pending), None);
        pending.extend_from_slice(&bytes[split..]);
        let frame = next_frame(&mut pending).unwrap();
        let (_, data) = parse(std::str::from_utf8(&frame).unwrap()).unwrap();
        assert!(data.contains("Zoë"));
        assert_eq!(pending, b"event: wake"); // the next one waits for the rest
    }
}
