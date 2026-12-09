//! vTodo, for "Add task" (design screens 15 and 17).
//!
//! vChat connects once with OAuth's device sign-in (RFC 8628, public client
//! `vchat`, scope `tasks`): a code, approved in the browser, the same shape
//! as signing vChat in. The access and refresh tokens stay here in Rust, in
//! a private file next to the device token (session.rs); the window never
//! sees them, and they're never logged. Access tokens last an hour; they're
//! refreshed ahead of expiry and again on a 401.
//!
//! vTodo rotates refresh tokens for device sign-ins: each refresh hands back
//! a new one and the old one stops working (sending an old one again counts
//! as theft and revokes the connection). So refreshes happen one at a time,
//! and the new pair is saved before its access token is used.

use crate::{failure, main_window, Failure};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::collections::HashMap;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{State, WebviewWindow};
use tokio::sync::Mutex;

const CLIENT_ID: &str = "vchat";
const SCOPE: &str = "tasks";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// Refresh this long before the access token runs out.
const EARLY: u64 = 60;
const FILE: &str = "vtodo.json";

/// Compiled in, like the vChat server: `VTODO_SERVER=http://10.0.2.2:8001`
/// points a build at a laptop.
pub fn base_url() -> String {
    option_env!("VTODO_SERVER")
        .unwrap_or("https://vtodo.crowdersoup.com")
        .trim_end_matches('/')
        .to_string()
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// What's kept on this device once connected.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    /// Unix seconds.
    pub expires_at: u64,
    /// The vTodo account: new tasks are assigned to it.
    pub user_id: i64,
    pub username: String,
}

impl Tokens {
    fn fresh(&self, now: u64) -> bool {
        now + EARLY < self.expires_at
    }

    /// After a refresh. vTodo rotates refresh tokens, so the response carries
    /// a new one; should one ever come without, the old one is kept.
    fn refreshed(&self, response: TokenResponse, now: u64) -> Tokens {
        Tokens {
            access_token: response.access_token,
            refresh_token: response.refresh_token.or_else(|| self.refresh_token.clone()),
            expires_at: now + response.expires_in.unwrap_or(3600),
            user_id: self.user_id,
            username: self.username.clone(),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub expires_in: Option<u64>,
    pub refresh_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OAuthError {
    error: String,
}

#[derive(Debug, Deserialize)]
struct DeviceAuthorization {
    device_code: String,
    user_code: String,
    verification_uri_complete: String,
    expires_in: u64,
    #[serde(default = "five")]
    interval: u64,
}

fn five() -> u64 {
    5
}

/// GET /api/v1/me/: the account a device sign-in belongs to.
#[derive(Debug, Deserialize)]
struct Me {
    id: i64,
    username: String,
}

/// One answer while waiting for the approval.
#[derive(Debug)]
pub enum Poll {
    Pending,
    SlowDown,
    Denied,
    Expired,
    Approved(TokenResponse),
}

/// RFC 8628 section 3.5: the token endpoint's answer while polling.
pub fn poll_result(status: u16, body: &[u8]) -> Result<Poll> {
    if status == 200 {
        return Ok(Poll::Approved(serde_json::from_slice(body)?));
    }
    let Ok(error) = serde_json::from_slice::<OAuthError>(body) else {
        bail!("vTodo said {status}");
    };
    Ok(match error.error.as_str() {
        "authorization_pending" => Poll::Pending,
        "slow_down" => Poll::SlowDown,
        "access_denied" => Poll::Denied,
        "expired_token" => Poll::Expired,
        other => bail!("vTodo said {other}"),
    })
}

struct Store {
    path: PathBuf,
}

impl Store {
    fn load(&self) -> Option<Tokens> {
        serde_json::from_slice(&std::fs::read(&self.path).ok()?).ok()
    }

    fn save(&self, tokens: &Tokens) -> Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.path.with_extension("tmp");
        crate::session::write_private(&tmp, &serde_json::to_vec(tokens)?)?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }

    fn clear(&self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Signing out of vChat forgets the vTodo connection on this device too.
pub fn forget(data_dir: &Path) {
    let path = data_dir.join(FILE);
    bump(&path);
    let _ = std::fs::remove_file(path);
}

/// How many times each token file has been forgotten (Disconnect, signing
/// out of vChat, a revoked device). A refresh or sign-in already on its way
/// checks it before saving, so it can't bring forgotten tokens back.
static FORGOTTEN: StdMutex<Option<HashMap<PathBuf, u64>>> = StdMutex::new(None);

fn forgotten(path: &Path) -> u64 {
    let all = FORGOTTEN.lock().unwrap_or_else(|e| e.into_inner());
    all.as_ref().and_then(|m| m.get(path)).copied().unwrap_or(0)
}

fn bump(path: &Path) {
    let mut all = FORGOTTEN.lock().unwrap_or_else(|e| e.into_inner());
    *all.get_or_insert_with(HashMap::new).entry(path.to_path_buf()).or_insert(0) += 1;
}

// --- requests, built apart from sending so tests can look at them ----------

fn device_authorization(http: &reqwest::Client, base: &str) -> reqwest::RequestBuilder {
    http.post(format!("{base}/o/device-authorization/"))
        .form(&[("client_id", CLIENT_ID), ("scope", SCOPE)])
}

fn device_token(http: &reqwest::Client, base: &str, device_code: &str) -> reqwest::RequestBuilder {
    http.post(format!("{base}/o/token/")).form(&[
        ("grant_type", DEVICE_GRANT),
        ("device_code", device_code),
        ("client_id", CLIENT_ID),
    ])
}

fn refresh_request(http: &reqwest::Client, base: &str, refresh_token: &str) -> reqwest::RequestBuilder {
    http.post(format!("{base}/o/token/")).form(&[
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", CLIENT_ID),
    ])
}

fn revoke_request(http: &reqwest::Client, base: &str, token: &str, hint: &str) -> reqwest::RequestBuilder {
    http.post(format!("{base}/o/revoke_token/")).form(&[
        ("token", token),
        ("token_type_hint", hint),
        ("client_id", CLIENT_ID),
    ])
}

/// A task to add, as the window sends it.
#[derive(Clone, Debug, Deserialize)]
pub struct NewTask {
    pub workspace: i64,
    /// None: the workspace's Inbox.
    pub project: Option<i64>,
    pub title: String,
    pub notes: String,
    /// YYYY-MM-DD, or none.
    pub due: Option<String>,
}

fn valid_date(date: &str) -> bool {
    let b = date.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

/// The body vTodo's POST /api/v1/tasks/ takes. Assigned to the person who
/// tapped (the connected account).
fn task_body(task: &NewTask, assignee: i64) -> Result<serde_json::Value> {
    let title: String = task.title.trim().chars().take(500).collect();
    if title.is_empty() {
        bail!("Give the task a title");
    }
    let mut body = serde_json::json!({
        "title": title,
        "notes": task.notes.trim(),
        "project": task.project,
        "assignee": assignee,
    });
    if let Some(due) = task.due.as_deref().filter(|d| !d.is_empty()) {
        if !valid_date(due) {
            bail!("That due date doesn't look right");
        }
        body["due_date"] = due.into();
    }
    Ok(body)
}

fn add_task_request(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    workspace: i64,
    body: &serde_json::Value,
) -> reqwest::RequestBuilder {
    http.post(format!("{base}/api/v1/tasks/"))
        .bearer_auth(token)
        .header("X-Workspace-Id", workspace.to_string())
        .json(body)
}

// --- the connection -----------------------------------------------------------

#[derive(Debug)]
pub enum Error {
    /// No tokens, or vTodo no longer takes them.
    NotConnected,
    Offline,
    Other(String),
}

impl From<Error> for Failure {
    fn from(e: Error) -> Failure {
        match e {
            Error::NotConnected => failure("vTodo isn't connected. Connect it from You."),
            Error::Offline => failure("Couldn't reach vTodo. Check your connection and try again."),
            Error::Other(m) => failure(m),
        }
    }
}

struct Pending {
    /// `forgotten()` when it started: signed out meanwhile, don't save.
    epoch: u64,
    device_code: String,
    link: String,
    interval: Duration,
    deadline: Instant,
}

pub struct Vtodo {
    base: String,
    http: reqwest::Client,
    store: Store,
    pending: Mutex<Option<Pending>>,
    /// One refresh at a time: two at once would both spend the refresh token.
    refreshing: Mutex<()>,
}

impl Vtodo {
    pub fn new(data_dir: &Path) -> Result<Self> {
        Self::with_base(data_dir, base_url())
    }

    fn with_base(data_dir: &Path, base: String) -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent(concat!("vChat/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            base,
            http,
            store: Store {
                path: data_dir.join(FILE),
            },
            pending: Mutex::new(None),
            refreshing: Mutex::new(()),
        })
    }

    async fn start(&self) -> Result<DeviceAuthorization> {
        let response = device_authorization(&self.http, &self.base)
            .send()
            .await
            .context("couldn't reach vTodo")?;
        if !response.status().is_success() {
            bail!("vTodo said {}", response.status());
        }
        let started: DeviceAuthorization = response.json().await?;
        // Only ever open vTodo's own pages.
        if !started.verification_uri_complete.starts_with(&format!("{}/", self.base)) {
            bail!("vTodo sent an unexpected link");
        }
        Ok(started)
    }

    async fn poll(&self, device_code: &str) -> Result<Poll> {
        let response = device_token(&self.http, &self.base, device_code).send().await?;
        let status = response.status().as_u16();
        poll_result(status, &response.bytes().await?)
    }

    /// Approved: learn who this is (tasks get assigned to them) and keep it.
    async fn finish(&self, response: TokenResponse, epoch: u64) -> Result<Tokens> {
        let me: Me = self
            .http
            .get(format!("{}/api/v1/me/", self.base))
            .bearer_auth(&response.access_token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let tokens = Tokens {
            access_token: response.access_token,
            refresh_token: response.refresh_token,
            expires_at: now() + response.expires_in.unwrap_or(3600),
            user_id: me.id,
            username: me.username,
        };
        let _one = self.refreshing.lock().await;
        if forgotten(&self.store.path) != epoch {
            bail!("signed out while connecting");
        }
        self.store.save(&tokens)?;
        Ok(tokens)
    }

    /// A working access token: refreshed first when it's about to run out,
    /// or when `stale` (the one vTodo just turned down).
    async fn token(&self, stale: Option<&str>) -> Result<Tokens, Error> {
        let current = self.store.load().ok_or(Error::NotConnected)?;
        if current.fresh(now()) && stale != Some(current.access_token.as_str()) {
            return Ok(current);
        }
        // Held until the new tokens are saved: a second caller waits here,
        // then finds them, instead of spending the old refresh token again.
        let _one = self.refreshing.lock().await;
        let epoch = forgotten(&self.store.path);
        // Someone else may have refreshed while this waited.
        let current = self.store.load().ok_or(Error::NotConnected)?;
        if current.fresh(now()) && stale != Some(current.access_token.as_str()) {
            return Ok(current);
        }
        let Some(refresh_token) = current.refresh_token.clone() else {
            self.store.clear();
            return Err(Error::NotConnected);
        };
        let response = refresh_request(&self.http, &self.base, &refresh_token)
            .send()
            .await
            .map_err(|_| Error::Offline)?;
        let status = response.status();
        if status.is_success() {
            // vTodo has rotated the refresh token by now: the stored one is
            // dead. If the new pair can't be read or kept, forget the
            // connection rather than ever send the old one again.
            let Ok(body) = response.json::<TokenResponse>().await else {
                self.store.clear();
                return Err(Error::NotConnected);
            };
            let tokens = current.refreshed(body, now());
            // Forgotten while the refresh was out (a revoked vChat device
            // doesn't wait for this lock): don't bring the tokens back.
            if forgotten(&self.store.path) != epoch {
                return Err(Error::NotConnected);
            }
            if self.store.save(&tokens).is_err() {
                self.store.clear();
                return Err(Error::Other("Couldn't save the vTodo connection. Connect it again from You.".into()));
            }
            return Ok(tokens);
        }
        if status == reqwest::StatusCode::BAD_REQUEST || status == reqwest::StatusCode::UNAUTHORIZED {
            // invalid_grant: revoked, or idle past its 30 days. Connect again.
            self.store.clear();
            return Err(Error::NotConnected);
        }
        Err(Error::Other(format!("vTodo said {status}")))
    }

    /// Send a request with the access token, refreshing and retrying once
    /// on a 401.
    async fn send(
        &self,
        build: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, Error> {
        let tokens = self.token(None).await?;
        let response = build(&self.http, &tokens.access_token)
            .send()
            .await
            .map_err(|_| Error::Offline)?;
        if response.status() != reqwest::StatusCode::UNAUTHORIZED {
            return Ok(response);
        }
        let tokens = self.token(Some(&tokens.access_token)).await?;
        let response = build(&self.http, &tokens.access_token)
            .send()
            .await
            .map_err(|_| Error::Offline)?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            self.store.clear();
            return Err(Error::NotConnected);
        }
        Ok(response)
    }

    async fn get_json<T: serde::de::DeserializeOwned>(&self, path: &str, workspace: Option<i64>) -> Result<T, Error> {
        let url = format!("{}{}", self.base, path);
        let response = self
            .send(|http, token| {
                let request = http.get(&url).bearer_auth(token);
                match workspace {
                    Some(id) => request.header("X-Workspace-Id", id.to_string()),
                    None => request,
                }
            })
            .await?;
        if !response.status().is_success() {
            return Err(Error::Other(format!("vTodo said {}", response.status())));
        }
        response.json().await.map_err(|_| Error::Other("vTodo sent something unexpected".into()))
    }

    /// Disconnect (or sign out of vChat): forget the tokens and ask vTodo to
    /// revoke them, best effort (offline, they're still gone from here).
    /// Holds the refresh lock throughout, so a refresh on its way can't save
    /// them again or spend the refresh token being revoked.
    pub async fn disconnect(&self) {
        let _one = self.refreshing.lock().await;
        *self.pending.lock().await = None;
        let tokens = self.store.load();
        bump(&self.store.path);
        self.store.clear();
        if let Some(tokens) = tokens {
            let (token, hint) = match tokens.refresh_token {
                Some(refresh) => (refresh, "refresh_token"),
                None => (tokens.access_token, "access_token"),
            };
            let _ = revoke_request(&self.http, &self.base, &token, hint).send().await;
        }
    }

    async fn add_task(&self, task: &NewTask) -> Result<i64, Error> {
        let user = self.store.load().ok_or(Error::NotConnected)?.user_id;
        let body = task_body(task, user).map_err(|e| Error::Other(e.to_string()))?;
        let response = self
            .send(|http, token| add_task_request(http, &self.base, token, task.workspace, &body))
            .await?;
        let status = response.status();
        if status.is_success() {
            #[derive(Deserialize)]
            struct Created {
                id: i64,
            }
            return Ok(response.json::<Created>().await.map(|c| c.id).unwrap_or(0));
        }
        if status == reqwest::StatusCode::FORBIDDEN {
            return Err(Error::Other("You can't add tasks there. Pick another place.".into()));
        }
        Err(Error::Other(format!("vTodo didn't take it ({status}).")))
    }
}

// --- commands -------------------------------------------------------------------

#[derive(Serialize)]
pub struct VtodoStatus {
    connected: bool,
    username: Option<String>,
}

#[tauri::command]
pub fn vtodo_status(window: WebviewWindow, vtodo: State<'_, Vtodo>) -> Result<VtodoStatus, Failure> {
    main_window(&window)?;
    let tokens = vtodo.store.load();
    Ok(VtodoStatus {
        connected: tokens.is_some(),
        username: tokens.map(|t| t.username),
    })
}

#[derive(Serialize)]
pub struct ConnectStarted {
    user_code: String,
    link: String,
    expires_in: u64,
}

/// Get a code from vTodo for the sheet to show. The browser opens only when
/// the person taps "Open vTodo to approve" (`vtodo_connect_open`). Then call
/// `vtodo_connect_wait`.
#[tauri::command]
pub async fn vtodo_connect_start(window: WebviewWindow, vtodo: State<'_, Vtodo>) -> Result<ConnectStarted, Failure> {
    main_window(&window)?;
    let started = vtodo
        .start()
        .await
        .map_err(|_| failure("Couldn't reach vTodo. Check your connection and try again."))?;
    *vtodo.pending.lock().await = Some(Pending {
        epoch: forgotten(&vtodo.store.path),
        device_code: started.device_code,
        link: started.verification_uri_complete.clone(),
        interval: Duration::from_secs(started.interval.max(1)),
        deadline: Instant::now() + Duration::from_secs(started.expires_in),
    });
    Ok(ConnectStarted {
        user_code: started.user_code,
        link: started.verification_uri_complete,
        expires_in: started.expires_in,
    })
}

/// Open the approval page again (the person closed the browser).
#[tauri::command]
pub async fn vtodo_connect_open(window: WebviewWindow, vtodo: State<'_, Vtodo>) -> Result<(), Failure> {
    main_window(&window)?;
    let link = vtodo.pending.lock().await.as_ref().map(|p| p.link.clone());
    let link = link.ok_or_else(|| failure("Start connecting again"))?;
    crate::open(&window, &link).map_err(|_| failure("Couldn't open the browser"))
}

#[derive(Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum ConnectResult {
    Connected { username: String },
    Denied,
    Expired,
    Cancelled,
}

/// Wait for the approval in the browser, polling as often as vTodo allows.
#[tauri::command]
pub async fn vtodo_connect_wait(window: WebviewWindow, vtodo: State<'_, Vtodo>) -> Result<ConnectResult, Failure> {
    main_window(&window)?;
    let mut slower = Duration::ZERO;
    loop {
        let Some((code, interval, deadline, epoch)) = vtodo
            .pending
            .lock()
            .await
            .as_ref()
            .map(|p| (p.device_code.clone(), p.interval, p.deadline, p.epoch))
        else {
            return Ok(ConnectResult::Cancelled);
        };
        if Instant::now() >= deadline {
            *vtodo.pending.lock().await = None;
            return Ok(ConnectResult::Expired);
        }
        tokio::time::sleep(interval + slower).await;
        // Cancelled (or started again) while asleep.
        if vtodo.pending.lock().await.as_ref().map(|p| &p.device_code) != Some(&code) {
            return Ok(ConnectResult::Cancelled);
        }
        // Offline for a moment: keep waiting until the deadline.
        let Ok(poll) = vtodo.poll(&code).await else {
            continue;
        };
        let response = match poll {
            Poll::Pending => continue,
            Poll::SlowDown => {
                slower += Duration::from_secs(5);
                continue;
            }
            Poll::Denied | Poll::Expired | Poll::Approved(_) => {
                *vtodo.pending.lock().await = None;
                poll
            }
        };
        match response {
            Poll::Denied => return Ok(ConnectResult::Denied),
            Poll::Approved(response) => {
                let tokens = vtodo
                    .finish(response, epoch)
                    .await
                    .map_err(|_| failure("Approved, but couldn't finish connecting. Try again."))?;
                return Ok(ConnectResult::Connected {
                    username: tokens.username,
                });
            }
            _ => return Ok(ConnectResult::Expired),
        }
    }
}

#[tauri::command]
pub async fn vtodo_connect_cancel(window: WebviewWindow, vtodo: State<'_, Vtodo>) -> Result<(), Failure> {
    main_window(&window)?;
    *vtodo.pending.lock().await = None;
    Ok(())
}

/// Forget the tokens here, and ask vTodo to revoke them (best effort:
/// offline, they're still gone from this phone).
#[tauri::command]
pub async fn vtodo_disconnect(window: WebviewWindow, vtodo: State<'_, Vtodo>) -> Result<(), Failure> {
    main_window(&window)?;
    vtodo.disconnect().await;
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Workspace {
    id: i64,
    name: String,
    kind: String,
    #[serde(default)]
    can_write: bool,
}

/// The workspaces you can add tasks to: personal first, then shared.
#[tauri::command]
pub async fn vtodo_workspaces(window: WebviewWindow, vtodo: State<'_, Vtodo>) -> Result<Vec<Workspace>, Failure> {
    main_window(&window)?;
    let all: Vec<Workspace> = vtodo.get_json("/api/v1/workspaces/", None).await?;
    Ok(all.into_iter().filter(|w| w.can_write).collect())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Project {
    id: i64,
    name: String,
}

/// A workspace's open projects (archived ones are left out by vTodo).
#[tauri::command]
pub async fn vtodo_projects(
    window: WebviewWindow,
    vtodo: State<'_, Vtodo>,
    workspace: i64,
) -> Result<Vec<Project>, Failure> {
    main_window(&window)?;
    Ok(vtodo.get_json("/api/v1/projects/", Some(workspace)).await?)
}

/// Add a task, assigned to you.
#[tauri::command]
pub async fn vtodo_add_task(
    window: WebviewWindow,
    vtodo: State<'_, Vtodo>,
    workspace: i64,
    project: Option<i64>,
    title: String,
    notes: String,
    due: Option<String>,
) -> Result<i64, Failure> {
    main_window(&window)?;
    let task = NewTask {
        workspace,
        project,
        title,
        notes,
        due,
    };
    Ok(vtodo.add_task(&task).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex as StdMutex};

    fn body_of(request: &reqwest::Request) -> String {
        String::from_utf8(request.body().unwrap().as_bytes().unwrap().to_vec()).unwrap()
    }

    fn tokens(access: &str, expires_at: u64) -> Tokens {
        Tokens {
            access_token: access.into(),
            refresh_token: Some("r1".into()),
            expires_at,
            user_id: 7,
            username: "avery".into(),
        }
    }

    #[test]
    fn device_flow_requests() {
        let http = reqwest::Client::new();
        let start = device_authorization(&http, "https://vtodo.test").build().unwrap();
        assert_eq!(start.url().as_str(), "https://vtodo.test/o/device-authorization/");
        assert_eq!(body_of(&start), "client_id=vchat&scope=tasks");
        assert_eq!(
            start.headers()["content-type"],
            "application/x-www-form-urlencoded"
        );
        let poll = device_token(&http, "https://vtodo.test", "dc 1").build().unwrap();
        assert_eq!(poll.url().path(), "/o/token/");
        assert_eq!(
            body_of(&poll),
            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&device_code=dc+1&client_id=vchat"
        );
        let refresh = refresh_request(&http, "https://vtodo.test", "r1").build().unwrap();
        assert_eq!(body_of(&refresh), "grant_type=refresh_token&refresh_token=r1&client_id=vchat");
    }

    #[test]
    fn poll_answers() {
        assert!(matches!(
            poll_result(400, br#"{"error":"authorization_pending"}"#).unwrap(),
            Poll::Pending
        ));
        assert!(matches!(poll_result(400, br#"{"error":"slow_down"}"#).unwrap(), Poll::SlowDown));
        assert!(matches!(poll_result(400, br#"{"error":"access_denied"}"#).unwrap(), Poll::Denied));
        assert!(matches!(poll_result(400, br#"{"error":"expired_token"}"#).unwrap(), Poll::Expired));
        assert!(poll_result(400, br#"{"error":"invalid_grant"}"#).is_err());
        assert!(poll_result(502, b"<html>").is_err());
        match poll_result(
            200,
            br#"{"access_token":"a","expires_in":3600,"token_type":"Bearer","scope":"tasks","refresh_token":"r"}"#,
        )
        .unwrap()
        {
            Poll::Approved(t) => {
                assert_eq!(t.access_token, "a");
                assert_eq!(t.refresh_token.as_deref(), Some("r"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn refresh_keeps_what_it_should() {
        let old = tokens("a1", 1000);
        assert!(old.fresh(900));
        assert!(!old.fresh(950), "refreshes a minute early");
        let new = old.refreshed(
            TokenResponse {
                access_token: "a2".into(),
                expires_in: Some(3600),
                refresh_token: None,
            },
            2000,
        );
        assert_eq!(new.access_token, "a2");
        assert_eq!(new.refresh_token.as_deref(), Some("r1"), "a response without one keeps the old one");
        assert_eq!(new.expires_at, 5600);
        assert_eq!((new.user_id, new.username.as_str()), (7, "avery"));
    }

    #[test]
    fn task_request() {
        let http = reqwest::Client::new();
        let task = NewTask {
            workspace: 3,
            project: None,
            title: "  Grab dog food ".into(),
            notes: "From Avery in vChat".into(),
            due: Some("2026-12-08".into()),
        };
        let body = task_body(&task, 7).unwrap();
        let request = add_task_request(&http, "https://vtodo.test", "a1", 3, &body).build().unwrap();
        assert_eq!(request.url().as_str(), "https://vtodo.test/api/v1/tasks/");
        assert_eq!(request.headers()["authorization"], "Bearer a1");
        assert_eq!(request.headers()["x-workspace-id"], "3");
        let sent: serde_json::Value = serde_json::from_str(&body_of(&request)).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({
                "title": "Grab dog food",
                "notes": "From Avery in vChat",
                "project": null,
                "assignee": 7,
                "due_date": "2026-12-08",
            })
        );
        let undated = task_body(&NewTask { due: None, project: Some(12), ..task.clone() }, 7).unwrap();
        assert!(undated.get("due_date").is_none());
        assert_eq!(undated["project"], 12);
        assert!(task_body(&NewTask { title: "  ".into(), ..task.clone() }, 7).is_err());
        assert!(task_body(&NewTask { due: Some("tomorrow".into()), ..task }, 7).is_err());
    }

    /// A one-thread HTTP server on localhost that answers with `replies` in
    /// turn and records what it was asked (method, path, headers, body).
    fn serve(replies: Vec<(u16, &'static str)>) -> (String, Arc<StdMutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for (status, body) in replies {
                let (stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut head = String::new();
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap();
                    }
                    if line == "\r\n" {
                        break;
                    }
                    head.push_str(&line);
                }
                let mut content = vec![0; length];
                reader.read_exact(&mut content).unwrap();
                log.lock().unwrap().push(format!("{head}\n{}", String::from_utf8_lossy(&content)));
                let mut stream = stream;
                write!(
                    stream,
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        (base, seen)
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("vchat-vtodo-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[tokio::test]
    async fn a_401_refreshes_and_retries_once() {
        let (base, seen) = serve(vec![
            (401, r#"{"detail":"expired"}"#),
            (200, r#"{"access_token":"a2","expires_in":3600,"token_type":"Bearer","refresh_token":"r2"}"#),
            (201, r#"{"id":42,"title":"Grab dog food"}"#),
        ]);
        let dir = temp_dir("retry");
        let vtodo = Vtodo::with_base(&dir, base).unwrap();
        // Looks fresh, but vTodo has revoked it.
        vtodo.store.save(&tokens("a1", now() + 3000)).unwrap();
        let task = NewTask {
            workspace: 1,
            project: None,
            title: "Grab dog food".into(),
            notes: String::new(),
            due: None,
        };
        assert_eq!(vtodo.add_task(&task).await.unwrap(), 42);
        let seen = seen.lock().unwrap();
        assert!(seen[0].starts_with("POST /api/v1/tasks/") && seen[0].contains("authorization: Bearer a1"));
        assert!(seen[1].starts_with("POST /o/token/") && seen[1].ends_with("grant_type=refresh_token&refresh_token=r1&client_id=vchat"));
        assert!(seen[2].starts_with("POST /api/v1/tasks/") && seen[2].contains("authorization: Bearer a2"));
        let saved = vtodo.store.load().unwrap();
        assert_eq!((saved.access_token.as_str(), saved.refresh_token.as_deref()), ("a2", Some("r2")));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn rotated_refresh_tokens_are_kept_and_used_next_time() {
        let (base, seen) = serve(vec![
            (200, r#"{"access_token":"a2","expires_in":3600,"refresh_token":"r2"}"#),
            (200, r#"[]"#),
            (200, r#"{"access_token":"a3","expires_in":3600,"refresh_token":"r3"}"#),
            (200, r#"[]"#),
        ]);
        let dir = temp_dir("rotate");
        let vtodo = Vtodo::with_base(&dir, base).unwrap();
        vtodo.store.save(&tokens("a1", now() + 10)).unwrap();
        let _: Vec<Workspace> = vtodo.get_json("/api/v1/workspaces/", None).await.unwrap();
        assert_eq!(vtodo.store.load().unwrap().refresh_token.as_deref(), Some("r2"));
        // An hour later: the new refresh token, never the spent one.
        let mut later = vtodo.store.load().unwrap();
        later.expires_at = now() + 10;
        vtodo.store.save(&later).unwrap();
        let _: Vec<Workspace> = vtodo.get_json("/api/v1/workspaces/", None).await.unwrap();
        let seen = seen.lock().unwrap();
        assert!(seen[0].ends_with("refresh_token=r1&client_id=vchat"));
        assert!(seen[1].contains("authorization: Bearer a2"));
        assert!(seen[2].ends_with("refresh_token=r2&client_id=vchat"));
        assert!(seen[3].contains("authorization: Bearer a3"));
        assert_eq!(vtodo.store.load().unwrap().refresh_token.as_deref(), Some("r3"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn two_requests_at_once_refresh_once() {
        let (base, seen) = serve(vec![
            (200, r#"{"access_token":"a2","expires_in":3600,"refresh_token":"r2"}"#),
            (200, r#"[]"#),
            (200, r#"[]"#),
        ]);
        let dir = temp_dir("together");
        let vtodo = Vtodo::with_base(&dir, base).unwrap();
        vtodo.store.save(&tokens("a1", now() + 10)).unwrap();
        let (one, two) = tokio::join!(
            vtodo.get_json::<Vec<Workspace>>("/api/v1/workspaces/", None),
            vtodo.get_json::<Vec<Project>>("/api/v1/projects/", Some(1)),
        );
        assert!(one.is_ok() && two.is_ok());
        let seen = seen.lock().unwrap();
        assert_eq!(seen.iter().filter(|r| r.starts_with("POST /o/token/")).count(), 1, "one refresh");
        assert!(seen[1..].iter().all(|r| r.contains("authorization: Bearer a2")));
        assert_eq!(vtodo.store.load().unwrap().refresh_token.as_deref(), Some("r2"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn an_unreadable_refresh_forgets_rather_than_reuse_the_spent_token() {
        let (base, _seen) = serve(vec![(200, "<html>oops</html>")]);
        let dir = temp_dir("garbled");
        let vtodo = Vtodo::with_base(&dir, base).unwrap();
        vtodo.store.save(&tokens("a1", now() + 10)).unwrap();
        let result: Result<Vec<Workspace>, Error> = vtodo.get_json("/api/v1/workspaces/", None).await;
        assert!(matches!(result, Err(Error::NotConnected)));
        assert!(vtodo.store.load().is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn connecting_learns_who_from_me() {
        let (base, seen) = serve(vec![(200, r#"{"id":7,"username":"avery","display_name":"Avery"}"#)]);
        let dir = temp_dir("me");
        let vtodo = Vtodo::with_base(&dir, base).unwrap();
        let tokens = vtodo
            .finish(
                TokenResponse {
                    access_token: "a1".into(),
                    expires_in: Some(3600),
                    refresh_token: Some("r1".into()),
                },
                forgotten(&vtodo.store.path),
            )
            .await
            .unwrap();
        assert_eq!((tokens.user_id, tokens.username.as_str()), (7, "avery"));
        let seen = seen.lock().unwrap();
        assert!(seen[0].starts_with("GET /api/v1/me/ ") && seen[0].contains("authorization: Bearer a1"));
        assert_eq!(vtodo.store.load().unwrap(), tokens);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn expired_token_refreshes_first_and_a_dead_grant_disconnects() {
        let (base, seen) = serve(vec![(400, r#"{"error":"invalid_grant"}"#)]);
        let dir = temp_dir("dead");
        let vtodo = Vtodo::with_base(&dir, base).unwrap();
        vtodo.store.save(&tokens("a1", now() + 10)).unwrap();
        let result: Result<Vec<Workspace>, Error> = vtodo.get_json("/api/v1/workspaces/", None).await;
        assert!(matches!(result, Err(Error::NotConnected)));
        assert!(seen.lock().unwrap()[0].starts_with("POST /o/token/"), "no API call with a stale token");
        assert!(vtodo.store.load().is_none(), "forgotten");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn revoke_request_names_the_refresh_token() {
        let http = reqwest::Client::new();
        let request = revoke_request(&http, "https://vtodo.test", "r1", "refresh_token").build().unwrap();
        assert_eq!(request.url().as_str(), "https://vtodo.test/o/revoke_token/");
        assert_eq!(body_of(&request), "token=r1&token_type_hint=refresh_token&client_id=vchat");
    }

    #[tokio::test]
    async fn disconnect_forgets_and_revokes_the_refresh_token() {
        let (base, seen) = serve(vec![(200, "")]);
        let dir = temp_dir("disconnect");
        let vtodo = Vtodo::with_base(&dir, base).unwrap();
        vtodo.store.save(&tokens("a1", now() + 3000)).unwrap();
        vtodo.disconnect().await;
        assert!(vtodo.store.load().is_none());
        assert!(seen.lock().unwrap()[0].ends_with("token=r1&token_type_hint=refresh_token&client_id=vchat"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_refresh_that_lands_after_sign_out_isnt_saved() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let dir = temp_dir("late");
        let vtodo = Vtodo::with_base(&dir, base).unwrap();
        vtodo.store.save(&tokens("a1", now() + 10)).unwrap();
        // vTodo answers the refresh only after vChat has signed out (a
        // revoked device forgets without waiting for the refresh lock).
        let gone = dir.clone();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = v.trim().parse().unwrap();
                }
                if line == "\r\n" {
                    break;
                }
            }
            let mut content = vec![0; length];
            reader.read_exact(&mut content).unwrap();
            forget(&gone);
            let body = r#"{"access_token":"a2","expires_in":3600,"refresh_token":"r2"}"#;
            let mut stream = stream;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let result: Result<Vec<Workspace>, Error> = vtodo.get_json("/api/v1/workspaces/", None).await;
        assert!(matches!(result, Err(Error::NotConnected)));
        assert!(vtodo.store.load().is_none(), "not brought back");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn stored_privately() {
        let dir = temp_dir("store");
        let store = Store { path: dir.join(FILE) };
        store.save(&tokens("a1", 5)).unwrap();
        assert_eq!(store.load().unwrap(), tokens("a1", 5));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join(FILE)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        forget(&dir);
        assert!(store.load().is_none());
        let _ = std::fs::remove_dir_all(dir);
    }
}
