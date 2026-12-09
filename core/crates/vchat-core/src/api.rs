//! The vChat server's API for a signed-in device (bearer device token).
//! The server's side is `server/apps/mls`. Every MLS blob travels as base64.

use crate::error::{Error, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::time::Duration;

pub fn b64(bytes: &[u8]) -> String {
    B64.encode(bytes)
}

pub fn unb64(text: &str) -> Result<Vec<u8>> {
    B64.decode(text).map_err(|e| Error::Server {
        status: 0,
        body: format!("bad base64 from the server: {e}"),
    })
}

#[derive(Clone, Debug, Deserialize)]
pub struct Me {
    pub user: UserInfo,
    pub device: DeviceInfo,
}

#[derive(Clone, Debug, Deserialize)]
pub struct UserInfo {
    pub handle: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct UserDevices {
    pub handle: String,
    pub display_name: String,
    pub devices: Vec<UserDevice>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct UserDevice {
    pub id: String,
    /// Uncompressed SEC1, base64.
    pub signature_key: String,
    /// Only for your own devices.
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
    /// ISO 8601, UTC (own devices only).
    #[serde(default)]
    pub created_at: Option<String>,
    /// Approved by another of your devices (own devices only).
    #[serde(default)]
    pub approved: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ClaimedKeyPackage {
    pub device_id: String,
    pub key_package: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Envelope {
    pub id: i64,
    pub group_id: String,
    /// "welcome", "commit" or "application".
    pub kind: String,
    pub epoch: u64,
    pub sender_handle: String,
    pub sender_device: String,
    pub data: String,
}

#[derive(Debug, Deserialize)]
struct EnvelopeList {
    envelopes: Vec<Envelope>,
}

#[derive(Debug, Deserialize)]
pub struct KeyPackageCount {
    pub available: u32,
}

#[derive(Serialize)]
pub struct CommitRequest<'a> {
    pub group_id: String,
    pub epoch: u64,
    pub commit: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub welcome: Option<String>,
    pub add_devices: &'a [String],
    pub remove_devices: &'a [String],
}

/// Cheap to clone (the HTTP client is shared), so work that only needs the
/// server can happen without the rest of the client.
#[derive(Clone)]
pub struct Api {
    base: String,
    token: String,
    http: reqwest::blocking::Client,
}

impl Api {
    pub fn new(base: &str, token: &str) -> Result<Self> {
        let http = reqwest::blocking::Client::builder()
            .user_agent(concat!("vChat-core/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| Error::Network(e.to_string()))?;
        Ok(Self {
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
            http,
        })
    }

    fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let response = self
            .http
            .get(format!("{}{}", self.base, path))
            .bearer_auth(&self.token)
            .send()
            .map_err(|e| Error::Network(e.to_string()))?;
        read(response)
    }

    fn post<T: DeserializeOwned>(&self, path: &str, body: &impl Serialize) -> Result<T> {
        let response = self
            .http
            .post(format!("{}{}", self.base, path))
            .bearer_auth(&self.token)
            .json(body)
            .send()
            .map_err(|e| Error::Network(e.to_string()))?;
        read(response)
    }

    pub fn me(&self) -> Result<Me> {
        self.get("/api/me")
    }

    /// Register this device's signature key (once; it can't change).
    pub fn register_signature_key(&self, public_key: &[u8]) -> Result<()> {
        self.post::<serde_json::Value>(
            "/api/devices/current/mls",
            &serde_json::json!({ "signature_key": b64(public_key) }),
        )
        .map(|_| ())
    }

    pub fn upload_key_packages(&self, key_packages: &[Vec<u8>], last_resort: Option<&[u8]>) -> Result<u32> {
        let body = serde_json::json!({
            "key_packages": key_packages.iter().map(|k| b64(k)).collect::<Vec<_>>(),
            "last_resort": last_resort.map(b64),
        });
        Ok(self.post::<KeyPackageCount>("/api/keypackages", &body)?.available)
    }

    pub fn key_package_count(&self) -> Result<u32> {
        Ok(self.get::<KeyPackageCount>("/api/keypackages")?.available)
    }

    pub fn user(&self, handle: &str) -> Result<UserDevices> {
        match self.get(&format!("/api/users/{}", urlencode(handle))) {
            Err(Error::Server { status: 404, body }) if body.contains("not installed") => {
                Err(Error::NotInstalled(handle.into()))
            }
            Err(Error::Server { status: 404, .. }) => Err(Error::NoSuchUser(handle.into())),
            other => other,
        }
    }

    /// Wake my devices when `handle` installs vChat (they were invited first).
    pub fn wait_for(&self, handle: &str) -> Result<()> {
        match self.post::<serde_json::Value>(&format!("/api/users/{}/wait", urlencode(handle)), &serde_json::json!({})) {
            Err(Error::Server { status: 404, .. }) => Err(Error::NoSuchUser(handle.into())),
            other => other.map(|_| ()),
        }
    }

    /// Tell the server another of my devices is approved (so it stops waiting).
    pub fn approve_device(&self, id: &str) -> Result<()> {
        self.post::<serde_json::Value>(&format!("/api/devices/{}/approve", urlencode(id)), &serde_json::json!({}))
            .map(|_| ())
    }

    /// One key package for each of `handle`'s devices.
    pub fn claim_key_packages(&self, handle: &str) -> Result<Vec<ClaimedKeyPackage>> {
        #[derive(Deserialize)]
        struct Claimed {
            key_packages: Vec<ClaimedKeyPackage>,
        }
        match self.post::<Claimed>("/api/keypackages/claim", &serde_json::json!({ "handle": handle })) {
            Err(Error::Server { status: 404, .. }) => Err(Error::NoSuchUser(handle.into())),
            other => Ok(other?.key_packages),
        }
    }

    pub fn create_group(&self, group_id: &[u8]) -> Result<()> {
        self.post::<serde_json::Value>("/api/groups", &serde_json::json!({ "group_id": b64(group_id) }))
            .map(|_| ())
    }

    /// Send a commit for `epoch`. [`Error::Conflict`] if the group has moved on.
    pub fn commit(&self, request: &CommitRequest) -> Result<()> {
        self.post::<serde_json::Value>("/api/groups/commit", request).map(|_| ())
    }

    /// Send an application message for `epoch`. [`Error::Conflict`] if stale.
    /// Stop delivering this group to this device.
    pub fn leave_group(&self, group_id: &[u8]) -> Result<()> {
        self.post::<serde_json::Value>("/api/groups/leave", &serde_json::json!({ "group_id": b64(group_id) }))
            .map(|_| ())
    }

    /// `message_id` (the AppMessage's id) asks the server to track when it
    /// reaches the others' devices (✓✓): routing metadata, not content.
    pub fn send(&self, group_id: &[u8], epoch: u64, data: &[u8], message_id: Option<&str>) -> Result<()> {
        let mut body = serde_json::json!({ "group_id": b64(group_id), "epoch": epoch, "data": b64(data) });
        if let Some(id) = message_id {
            body["message_id"] = id.into();
        }
        self.post::<serde_json::Value>("/api/groups/messages", &body).map(|_| ())
    }

    /// Which of these messages (sent by this person) have reached everyone.
    pub fn delivered(&self, ids: &[String]) -> Result<Vec<String>> {
        #[derive(Deserialize)]
        struct Delivered {
            delivered: Vec<String>,
        }
        Ok(self.post::<Delivered>("/api/delivered", &serde_json::json!({ "ids": ids }))?.delivered)
    }

    /// "I'm typing" to the others in a group whose apps are open. Nothing
    /// but the group: the server never stores it.
    pub fn typing(&self, group_id: &[u8]) -> Result<()> {
        self.post::<serde_json::Value>("/api/typing", &serde_json::json!({ "group_id": b64(group_id) }))
            .map(|_| ())
    }

    /// Room in the bucket for an encrypted photo: its id and a URL to PUT
    /// exactly `size` bytes to.
    pub fn create_blob(&self, size: u64) -> Result<(String, String)> {
        #[derive(Deserialize)]
        struct Created {
            id: String,
            put_url: String,
        }
        let created: Created = self.post("/api/blobs", &serde_json::json!({ "size": size }))?;
        Ok((created.id, created.put_url))
    }

    /// A short-lived URL to download an encrypted photo.
    pub fn blob_url(&self, id: &str) -> Result<String> {
        #[derive(Deserialize)]
        struct Url {
            get_url: String,
        }
        Ok(self.get::<Url>(&format!("/api/blobs/{}", urlencode(id)))?.get_url)
    }

    /// PUT bytes to a presigned bucket URL (no bearer token: it's not ours).
    pub fn put_bytes(&self, url: &str, bytes: Vec<u8>) -> Result<()> {
        let response = self
            .http
            .put(url)
            .header("Content-Type", "application/octet-stream")
            .body(bytes)
            .timeout(Duration::from_secs(120))
            .send()
            .map_err(|e| Error::Network(e.to_string()))?;
        if !response.status().is_success() {
            return Err(Error::Server {
                status: response.status().as_u16(),
                body: "the upload was refused".into(),
            });
        }
        Ok(())
    }

    pub fn get_bytes(&self, url: &str, limit: usize) -> Result<Vec<u8>> {
        let response = self
            .http
            .get(url)
            .timeout(Duration::from_secs(120))
            .send()
            .map_err(|e| Error::Network(e.to_string()))?;
        if !response.status().is_success() {
            return Err(Error::Server {
                status: response.status().as_u16(),
                body: "the photo is gone".into(),
            });
        }
        let bytes = response.bytes().map_err(|e| Error::Network(e.to_string()))?;
        if bytes.len() > limit {
            return Err(Error::BadKey("the photo is too big".into()));
        }
        Ok(bytes.to_vec())
    }

    /// Sign out another of your own devices.
    pub fn revoke_device(&self, id: &str) -> Result<()> {
        self.post::<serde_json::Value>(&format!("/api/devices/{}/revoke", urlencode(id)), &serde_json::json!({}))
            .map(|_| ())
    }

    pub fn sync(&self, after: i64) -> Result<Vec<Envelope>> {
        Ok(self.get::<EnvelopeList>(&format!("/api/sync?after={after}"))?.envelopes)
    }

    pub fn ack(&self, up_to: i64) -> Result<()> {
        self.post::<serde_json::Value>("/api/ack", &serde_json::json!({ "up_to": up_to }))
            .map(|_| ())
    }
}

fn read<T: DeserializeOwned>(response: reqwest::blocking::Response) -> Result<T> {
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(Error::Unauthorized);
    }
    if status == reqwest::StatusCode::CONFLICT {
        return Err(Error::Conflict);
    }
    if !status.is_success() {
        let body = response.text().unwrap_or_default();
        return Err(Error::Server {
            status: status.as_u16(),
            body: body.chars().take(300).collect(),
        });
    }
    response.json().map_err(|e| Error::Network(e.to_string()))
}

/// Handles in a URL path.
fn urlencode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}
