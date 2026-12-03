//! Work done with no window open: after an FCM wake-up, and when FCM hands
//! the app a new token. Called from the push service (android_push.rs), on
//! its own thread, with the app's data directory.

use crate::api::{Api, Authed};
use crate::session::Store;
use std::path::Path;

fn runtime() -> Option<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread().enable_all().build().ok()
}

/// Fetch what's waiting for this device: JSON `[{"id","title","body"}]`,
/// `[]` if nothing (or signed out, or offline).
pub fn on_wake(data_dir: &Path) -> String {
    let store = Store::new(data_dir);
    let Some(session) = store.load() else {
        return "[]".into();
    };
    let (Some(rt), Ok(api)) = (runtime(), Api::new()) else {
        return "[]".into();
    };
    match rt.block_on(api.claim_notices(&session.token)) {
        Ok(Authed::Ok(notices)) => serde_json::to_string(&notices).unwrap_or_else(|_| "[]".into()),
        Ok(Authed::Unauthorized) => {
            let _ = store.clear();
            "[]".into()
        }
        Err(_) => "[]".into(),
    }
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
}
