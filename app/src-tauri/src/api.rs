//! The vChat server's HTTP API, as the app uses it. Everything network
//! happens here, in Rust; the window only talks to Rust over IPC.

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// Compiled in, so a build always talks to the server it was made for.
/// `VCHAT_SERVER=http://10.0.2.2:8000` points an emulator build at a laptop.
pub fn server_url() -> String {
    option_env!("VCHAT_SERVER")
        .unwrap_or("https://vchat.crowdersoup.com")
        .trim_end_matches('/')
        .to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct User {
    pub handle: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub platform: String,
}

#[derive(Debug, Deserialize)]
pub struct LoginStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri_complete: String,
    pub interval: u64,
    pub expires_in: u64,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum LoginPoll {
    Pending,
    Denied,
    Expired,
    Approved {
        token: String,
        user: User,
        device: Device,
    },
}

#[derive(Debug, Deserialize)]
pub struct Me {
    pub user: User,
    pub device: Device,
}

/// What a request with a token can come back as.
pub enum Authed<T> {
    Ok(T),
    /// The token no longer works: signed out elsewhere, or revoked.
    Unauthorized,
}

#[derive(Clone)]
pub struct Api {
    base: String,
    http: reqwest::Client,
}

impl Api {
    pub fn new() -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent(concat!("vChat/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            base: server_url(),
            http,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, path)
    }

    pub async fn login_start(&self, name: &str, platform: &str) -> Result<LoginStart> {
        let response = self
            .http
            .post(self.url("/api/login/start"))
            .json(&serde_json::json!({ "name": name, "platform": platform }))
            .send()
            .await
            .context("couldn't reach vChat")?;
        if !response.status().is_success() {
            bail!("vChat said {}", response.status());
        }
        Ok(response.json().await?)
    }

    pub async fn login_poll(&self, device_code: &str) -> Result<LoginPoll> {
        let response = self
            .http
            .post(self.url("/api/login/poll"))
            .json(&serde_json::json!({ "device_code": device_code }))
            .send()
            .await
            .context("couldn't reach vChat")?;
        if !response.status().is_success() {
            bail!("vChat said {}", response.status());
        }
        Ok(response.json().await?)
    }

    pub async fn me(&self, token: &str) -> Result<Authed<Me>> {
        let response = self
            .http
            .get(self.url("/api/me"))
            .bearer_auth(token)
            .send()
            .await
            .context("couldn't reach vChat")?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Ok(Authed::Unauthorized);
        }
        if !response.status().is_success() {
            bail!("vChat said {}", response.status());
        }
        Ok(Authed::Ok(response.json().await?))
    }

    pub async fn sign_out(&self, token: &str) -> Result<()> {
        self.http
            .post(self.url("/api/devices/current/sign-out"))
            .bearer_auth(token)
            .send()
            .await
            .context("couldn't reach vChat")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poll_responses_parse() {
        let pending: LoginPoll = serde_json::from_str(r#"{"status":"pending"}"#).unwrap();
        assert!(matches!(pending, LoginPoll::Pending));
        let approved: LoginPoll = serde_json::from_str(
            r#"{"status":"approved","token":"vct_x","user":{"handle":"aaron","display_name":"Aaron"},
                "device":{"id":"1","name":"Pixel 8","platform":"android","created_at":"2026-12-03T00:00:00Z"}}"#,
        )
        .unwrap();
        match approved {
            LoginPoll::Approved { token, user, .. } => {
                assert_eq!(token, "vct_x");
                assert_eq!(user.handle, "aaron");
            }
            _ => panic!("expected approved"),
        }
    }
}
