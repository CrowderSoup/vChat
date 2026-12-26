//! vChat's app shell: sign in and out, chats, messages, notifications.
//!
//! The window never sees the device token or talks to the network: it calls
//! the commands below, and Rust does the rest. Chats and messages come from
//! the device's vChat core (core.rs), shared with the push service.

mod actions;
mod api;
#[cfg(target_os = "android")]
mod android_keys;
#[cfg(target_os = "android")]
mod android_push;
// Only the Android push service calls into it, so desktop builds don't use it.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
mod background;
mod core;
mod keys;
mod live;
mod session;
mod vtodo;

use api::{Api, Authed, LoginPoll};
use serde::Serialize;
use session::{Session, Store};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use vchat_core::{Chat, ChatSummary, Event, Message};
use tauri_plugin_vchat_push::PushExt;
use tokio::sync::Mutex;

struct AppState {
    api: Api,
    data_dir: PathBuf,
    store: Store,
    /// The sign-in in progress, if any: (device_code, poll interval, deadline).
    pending: Mutex<Option<(String, Duration, Instant)>>,
    /// This device's FCM token reached the server this run.
    push_registered: AtomicBool,
    /// Photos shared into vChat (take_share), the only files shared_photo
    /// will read.
    shared: std::sync::Mutex<Vec<PathBuf>>,
    /// Photos uploaded (upload_photo) for a message not sent yet, by staged
    /// id, with their chat. Their keys never leave Rust.
    staged: std::sync::Mutex<std::collections::HashMap<String, (String, vchat_core::StagedPhoto)>>,
}

#[derive(Serialize)]
pub struct Failure {
    message: String,
}

fn failure(message: impl Into<String>) -> Failure {
    Failure {
        message: message.into(),
    }
}

fn main_window(window: &WebviewWindow) -> Result<(), Failure> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(failure("Unsupported window"))
    }
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Status {
    SignedOut,
    SignedIn {
        user: api::User,
        device: api::Device,
        server: String,
    },
}

fn status_of(session: Option<Session>) -> Status {
    match session {
        Some(s) => Status::SignedIn {
            user: s.user,
            device: s.device,
            server: s.server,
        },
        None => Status::SignedOut,
    }
}

/// Signed in or not, from what's saved on this device.
#[tauri::command]
fn status(window: WebviewWindow, state: State<'_, AppState>) -> Result<Status, Failure> {
    main_window(&window)?;
    Ok(status_of(state.store.load()))
}

/// Ask the server whether this device's token still works. A revoked device
/// is signed out here too; being offline changes nothing.
#[tauri::command]
async fn refresh(window: WebviewWindow, state: State<'_, AppState>) -> Result<Status, Failure> {
    main_window(&window)?;
    let Some(mut session) = state.store.load() else {
        return Ok(Status::SignedOut);
    };
    match state.api.me(&session.token).await {
        Ok(Authed::Ok(me)) => {
            session.user = me.user;
            session.device = me.device;
            let _ = state.store.save(&session);
            Ok(status_of(Some(session)))
        }
        Ok(Authed::Unauthorized) => {
            let _ = state.store.clear();
            Ok(Status::SignedOut)
        }
        Err(_) => Ok(status_of(Some(session))),
    }
}

#[derive(Serialize)]
pub struct SignInStarted {
    user_code: String,
    link: String,
    expires_in: u64,
}

/// Start signing in: get a code from the server and open the approval page
/// in the browser. Then call `sign_in_wait`.
#[tauri::command]
async fn sign_in_start(
    window: WebviewWindow,
    state: State<'_, AppState>,
    name: String,
) -> Result<SignInStarted, Failure> {
    main_window(&window)?;
    let name: String = name.trim().chars().take(80).collect();
    let started = state
        .api
        .login_start(&name, platform_name())
        .await
        .map_err(|_| failure("Couldn't reach vChat. Check your connection and try again."))?;
    *state.pending.lock().await = Some((
        started.device_code,
        Duration::from_secs(started.interval.max(1)),
        Instant::now() + Duration::from_secs(started.expires_in),
    ));
    let _ = open(&window, &started.verification_uri_complete);
    Ok(SignInStarted {
        user_code: started.user_code,
        link: started.verification_uri_complete,
        expires_in: started.expires_in,
    })
}

#[derive(Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum SignInResult {
    SignedIn { user: api::User },
    Denied,
    Expired,
    Cancelled,
}

/// Wait for the sign-in to be approved on the web page.
#[tauri::command]
async fn sign_in_wait(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<SignInResult, Failure> {
    main_window(&window)?;
    loop {
        let Some((code, interval, deadline)) = state.pending.lock().await.clone() else {
            return Ok(SignInResult::Cancelled);
        };
        if Instant::now() >= deadline {
            *state.pending.lock().await = None;
            return Ok(SignInResult::Expired);
        }
        tokio::time::sleep(interval).await;
        // Cancelled (or restarted) while asleep.
        if state.pending.lock().await.as_ref().map(|p| &p.0) != Some(&code) {
            return Ok(SignInResult::Cancelled);
        }
        // Offline for a moment: keep waiting until the deadline.
        let Ok(poll) = state.api.login_poll(&code).await else {
            continue;
        };
        match poll {
            LoginPoll::Pending => continue,
            LoginPoll::Denied => {
                *state.pending.lock().await = None;
                return Ok(SignInResult::Denied);
            }
            LoginPoll::Expired => {
                *state.pending.lock().await = None;
                return Ok(SignInResult::Expired);
            }
            LoginPoll::Approved {
                token,
                user,
                device,
            } => {
                *state.pending.lock().await = None;
                let session = Session {
                    server: api::server_url(),
                    token,
                    user: user.clone(),
                    device,
                };
                state
                    .store
                    .save(&session)
                    .map_err(|_| failure("Signed in, but couldn't save it on this device."))?;
                register_push(window.app_handle().clone());
                // Make this device's key and register it, in the background.
                sync_and_emit(window.app_handle(), state.data_dir.clone());
                return Ok(SignInResult::SignedIn { user });
            }
        }
    }
}

#[tauri::command]
async fn sign_in_cancel(window: WebviewWindow, state: State<'_, AppState>) -> Result<(), Failure> {
    main_window(&window)?;
    *state.pending.lock().await = None;
    Ok(())
}

/// Open the approval page again (the person closed the browser).
#[tauri::command]
fn open_link(window: WebviewWindow, url: String) -> Result<(), Failure> {
    main_window(&window)?;
    // Only the server's own pages.
    if !url.starts_with(&format!("{}/", api::server_url())) {
        return Err(failure("Not a vChat link"));
    }
    open(&window, &url).map_err(|_| failure("Couldn't open the browser"))
}

/// Sign this device out: the server forgets its token, and so does this
/// device. Works offline too (the server side then waits for the admin).
#[tauri::command]
async fn sign_out(
    window: WebviewWindow,
    state: State<'_, AppState>,
    vtodo: State<'_, vtodo::Vtodo>,
) -> Result<Status, Failure> {
    main_window(&window)?;
    live::set(window.app_handle(), state.data_dir.clone(), false);
    if let Some(session) = state.store.load() {
        let _ = state.api.sign_out(&session.token).await;
    }
    // vTodo too: revoked (best effort) and forgotten, before the rest goes.
    vtodo.disconnect().await;
    let dir = state.data_dir.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || core::forget(&dir)).await;
    // Chat names live on in notifications and shortcuts otherwise, and
    // shared photos in the cache.
    forget_shared(&state);
    discard_staged(&state, None);
    let app = window.app_handle().clone();
    let _ = tauri::async_runtime::spawn_blocking(move || app.push().forget_chats()).await;
    state
        .store
        .clear()
        .map_err(|_| failure("Couldn't sign out on this device"))?;
    Ok(Status::SignedOut)
}

// --- notifications (M1) -----------------------------------------------------

#[derive(Serialize)]
pub struct PushStatus {
    /// This platform gets push at all (Android, for now).
    supported: bool,
    /// Android lets vChat show notifications.
    granted: bool,
    /// The server knows where to wake this device.
    registered: bool,
}

async fn push_status_of(app: &AppHandle) -> PushStatus {
    let handle = app.clone();
    let granted = tauri::async_runtime::spawn_blocking(move || handle.push().permission().unwrap_or(false))
        .await
        .unwrap_or(false);
    PushStatus {
        supported: cfg!(target_os = "android"),
        granted,
        registered: app.state::<AppState>().push_registered.load(Ordering::Relaxed),
    }
}

/// Get this install's FCM token and give it to the server, in the background.
fn register_push(app: AppHandle) {
    if !cfg!(target_os = "android") {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let handle = app.clone();
        let Ok(Ok(fcm_token)) = tauri::async_runtime::spawn_blocking(move || handle.push().token()).await else {
            return;
        };
        let state = app.state::<AppState>();
        let Some(session) = state.store.load() else {
            return;
        };
        if let Ok(Authed::Ok(())) = state.api.set_push_token(&session.token, &fcm_token).await {
            state.push_registered.store(true, Ordering::Relaxed);
        }
    });
}

#[tauri::command]
async fn push_status(window: WebviewWindow) -> Result<PushStatus, Failure> {
    main_window(&window)?;
    Ok(push_status_of(window.app_handle()).await)
}

/// Ask for the notification permission, and register for wake-ups.
#[tauri::command]
async fn push_enable(window: WebviewWindow) -> Result<PushStatus, Failure> {
    main_window(&window)?;
    let app = window.app_handle().clone();
    let handle = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || handle.push().request_permission()).await;
    register_push(app.clone());
    Ok(push_status_of(&app).await)
}

/// The server wakes this device with a test notification in `delay` seconds.
#[tauri::command]
async fn push_test(
    window: WebviewWindow,
    state: State<'_, AppState>,
    delay: u64,
) -> Result<serde_json::Value, Failure> {
    main_window(&window)?;
    let Some(session) = state.store.load() else {
        return Err(failure("Sign in first"));
    };
    match state.api.test_push(&session.token, delay.min(60)).await {
        Ok(Authed::Ok(result)) => Ok(result),
        Ok(Authed::Unauthorized) => Err(failure("This phone was signed out")),
        Err(_) => Err(failure("Couldn't reach vChat")),
    }
}

// --- chats (M3) ------------------------------------------------------------

/// Run a core call off the async threads (it blocks on the network and disk).
async fn blocking<T: Send + 'static>(
    dir: PathBuf,
    f: impl FnOnce(&mut vchat_core::Client<keys::AppSigner>) -> Result<T, vchat_core::Error> + Send + 'static,
) -> Result<T, Failure> {
    tauri::async_runtime::spawn_blocking(move || core::with(&dir, f))
        .await
        .map_err(|_| failure("Something went wrong"))?
        .map_err(failure)
}

/// Sync in the background and tell the window something may have changed.
pub(crate) fn sync_and_emit(app: &AppHandle, dir: PathBuf) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = blocking(dir.clone(), |client| {
            let before = background::pending_ids(client);
            let events = client.sync()?;
            let mut notices = background::notices_for(client, &events)?;
            notices.extend(background::device_notices(client, &before));
            Ok((events, notices))
        })
        .await;
        match result {
            Ok((events, notices)) => {
                // Tell first; saving photos can mean downloading them.
                notify_desktop(&app, notices);
                let _ = app.emit("vchat-changed", &events);
                auto_save(&app, dir, &events).await;
            }
            Err(e) => {
                let _ = app.emit("vchat-sync-failed", e.message);
            }
        }
    });
}

/// Desktop: notify about new messages while the window isn't in front.
/// (Android notifies from the push service instead.)
fn notify_desktop(app: &AppHandle, notices: Vec<background::Notice>) {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_notification::NotificationExt;
        let focused = app
            .get_webview_window("main")
            .and_then(|w| w.is_focused().ok())
            .unwrap_or(false);
        if focused {
            return;
        }
        for notice in notices {
            let _ = app.notification().builder().title(&notice.title).body(&notice.body).show();
        }
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = (app, notices);
}

/// New photos in chats set to "save photos to phone" go to the gallery
/// (every one of a message's photos).
async fn auto_save(app: &AppHandle, dir: PathBuf, events: &[Event]) {
    let photos: Vec<(String, usize)> = events
        .iter()
        .filter_map(|e| match e {
            Event::Message { message } if !message.outgoing => {
                Some((0..message.photos.len()).map(|i| (message.id.clone(), i)).collect::<Vec<_>>())
            }
            _ => None,
        })
        .flatten()
        .collect();
    for (id, index) in photos {
        let fetch = blocking(dir.clone(), move |client| {
            let message = client.message(&id)?.ok_or(vchat_core::Error::NoSuchChat)?;
            if !client.chat_info(&message.chat)?.save_photos {
                return Ok(None);
            }
            client.photo_fetch(&id, index).map(Some)
        })
        .await;
        let Ok(Some(fetch)) = fetch else { continue };
        if let Ok(path) = run_fetch(fetch).await {
            let handle = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || handle.push().save_image(&path)).await;
        }
    }
}

/// The server says these messages of yours reached everyone: mark them ✓✓
/// and tell the window.
pub(crate) fn mark_delivered(app: &AppHandle, dir: PathBuf, chat: String, ids: Vec<String>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Ok(events) = blocking(dir, move |client| client.mark_delivered(Some(&chat), &ids)).await {
            if !events.is_empty() {
                let _ = app.emit("vchat-changed", events);
            }
        }
    });
}

/// Flush the outbox in the background, then tell the window.
fn flush_and_emit(app: &AppHandle, dir: PathBuf) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if blocking(dir, |client| client.flush_outbox()).await.is_ok() {
            let _ = app.emit("vchat-changed", ());
        }
    });
}

#[tauri::command]
async fn chats(window: WebviewWindow, state: State<'_, AppState>) -> Result<Vec<ChatSummary>, Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), |client| client.chat_summaries()).await
}

/// A chat's messages; opening it marks it read.
#[tauri::command]
async fn messages(window: WebviewWindow, state: State<'_, AppState>, chat: String) -> Result<Vec<Message>, Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| {
        client.mark_read(&chat)?;
        client.messages(&chat)
    })
    .await
}

/// The window opened a chat: clear its notification, and refresh its
/// shortcut so chats you use show up in the share sheet. (Not on every
/// reload of its messages.)
#[tauri::command]
async fn opened_chat(window: WebviewWindow, state: State<'_, AppState>, chat: String) -> Result<(), Failure> {
    main_window(&window)?;
    let info = blocking(state.data_dir.clone(), move |client| client.chat_info(&chat)).await?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let name = info.title.clone().or(info.peer_handle.clone()).unwrap_or_default();
        app.push().opened_chat(&info.id, &name, info.kind == "channel")
    });
    Ok(())
}

#[tauri::command]
async fn start_dm(window: WebviewWindow, state: State<'_, AppState>, handle: String) -> Result<Chat, Failure> {
    main_window(&window)?;
    let handle = handle.trim().trim_start_matches('@').to_string();
    if handle.is_empty() {
        return Err(failure("Type their handle"));
    }
    blocking(state.data_dir.clone(), move |client| client.start_dm(&handle)).await
}

/// Queue a message (shown at once as pending) and send it in the background.
#[tauri::command]
async fn send(
    window: WebviewWindow,
    state: State<'_, AppState>,
    chat: String,
    text: String,
    link: Option<vchat_core::LinkPreview>,
    reply_to: Option<String>,
) -> Result<Message, Failure> {
    main_window(&window)?;
    let text = text.trim().to_string();
    if text.is_empty() || text.len() > 20_000 {
        return Err(failure("Messages can be up to 20,000 characters"));
    }
    let message = blocking(state.data_dir.clone(), move |client| {
        client.queue_text_with_link(&chat, &text, link, reply_to.as_deref())
    })
    .await?;
    flush_and_emit(window.app_handle(), state.data_dir.clone());
    Ok(message)
}

/// "I'm typing" in a chat, for the others' open apps. The window calls this
/// at most every few seconds while you type, and not at all when "Show when
/// I'm typing" is off. Best effort: no error if it doesn't get there.
#[tauri::command]
async fn typing(window: WebviewWindow, state: State<'_, AppState>, chat: String) -> Result<(), Failure> {
    main_window(&window)?;
    if let Some(session) = state.store.load() {
        let _ = state.api.typing(&session.token, &chat).await;
    }
    Ok(())
}

// --- spaces, channels, photos (M4) --------------------------------------------

#[tauri::command]
async fn spaces(window: WebviewWindow, state: State<'_, AppState>) -> Result<Vec<Chat>, Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), |client| client.spaces()).await
}

#[tauri::command]
async fn create_space(window: WebviewWindow, state: State<'_, AppState>, name: String) -> Result<Chat, Failure> {
    main_window(&window)?;
    let name = name.trim().to_string();
    if name.is_empty() || name.len() > 60 {
        return Err(failure("Give the space a name"));
    }
    blocking(state.data_dir.clone(), move |client| client.create_space(&name)).await
}

#[tauri::command]
async fn create_channel(
    window: WebviewWindow,
    state: State<'_, AppState>,
    space: String,
    name: String,
) -> Result<Chat, Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.create_channel(&space, &name)).await
}

#[tauri::command]
async fn invite(window: WebviewWindow, state: State<'_, AppState>, space: String, handle: String) -> Result<bool, Failure> {
    main_window(&window)?;
    let handle = handle.trim().trim_start_matches('@').to_string();
    // false: they haven't installed vChat yet; added once they do.
    let added = blocking(state.data_dir.clone(), move |client| client.add_to_space(&space, &handle)).await?;
    let _ = window.app_handle().emit("vchat-changed", ());
    Ok(added)
}

/// Leave a chat (a space: every channel too), on all your devices.
#[tauri::command]
async fn leave_chat(window: WebviewWindow, state: State<'_, AppState>, chat: String) -> Result<(), Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.leave_chat(&chat)).await?;
    let _ = window.app_handle().emit("vchat-changed", ());
    Ok(())
}

/// Who's invited to a chat but hasn't installed vChat yet.
#[tauri::command]
async fn waiting(window: WebviewWindow, state: State<'_, AppState>, chat: String) -> Result<Vec<String>, Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.waiting_for(&chat)).await
}

#[tauri::command]
async fn members(window: WebviewWindow, state: State<'_, AppState>, space: String) -> Result<Vec<String>, Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.space_members(&space)).await
}

#[tauri::command]
async fn chat_info(window: WebviewWindow, state: State<'_, AppState>, chat: String) -> Result<Chat, Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.chat_info(&chat)).await
}

#[tauri::command]
async fn rename(window: WebviewWindow, state: State<'_, AppState>, chat: String, title: String) -> Result<Chat, Failure> {
    main_window(&window)?;
    let renamed = blocking(state.data_dir.clone(), move |client| client.rename(&chat, &title)).await?;
    let _ = window.app_handle().emit("vchat-changed", ());
    Ok(renamed)
}

#[tauri::command]
async fn set_notify(window: WebviewWindow, state: State<'_, AppState>, chat: String, mode: String) -> Result<(), Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.set_notify(&chat, &mode)).await
}

#[tauri::command]
async fn set_save_photos(window: WebviewWindow, state: State<'_, AppState>, chat: String, on: bool) -> Result<(), Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.set_save_photos(&chat, on)).await
}

fn unbase64(value: &str) -> Result<Vec<u8>, Failure> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(value)
        .map_err(|_| failure("That photo didn't come through"))
}

/// Download (if need be) and decrypt a photo, without holding the core:
/// syncs and sends carry on while the bytes travel.
async fn run_fetch(fetch: vchat_core::PhotoFetch) -> Result<PathBuf, Failure> {
    tauri::async_runtime::spawn_blocking(move || fetch.run())
        .await
        .map_err(|_| failure("Something went wrong"))?
        .map_err(|e| failure(e.to_string()))
}

async fn photo_path(dir: PathBuf, message: String, index: usize) -> Result<PathBuf, Failure> {
    let fetch = blocking(dir, move |client| client.photo_fetch(&message, index)).await?;
    run_fetch(fetch).await
}

/// One photo the window resized and re-encoded (JPEG, no metadata,
/// base64), or a GIF as it came (`mime` "image/gif"), for a message in `chat`: encrypted and uploaded now, kept here
/// until send_photos puts it in a message (or discard_photos drops it).
/// Returns its staged id. One photo per call, so only one photo's bytes
/// cross from the window at a time.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn upload_photo(
    window: WebviewWindow,
    state: State<'_, AppState>,
    chat: String,
    jpeg: String,
    width: u32,
    height: u32,
    preview: String,
    mime: Option<String>,
) -> Result<String, Failure> {
    main_window(&window)?;
    let (jpeg, preview) = (unbase64(&jpeg)?, unbase64(&preview)?);
    if mime.as_deref().is_some_and(|m| m != "image/jpeg") && jpeg.len() > GIF_MAX {
        return Err(failure("That GIF is too big to send as a GIF (8 MB at most)."));
    }
    // Never waits for the core: a sync (there's one each time you come back
    // from the camera) can hold it for seconds. send_photos checks the chat.
    let session = state.store.load().ok_or_else(|| failure("not signed in"))?;
    let db = state.data_dir.join(core::DB_FILE);
    let staged = tauri::async_runtime::spawn_blocking(move || {
        photo_uploader(&db, &session)?.upload_as(&jpeg, mime.as_deref(), width, height, &preview)
    })
        .await
        .map_err(|_| failure("Something went wrong"))?
        .map_err(|e| failure(format!("Couldn't upload the photo. {e}")))?;
    let id = staged.id.clone();
    lock(&state.staged).insert(id.clone(), (chat, staged));
    Ok(id)
}

/// This sign-in's uploader, kept so photos share its connections.
fn photo_uploader(db: &Path, session: &Session) -> Result<vchat_core::PhotoUploader, vchat_core::Error> {
    static KEPT: std::sync::Mutex<Option<(String, vchat_core::PhotoUploader)>> = std::sync::Mutex::new(None);
    let mut kept = lock(&KEPT);
    if let Some((token, uploader)) = kept.as_ref() {
        if *token == session.token {
            return Ok(uploader.clone());
        }
    }
    let uploader = vchat_core::PhotoUploader::new(db, &session.server, &session.token)?;
    *kept = Some((session.token.clone(), uploader.clone()));
    Ok(uploader)
}

/// The biggest GIF sent as itself (bigger ones go as a still photo).
const GIF_MAX: usize = 8 * 1024 * 1024;

fn lock<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Drop staged photos (these ids, or all): their JPEGs go.
fn discard_staged(state: &AppState, ids: Option<&[String]>) {
    let dropped: Vec<vchat_core::StagedPhoto> = {
        let mut staged = lock(&state.staged);
        match ids {
            Some(ids) => ids.iter().filter_map(|id| staged.remove(id)).map(|(_, p)| p).collect(),
            None => staged.drain().map(|(_, (_, p))| p).collect(),
        }
    };
    for photo in dropped {
        photo.discard();
    }
}

/// Photos uploaded for a message that won't be sent after all.
#[tauri::command]
fn discard_photos(window: WebviewWindow, state: State<'_, AppState>, staged: Vec<String>) -> Result<(), Failure> {
    main_window(&window)?;
    discard_staged(&state, Some(&staged));
    Ok(())
}

/// Uploaded photos (upload_photo) as one message, with the caption, maybe
/// quoting another message; sent in the background. If it can't be
/// queued, the photos stay staged to try again.
#[tauri::command]
async fn send_photos(
    window: WebviewWindow,
    state: State<'_, AppState>,
    chat: String,
    staged: Vec<String>,
    caption: String,
    reply_to: Option<String>,
) -> Result<Message, Failure> {
    main_window(&window)?;
    let caption = caption.trim().to_string();
    if caption.len() > 20_000 {
        return Err(failure("Captions can be up to 20,000 characters"));
    }
    let unique: std::collections::BTreeSet<&String> = staged.iter().collect();
    if staged.is_empty() || staged.len() > vchat_core::envelope::MAX_PHOTOS || unique.len() != staged.len() {
        return Err(failure("Send up to 10 photos at a time"));
    }
    let photos: Vec<vchat_core::StagedPhoto> = {
        let mut map = lock(&state.staged);
        if staged.iter().any(|id| map.get(id).is_none_or(|(c, _)| *c != chat)) {
            return Err(failure("Those photos need uploading again"));
        }
        staged.iter().filter_map(|id| map.remove(id)).map(|(_, p)| p).collect()
    };
    let result = blocking(state.data_dir.clone(), {
        let (chat, photos) = (chat.clone(), photos.clone());
        move |client| client.queue_staged_photos(&chat, &photos, &caption, reply_to.as_deref())
    })
    .await;
    match result {
        Ok(message) => {
            flush_and_emit(window.app_handle(), state.data_dir.clone());
            Ok(message)
        }
        Err(e) => {
            let mut map = lock(&state.staged);
            for photo in photos {
                map.insert(photo.id.clone(), (chat.clone(), photo));
            }
            Err(e)
        }
    }
}

/// A photo (`index` of a message's several), as a data: URL for an <img>.
#[tauri::command]
async fn photo(
    window: WebviewWindow,
    state: State<'_, AppState>,
    message: String,
    index: Option<usize>,
) -> Result<String, Failure> {
    use base64::Engine;
    main_window(&window)?;
    let path = photo_path(state.data_dir.clone(), message, index.unwrap_or(0)).await?;
    let jpeg = tauri::async_runtime::spawn_blocking(move || std::fs::read(path))
        .await
        .map_err(|_| failure("Something went wrong"))?
        .map_err(|_| failure("Couldn't read the photo"))?;
    // Labelled by its bytes, so a GIF is a GIF (and plays) whatever the
    // message said; anything else as before.
    let mime = vchat_core::photo::sniff(&jpeg).unwrap_or("image/jpeg");
    Ok(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(jpeg)
    ))
}

/// "Save to phone": into the gallery (Pictures/vChat).
#[tauri::command]
async fn save_photo(
    window: WebviewWindow,
    state: State<'_, AppState>,
    message: String,
    index: Option<usize>,
) -> Result<(), Failure> {
    main_window(&window)?;
    let path = photo_path(state.data_dir.clone(), message, index.unwrap_or(0)).await?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || app.push().save_image(&path))
        .await
        .map_err(|_| failure("Couldn't save it"))?
        .map_err(|_| failure("Couldn't save it to the gallery"))
}

/// React to a message (again with the same emoji: take it back).
#[tauri::command]
async fn react(window: WebviewWindow, state: State<'_, AppState>, message: String, emoji: String) -> Result<Message, Failure> {
    main_window(&window)?;
    let emoji = emoji.trim().to_string();
    if emoji.is_empty() || emoji.chars().count() > 32 {
        return Err(failure("Pick one emoji"));
    }
    let reacted = blocking(state.data_dir.clone(), move |client| client.react(&message, &emoji)).await?;
    flush_and_emit(window.app_handle(), state.data_dir.clone());
    Ok(reacted)
}

// --- your devices (M5) ---------------------------------------------------------

/// "android", "linux" or "macos": the window lays itself out for it, and a
/// desktop keeps its live connection while minimised (it has no push).
#[tauri::command]
fn platform() -> &'static str {
    self::platform_name()
}

#[derive(Serialize)]
pub struct LinkStatus {
    /// This device's code, to compare with your other device's prompt.
    code: String,
    /// Signed in, but your other device hasn't let it into your chats yet.
    awaiting: bool,
    pending: Vec<vchat_core::PendingDevice>,
}

#[tauri::command]
async fn link_status(window: WebviewWindow, state: State<'_, AppState>) -> Result<LinkStatus, Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), |client| {
        let pending = client.refresh_own_devices().unwrap_or_default();
        Ok(LinkStatus {
            code: client.own_link_code(),
            awaiting: client.awaiting_approval()?,
            pending,
        })
    })
    .await
}

/// Your other devices, for You › Your other devices (reject_device removes one).
#[tauri::command]
async fn own_devices(window: WebviewWindow, state: State<'_, AppState>) -> Result<Vec<vchat_core::OwnDevice>, Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), |client| client.own_devices()).await
}

#[tauri::command]
async fn approve_device(window: WebviewWindow, state: State<'_, AppState>, device: String) -> Result<(), Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.approve_device(&device)).await
}

#[tauri::command]
async fn reject_device(window: WebviewWindow, state: State<'_, AppState>, device: String) -> Result<(), Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.reject_device(&device)).await
}

#[tauri::command]
async fn retry(window: WebviewWindow, state: State<'_, AppState>, message: String) -> Result<(), Failure> {
    main_window(&window)?;
    blocking(state.data_dir.clone(), move |client| client.retry(&message)).await?;
    let _ = window.app_handle().emit("vchat-changed", ());
    Ok(())
}

#[tauri::command]
async fn sync_now(window: WebviewWindow, state: State<'_, AppState>) -> Result<(), Failure> {
    main_window(&window)?;
    sync_and_emit(window.app_handle(), state.data_dir.clone());
    Ok(())
}

/// Android's font size setting (1.0 elsewhere): the page scales its text by it.
#[tauri::command]
async fn font_scale(window: WebviewWindow) -> Result<f64, Failure> {
    main_window(&window)?;
    let app = window.app_handle().clone();
    Ok(tauri::async_runtime::spawn_blocking(move || app.push().font_scale())
        .await
        .unwrap_or(1.0))
}

/// The chat a tapped notification asked to open, if any (once).
#[tauri::command]
async fn take_open_chat(window: WebviewWindow) -> Result<Option<String>, Failure> {
    main_window(&window)?;
    let app = window.app_handle().clone();
    Ok(tauri::async_runtime::spawn_blocking(move || app.push().take_open_chat())
        .await
        .unwrap_or(None))
}

/// What another app shared into vChat, once: the chat picked in the share
/// sheet (if any), text, and photos (paths for shared_photo). `skipped`:
/// photos left out for being too big.
#[derive(Serialize)]
struct SharedIn {
    chat: Option<String>,
    text: String,
    photos: Vec<String>,
    skipped: u32,
}

/// Delete the shared photos the window hasn't read (yet), and stop serving them.
fn forget_shared(state: &AppState) {
    let old = std::mem::take(&mut *state.shared.lock().unwrap_or_else(|e| e.into_inner()));
    for path in old {
        let _ = std::fs::remove_file(path);
    }
}

#[tauri::command]
async fn take_share(window: WebviewWindow, state: State<'_, AppState>) -> Result<Option<SharedIn>, Failure> {
    main_window(&window)?;
    let app = window.app_handle().clone();
    let shared = tauri::async_runtime::spawn_blocking(move || app.push().take_share())
        .await
        .unwrap_or(None);
    let Some(shared) = shared else { return Ok(None) };
    // A new share replaces one still waiting.
    forget_shared(&state);
    *state.shared.lock().unwrap_or_else(|e| e.into_inner()) = shared.files.iter().map(PathBuf::from).collect();
    Ok(Some(SharedIn {
        chat: Some(shared.chat).filter(|c| !c.is_empty()),
        text: shared.text,
        photos: shared.files,
        skipped: shared.skipped,
    }))
}

/// Pictures a keyboard inserted (Gboard's GIFs: Android's commitContent),
/// copied into the cache by Kotlin; paths for shared_photo, like a share's.
/// The window asks when Kotlin says there's something
/// (`vchat-received-content`), and puts them in the open chat's tray.
#[tauri::command]
async fn take_received(window: WebviewWindow, state: State<'_, AppState>) -> Result<Vec<String>, Failure> {
    main_window(&window)?;
    let app = window.app_handle().clone();
    let files = tauri::async_runtime::spawn_blocking(move || app.push().take_received())
        .await
        .unwrap_or_default();
    // Alongside a share's photos (if any are still waiting), not instead.
    lock(&state.shared).extend(files.iter().map(PathBuf::from));
    Ok(files)
}

/// The share was cancelled ("Send to…" closed): delete its photos.
#[tauri::command]
fn drop_share(window: WebviewWindow, state: State<'_, AppState>) -> Result<(), Failure> {
    main_window(&window)?;
    forget_shared(&state);
    Ok(())
}

/// The most one shared photo may be (Kotlin copies no more than this).
const SHARED_PHOTO_MAX: u64 = 15 * 1024 * 1024;

#[derive(Serialize)]
struct SharedPhoto {
    mime: String,
    data: String,
}

/// A shared photo's bytes (base64), read once and then deleted. Only the
/// files take_share handed out.
#[tauri::command]
async fn shared_photo(window: WebviewWindow, state: State<'_, AppState>, path: String) -> Result<SharedPhoto, Failure> {
    use base64::Engine;
    main_window(&window)?;
    let path = PathBuf::from(path);
    {
        let mut allowed = state.shared.lock().unwrap_or_else(|e| e.into_inner());
        let Some(at) = allowed.iter().position(|p| *p == path) else {
            return Err(failure("That photo is gone. Share it again."));
        };
        allowed.remove(at);
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let bytes = match std::fs::metadata(&path) {
            Ok(meta) if meta.len() > SHARED_PHOTO_MAX => Err(None),
            _ => std::fs::read(&path).map_err(Some),
        };
        let _ = std::fs::remove_file(&path);
        bytes
    })
    .await
    .map_err(|_| failure("Couldn't read the photo"))?
    .map_err(|e| match e {
        None => failure("That photo is too big to send (15 MB at most)."),
        Some(_) => failure("Couldn't read the photo"),
    })?;
    Ok(SharedPhoto {
        mime: sniff_image(&bytes).into(),
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

/// The image type from its first bytes, for the window to decode it.
fn sniff_image(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(b"\x89PNG") {
        "image/png"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.len() > 12 && &bytes[4..8] == b"ftyp" {
        "image/heic"
    } else {
        "application/octet-stream"
    }
}

/// The app came to the front (true) or went to the background (false).
#[tauri::command]
fn set_live(window: WebviewWindow, state: State<'_, AppState>, on: bool) -> Result<(), Failure> {
    main_window(&window)?;
    let on = on && state.store.load().is_some();
    live::set(window.app_handle(), state.data_dir.clone(), on);
    Ok(())
}

/// A link's card, fetched by this device (the sender): title, description,
/// site, and the image as served, for the window to shrink. `None` when the
/// page has nothing to show.
#[tauri::command]
async fn link_preview(window: WebviewWindow, url: String) -> Result<Option<vchat_core::link::Page>, Failure> {
    main_window(&window)?;
    let page = tauri::async_runtime::spawn_blocking(move || vchat_core::link::fetch(&url).ok())
        .await
        .map_err(|_| failure("Couldn't load the preview"))?;
    Ok(page)
}

/// Open a link from a message in the browser.
#[tauri::command]
fn open_web(window: WebviewWindow, url: String) -> Result<(), Failure> {
    main_window(&window)?;
    if !vchat_core::link::is_web_url(&url) {
        return Err(failure("Only web links open"));
    }
    open(&window, &url).map_err(|_| failure("Couldn't open the browser"))
}

fn open(window: &WebviewWindow, url: &str) -> Result<(), tauri_plugin_opener::Error> {
    use tauri_plugin_opener::OpenerExt;
    window.opener().open_url(url, None::<&str>)
}

fn platform_name() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

/// Rust's logs to logcat (tag "vChat") on Android. Never log a token.
pub(crate) fn init_logging() {
    #[cfg(target_os = "android")]
    android_logger::init_once(
        android_logger::Config::default()
            .with_max_level(log::LevelFilter::Info)
            .with_tag("vChat"),
    );
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_logging();
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_vchat_push::init())
        .plugin(tauri_plugin_vchat_actions::init());
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_notification::init());
    builder
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            // Uploaded last run but never sent: nothing refers to them now.
            vchat_core::clear_staged_photos(&dir.join(core::DB_FILE));
            let signed_in = Store::new(&dir).load().is_some();
            app.manage(AppState {
                api: Api::new()?,
                data_dir: dir.clone(),
                store: Store::new(&dir),
                pending: Mutex::new(None),
                push_registered: AtomicBool::new(false),
                shared: std::sync::Mutex::new(Vec::new()),
                staged: std::sync::Mutex::new(Default::default()),
            });
            app.manage(vtodo::Vtodo::new(&dir)?);
            // FCM tokens change; refresh the server's copy on every start.
            if signed_in {
                register_push(app.handle().clone());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            status,
            refresh,
            sign_in_start,
            sign_in_wait,
            sign_in_cancel,
            open_link,
            sign_out,
            push_status,
            push_enable,
            push_test,
            chats,
            messages,
            start_dm,
            send,
            typing,
            retry,
            sync_now,
            set_live,
            take_open_chat,
            take_share,
            drop_share,
            shared_photo,
            take_received,
            opened_chat,
            font_scale,
            spaces,
            create_space,
            create_channel,
            invite,
            members,
            chat_info,
            rename,
            set_notify,
            set_save_photos,
            upload_photo,
            send_photos,
            discard_photos,
            photo,
            save_photo,
            react,
            platform,
            link_status,
            own_devices,
            approve_device,
            reject_device,
            waiting,
            leave_chat,
            link_preview,
            open_web,
            actions::extract_entities,
            actions::open_calendar,
            actions::open_map,
            vtodo::vtodo_status,
            vtodo::vtodo_connect_start,
            vtodo::vtodo_connect_open,
            vtodo::vtodo_connect_wait,
            vtodo::vtodo_connect_cancel,
            vtodo::vtodo_disconnect,
            vtodo::vtodo_workspaces,
            vtodo::vtodo_projects,
            vtodo::vtodo_add_task
        ])
        .run(tauri::generate_context!())
        .expect("error while running vChat");
}

#[cfg(test)]
mod tests {
    #[test]
    fn shared_photos_are_sniffed() {
        assert_eq!(super::sniff_image(&[0xff, 0xd8, 0xff, 0xe0]), "image/jpeg");
        assert_eq!(super::sniff_image(b"\x89PNG\r\n\x1a\n"), "image/png");
        assert_eq!(super::sniff_image(b"RIFF\0\0\0\0WEBPVP8 "), "image/webp");
        assert_eq!(super::sniff_image(b"nope"), "application/octet-stream");
    }

    /// Tauri decodes the window icon as 8-bit RGBA; a 16-bit PNG panics at
    /// startup ("invalid icon"), before the window ever shows (v0.1.1 on
    /// Android). The PNG header: bit depth at byte 24, colour type at 25 (6 = RGBA).
    #[test]
    fn icons_are_8_bit_rgba() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("icons");
        let mut files = vec![dir.join("icon.png")];
        for entry in std::fs::read_dir(dir.join("android")).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|e| e == "png") {
                files.push(path);
            }
        }
        for path in files {
            let bytes = std::fs::read(&path).unwrap();
            assert_eq!(&bytes[12..16], b"IHDR", "{path:?} isn't a PNG");
            assert_eq!((bytes[24], bytes[25]), (8, 6), "{path:?} must be 8-bit RGBA");
        }
    }
}
