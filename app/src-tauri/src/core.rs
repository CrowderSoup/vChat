//! The device's vChat core (vchat-core's `Client`), one per process.
//!
//! The window's commands and the push service (which runs with no window)
//! both use it, so it lives in a process-wide lock: two syncs at once would
//! process the same MLS messages twice and break the group state.

use crate::keys::{self, AppSigner};
use crate::session::Store as SessionStore;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use vchat_core::{Client, Error};

struct Core {
    dir: PathBuf,
    token: String,
    client: Client<AppSigner>,
}

static CORE: Mutex<Option<Core>> = Mutex::new(None);

pub const DB_FILE: &str = "vchat.db";

/// Run `f` with the signed-in device's core, opening it the first time.
pub fn with<T>(data_dir: &Path, f: impl FnOnce(&mut Client<AppSigner>) -> Result<T, Error>) -> Result<T, String> {
    let mut guard = CORE.lock().unwrap_or_else(|e| e.into_inner());
    let session = SessionStore::new(data_dir).load().ok_or("not signed in")?;
    let stale = match guard.as_ref() {
        Some(core) => core.dir != data_dir || core.token != session.token,
        None => true,
    };
    if stale {
        *guard = None;
        let signer = keys::signer(data_dir)?;
        let client = Client::open(&data_dir.join(DB_FILE), &session.server, &session.token, signer)
            .map_err(|e| e.to_string())?;
        *guard = Some(Core {
            dir: data_dir.to_path_buf(),
            token: session.token.clone(),
            client,
        });
    }
    let core = guard.as_mut().expect("opened above");
    match f(&mut core.client) {
        Ok(value) => Ok(value),
        Err(Error::Unauthorized) => {
            // Signed out elsewhere (revoked): forget this device here too.
            drop(guard);
            forget(data_dir);
            Err("This phone was signed out.".into())
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Sign-out: close the core and delete the device's chats and key. The
/// history goes with them (plan decision 2).
pub fn forget(data_dir: &Path) {
    *CORE.lock().unwrap_or_else(|e| e.into_inner()) = None;
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(data_dir.join(format!("{DB_FILE}{suffix}")));
    }
    keys::delete(data_dir);
    crate::vtodo::forget(data_dir);
    let _ = SessionStore::new(data_dir).clear();
}
