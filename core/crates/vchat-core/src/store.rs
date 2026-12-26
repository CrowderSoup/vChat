//! Local storage: one SQLite file per device.
//!
//! Two connections to the same file: one owned by OpenMLS's storage provider
//! (its own tables, `openmls_sqlite_storage`), one for vChat's tables. M3
//! encrypts the file (SQLCipher, key wrapped by Android Keystore).
//!
//! In a browser they're two files instead: the OPFS storage takes only one
//! connection per file. Nothing relied on them sharing one (a transaction
//! never spans both connections).

use crate::error::{Error, Result};
use openmls_rust_crypto::RustCrypto;
use openmls_sqlite_storage::{Codec, SqliteStorageProvider};
use openmls_traits::OpenMlsProvider;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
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
    #[cfg(not(target_arch = "wasm32"))]
    let db = Connection::open(path)?;
    #[cfg(target_arch = "wasm32")]
    let db = crate::web::connect(&path.to_string_lossy())?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    #[cfg(not(target_arch = "wasm32"))] // no shared memory in a browser
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "foreign_keys", "ON")?;
    Ok(db)
}

#[cfg(not(target_arch = "wasm32"))]
fn mls_path(path: &Path) -> std::path::PathBuf {
    path.to_path_buf()
}

#[cfg(target_arch = "wasm32")]
fn mls_path(path: &Path) -> std::path::PathBuf {
    path.with_extension("mls.db")
}

/// Bring the database to `version` with `sql`, unless it's there already:
/// both in one IMMEDIATE transaction (another connection waits, then skips it).
fn migrate(db: &mut Connection, version: i64, sql: &str) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if current < version {
        tx.execute_batch(sql)?;
        tx.execute_batch(&format!("PRAGMA user_version = {version}"))?;
    }
    tx.commit()?;
    Ok(())
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| Error::Storage(e.to_string()))?;
        }
        let mut storage = SqliteStorageProvider::<JsonCodec, Connection>::new(open(&mls_path(path))?);
        storage
            .run_migrations()
            .map_err(|e| Error::Storage(e.to_string()))?;
        let mut db = open(path)?;
        // vChat's own tables, versioned with user_version. Each step runs in
        // its own transaction along with its version bump, so a crash part
        // way leaves the database as it was and the step runs again.
        migrate(
            &mut db,
            1,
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
                 CREATE INDEX IF NOT EXISTS vchat_messages_outbox ON vchat_messages(state) WHERE state = 'pending';",
        )?;
        // M4: spaces and channels, notification settings, mentions, photos.
        migrate(
            &mut db,
            2,
            "ALTER TABLE vchat_chats ADD COLUMN space BLOB;
                 ALTER TABLE vchat_chats ADD COLUMN notify TEXT NOT NULL DEFAULT 'all';
                 ALTER TABLE vchat_chats ADD COLUMN save_photos INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE vchat_messages ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]';
                 ALTER TABLE vchat_messages ADD COLUMN photo TEXT;",
        )?;
        // Reactions: one row per person per emoji per message.
        migrate(
            &mut db,
            3,
            "CREATE TABLE IF NOT EXISTS vchat_reactions (
                     message_id TEXT NOT NULL,
                     handle TEXT NOT NULL,
                     emoji TEXT NOT NULL,
                     PRIMARY KEY (message_id, handle, emoji)
                 );",
        )?;
        // Your other devices, and whether you've let them in (M5).
        migrate(
            &mut db,
            4,
            "CREATE TABLE IF NOT EXISTS vchat_own_devices (
                     device_id TEXT PRIMARY KEY,
                     signature_key BLOB NOT NULL,
                     name TEXT,
                     platform TEXT,
                     -- approved: added to your chats; pending: waiting for you; known: was here first
                     state TEXT NOT NULL,
                     first_seen INTEGER NOT NULL
                 );",
        )?;
        // People invited before they installed vChat: added once they have.
        migrate(
            &mut db,
            5,
            "CREATE TABLE IF NOT EXISTS vchat_pending_invites (
                     group_id BLOB NOT NULL,
                     handle TEXT NOT NULL,
                     created_at INTEGER NOT NULL,
                     PRIMARY KEY (group_id, handle)
                 );",
        )?;
        // Link cards (JSON).
        migrate(
            &mut db,
            6,
            "ALTER TABLE vchat_messages ADD COLUMN link TEXT;",
        )?;
        // Several photos in one message (JSON list), and quote replies.
        migrate(
            &mut db,
            7,
            "ALTER TABLE vchat_messages ADD COLUMN photos TEXT;
                 ALTER TABLE vchat_messages ADD COLUMN reply_to TEXT;
                 ALTER TABLE vchat_messages ADD COLUMN reply_preview TEXT;",
        )?;
        // ✓✓: an outgoing message reached everyone's devices (the server
        // says so). 0: not yet (asked about on sync), 1: delivered, NULL:
        // unknown. Messages from before this version are unknown: the server
        // never tracked them, so they show one check and are never asked
        // about; ones still in the outbox will be tracked.
        migrate(
            &mut db,
            8,
            "ALTER TABLE vchat_messages ADD COLUMN delivered INTEGER;
                 UPDATE vchat_messages SET delivered = 0 WHERE state IN ('pending', 'failed');
                 CREATE INDEX IF NOT EXISTS vchat_messages_undelivered
                     ON vchat_messages(received_at) WHERE outgoing = 1 AND delivered = 0;",
        )?;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn version(db: &Connection) -> i64 {
        db.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn migrations_run_once_and_a_failed_step_leaves_no_trace() {
        let dir = std::env::temp_dir().join(format!("vchat-store-{}", uuid::Uuid::new_v4()));
        let path = dir.join("vchat.db");
        assert_eq!(version(&Store::open(&path).unwrap().db), 8);
        // Again: nothing to do (no "duplicate column").
        assert_eq!(version(&Store::open(&path).unwrap().db), 8);
        // A step failing part way: neither its first statement nor its version stick.
        let mut db = open(&path).unwrap();
        assert!(migrate(&mut db, 9, "CREATE TABLE half_done (x); SELECT * FROM no_such_table;").is_err());
        let half: i64 = db
            .query_row("SELECT count(*) FROM sqlite_master WHERE name = 'half_done'", [], |r| r.get(0))
            .unwrap();
        assert_eq!((half, version(&db)), (0, 8));
        let _ = std::fs::remove_dir_all(dir);
    }

    fn delivered(db: &Connection, id: &str) -> Option<i64> {
        db.query_row("SELECT delivered FROM vchat_messages WHERE id = ?1", [id], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn a_v7_database_moves_to_v8() {
        let dir = std::env::temp_dir().join(format!("vchat-store-{}", uuid::Uuid::new_v4()));
        let path = dir.join("vchat.db");
        // A version 7 database, as the previous app left it.
        Store::open(&path).unwrap();
        {
            let db = Connection::open(&path).unwrap();
            db.execute_batch(
                "DROP INDEX vchat_messages_undelivered;
                 ALTER TABLE vchat_messages DROP COLUMN delivered;
                 PRAGMA user_version = 7;
                 INSERT INTO vchat_chats (group_id, kind, created_at) VALUES (x'01', 'dm', 0);",
            )
            .unwrap();
            for (id, outgoing, state) in [("old-sent", 1, "sent"), ("old-pending", 1, "pending"), ("theirs", 0, "sent")] {
                db.execute(
                    "INSERT INTO vchat_messages (id, group_id, sender_handle, body, kind, sent_at, received_at, outgoing, state)
                     VALUES (?1, x'01', 'a', 'hi', 'text', 0, 0, ?2, ?3)",
                    params![id, outgoing, state],
                )
                .unwrap();
            }
        }
        let store = Store::open(&path).unwrap();
        assert_eq!(version(&store.db), 8);
        // Sent before the server tracked it: unknown (one check, never asked about).
        assert_eq!(delivered(&store.db, "old-sent"), None);
        // Still in the outbox: it'll go with its id, so it's asked about.
        assert_eq!(delivered(&store.db, "old-pending"), Some(0));
        // The sync's question uses the partial index.
        let plan: String = store
            .db
            .query_row(
                "EXPLAIN QUERY PLAN SELECT id FROM vchat_messages
                 WHERE outgoing = 1 AND state = 'sent' AND delivered = 0 AND kind != 'reaction' AND received_at > 0
                 ORDER BY received_at DESC LIMIT 500",
                [],
                |r| r.get(3),
            )
            .unwrap();
        assert!(plan.contains("vchat_messages_undelivered"), "{plan}");
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
