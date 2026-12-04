//! Who this device is signed in as, kept between launches.
//!
//! M0 keeps the device token in a private file in the app's own data
//! directory (on Android, the app's sandbox, which no other app can read;
//! 0600 elsewhere), the same as the vJournal app does on Android. M3 moves it
//! behind an Android Keystore key, with the encrypted message database.

use crate::api::{Device, User};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Session {
    pub server: String,
    pub token: String,
    pub user: User,
    pub device: Device,
}

pub struct Store {
    path: PathBuf,
}

impl Store {
    pub fn new(dir: &Path) -> Self {
        Self {
            path: dir.join("session.json"),
        }
    }

    pub fn load(&self) -> Option<Session> {
        let bytes = std::fs::read(&self.path).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    pub fn save(&self, session: &Session) -> Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.path.with_extension("tmp");
        let bytes = serde_json::to_vec(session)?;
        write_private(&tmp, &bytes)?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }

    pub fn clear(&self) -> Result<()> {
        match std::fs::remove_file(&self.path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }
}

#[cfg(unix)]
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

#[cfg(not(unix))]
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    std::fs::write(path, bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_clear() {
        let dir = std::env::temp_dir().join(format!("vchat-session-{}", std::process::id()));
        let store = Store::new(&dir);
        assert!(store.load().is_none());
        let session = Session {
            server: "https://vchat.example".into(),
            token: "vct_x".into(),
            user: User {
                handle: "aaron".into(),
                display_name: "Aaron".into(),
            },
            device: Device {
                id: "1".into(),
                name: "Pixel 8".into(),
                platform: "android".into(),
            },
        };
        store.save(&session).unwrap();
        assert_eq!(store.load().unwrap().token, "vct_x");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join("session.json")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        store.clear().unwrap();
        assert!(store.load().is_none());
        store.clear().unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }
}
