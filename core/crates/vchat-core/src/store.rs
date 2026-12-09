//! Local storage: one SQLite file per device.
//!
//! Two connections to the same file: one owned by OpenMLS's storage provider
//! (its own tables, `openmls_sqlite_storage`), one for vChat's tables. M3
//! encrypts the file (SQLCipher, key wrapped by Android Keystore).

use crate::error::{Error, Result};
use openmls_rust_crypto::RustCrypto;
use openmls_sqlite_storage::{Codec, SqliteStorageProvider};
use openmls_traits::OpenMlsProvider;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

#[derive(Default)]
pub struct JsonCodec;

impl Codec for JsonCodec {
    type Error = serde_json::Error;

    fn to_vec<T: serde::Serialize>(value: &T) -> Result<Vec<u8>, Self::Error> {
        serde_json::to_vec(value)
    }

    fn from_slice<T: serde::de::DeserializeOwned>(slice: &[u8]) -> Result<T, Self::Error> {
        serde_json::from_slice(slice)
    }
}

/// The OpenMLS provider: RustCrypto for crypto and randomness, SQLite for state.
pub struct Provider {
    crypto: RustCrypto,
    storage: SqliteStorageProvider<JsonCodec, Connection>,
}

impl OpenMlsProvider for Provider {
    type CryptoProvider = RustCrypto;
    type RandProvider = RustCrypto;
    type StorageProvider = SqliteStorageProvider<JsonCodec, Connection>;

    fn storage(&self) -> &Self::StorageProvider {
        &self.storage
    }
    fn crypto(&self) -> &Self::CryptoProvider {
        &self.crypto
    }
    fn rand(&self) -> &Self::RandProvider {
        &self.crypto
    }
}

pub struct Store {
    pub(crate) db: Connection,
    pub(crate) provider: Provider,
}

fn open(path: &Path) -> Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "foreign_keys", "ON")?;
    Ok(db)
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| Error::Storage(e.to_string()))?;
        }
        let mut storage = SqliteStorageProvider::<JsonCodec, Connection>::new(open(path)?);
        storage
            .run_migrations()
            .map_err(|e| Error::Storage(e.to_string()))?;
        let db = open(path)?;
        // vChat's own tables, versioned with user_version.
        let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version < 1 {
            db.execute_batch(
                "CREATE TABLE IF NOT EXISTS vchat_meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
                 CREATE TABLE IF NOT EXISTS vchat_chats (
                     group_id BLOB PRIMARY KEY,
                     kind TEXT NOT NULL,
                     peer_handle TEXT,
                     title TEXT,
                     created_at INTEGER NOT NULL
                 );
                 DROP TABLE IF EXISTS vchat_messages;
                 CREATE TABLE vchat_messages (
                     id TEXT PRIMARY KEY,
                     group_id BLOB NOT NULL REFERENCES vchat_chats(group_id),
                     sender_handle TEXT NOT NULL,
                     body TEXT NOT NULL,
                     kind TEXT NOT NULL,
                     sent_at INTEGER NOT NULL,
                     received_at INTEGER NOT NULL,
                     outgoing INTEGER NOT NULL,
                     -- outgoing: pending (in the outbox), sent, failed
                     state TEXT NOT NULL DEFAULT 'sent',
                     read INTEGER NOT NULL DEFAULT 1,
                     -- outgoing while pending: the AppMessage JSON, so a retry resends the same message
                     payload BLOB
                 );
                 CREATE INDEX IF NOT EXISTS vchat_messages_by_chat ON vchat_messages(group_id, received_at);
                 CREATE INDEX IF NOT EXISTS vchat_messages_outbox ON vchat_messages(state) WHERE state = 'pending';
                 PRAGMA user_version = 1;",
            )?;
        }
        if version < 2 {
            // M4: spaces and channels, notification settings, mentions, photos.
            db.execute_batch(
                "ALTER TABLE vchat_chats ADD COLUMN space BLOB;
                 ALTER TABLE vchat_chats ADD COLUMN notify TEXT NOT NULL DEFAULT 'all';
                 ALTER TABLE vchat_chats ADD COLUMN save_photos INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE vchat_messages ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]';
                 ALTER TABLE vchat_messages ADD COLUMN photo TEXT;
                 PRAGMA user_version = 2;",
            )?;
        }
        if version < 3 {
            // Reactions: one row per person per emoji per message.
            db.execute_batch(
                "CREATE TABLE IF NOT EXISTS vchat_reactions (
                     message_id TEXT NOT NULL,
                     handle TEXT NOT NULL,
                     emoji TEXT NOT NULL,
                     PRIMARY KEY (message_id, handle, emoji)
                 );
                 PRAGMA user_version = 3;",
            )?;
        }
        if version < 4 {
            // Your other devices, and whether you've let them in (M5).
            db.execute_batch(
                "CREATE TABLE IF NOT EXISTS vchat_own_devices (
                     device_id TEXT PRIMARY KEY,
                     signature_key BLOB NOT NULL,
                     name TEXT,
                     platform TEXT,
                     -- approved: added to your chats; pending: waiting for you; known: was here first
                     state TEXT NOT NULL,
                     first_seen INTEGER NOT NULL
                 );
                 PRAGMA user_version = 4;",
            )?;
        }
        if version < 5 {
            // People invited before they installed vChat: added once they have.
            db.execute_batch(
                "CREATE TABLE IF NOT EXISTS vchat_pending_invites (
                     group_id BLOB NOT NULL,
                     handle TEXT NOT NULL,
                     created_at INTEGER NOT NULL,
                     PRIMARY KEY (group_id, handle)
                 );
                 PRAGMA user_version = 5;",
            )?;
        }
        if version < 6 {
            // Link cards (JSON).
            db.execute_batch(
                "ALTER TABLE vchat_messages ADD COLUMN link TEXT;
                 PRAGMA user_version = 6;",
            )?;
        }
        if version < 7 {
            // Several photos in one message (JSON list), and quote replies.
            db.execute_batch(
                "ALTER TABLE vchat_messages ADD COLUMN photos TEXT;
                 ALTER TABLE vchat_messages ADD COLUMN reply_to TEXT;
                 ALTER TABLE vchat_messages ADD COLUMN reply_preview TEXT;
                 PRAGMA user_version = 7;",
            )?;
        }
        Ok(Self {
            db,
            provider: Provider {
                crypto: RustCrypto::default(),
                storage,
            },
        })
    }

    pub fn meta(&self, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self
            .db
            .query_row("SELECT value FROM vchat_meta WHERE key = ?1", [key], |r| r.get(0))
            .optional()?)
    }

    pub fn meta_string(&self, key: &str) -> Result<Option<String>> {
        Ok(self.meta(key)?.and_then(|v| String::from_utf8(v).ok()))
    }

    pub fn set_meta(&self, key: &str, value: &[u8]) -> Result<()> {
        self.db.execute(
            "INSERT INTO vchat_meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }
}
