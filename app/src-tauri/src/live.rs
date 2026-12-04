//! While the app is on screen: a server-sent-events connection that says
//! "something arrived", so it syncs at once. While it's open the server
//! doesn't use FCM for this device; so it's closed the moment the app is
//! hidden (`set(false)`), and push takes over.

use crate::session::Store as SessionStore;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;

static RUNNING: Mutex<Option<watch::Sender<bool>>> = Mutex::new(None);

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
                let mut pending = String::new();
                loop {
                    let chunk = tokio::select! {
                        _ = stop.changed() => return, // dropping the response closes the connection
                        c = response.chunk() => c,
                    };
                    match chunk {
                        Ok(Some(bytes)) => {
                            pending.push_str(&String::from_utf8_lossy(&bytes));
                            while let Some(end) = pending.find("\n\n") {
                                let event: String = pending.drain(..end + 2).collect();
                                if event.lines().any(|l| l.trim() == "event: wake") {
                                    crate::sync_and_emit(&app, data_dir.clone());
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
