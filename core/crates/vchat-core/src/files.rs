//! The photo cache's files. On phones and computers, plain files. In a
//! browser there's no blocking file API that can open a file on demand, so
//! they're rows in their own SQLite database, next to the messages' one
//! (and kept, or not, the same way).

#[cfg(not(target_arch = "wasm32"))]
mod imp {
    use std::io::Result;
    use std::path::Path;

    pub fn exists(path: &Path) -> bool {
        path.is_file()
    }

    pub fn read(path: &Path) -> Result<Vec<u8>> {
        std::fs::read(path)
    }

    /// Writes the whole file or nothing: aside first, then moved, so a
    /// half-written file is never taken for the photo.
    pub fn write(path: &Path, bytes: &[u8]) -> Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let part = path.with_extension(format!("part-{}", uuid::Uuid::new_v4()));
        std::fs::write(&part, bytes)
            .and_then(|()| std::fs::rename(&part, path))
            .inspect_err(|_| {
                let _ = std::fs::remove_file(&part);
            })
    }

    pub fn rename(from: &Path, to: &Path) -> Result<()> {
        std::fs::rename(from, to)
    }

    pub fn remove(path: &Path) {
        let _ = std::fs::remove_file(path);
    }

    pub fn remove_dir(dir: &Path) {
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(target_arch = "wasm32")]
mod imp {
    use rusqlite::{params, Connection, Result};
    use std::cell::RefCell;
    use std::path::Path;

    const DB: &str = "files.db";

    thread_local! {
        // One connection for the worker: the OPFS VFS allows only one per file.
        static FILES: RefCell<Option<Connection>> = const { RefCell::new(None) };
    }

    fn with<T>(f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        FILES.with_borrow_mut(|slot| {
            if slot.is_none() {
                let db = crate::web::connect(DB)?;
                db.execute_batch("CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, data BLOB NOT NULL)")?;
                *slot = Some(db);
            }
            f(slot.as_ref().expect("opened above"))
        })
    }

    fn name(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    pub fn exists(path: &Path) -> bool {
        with(|db| db.query_row("SELECT count(*) FROM files WHERE path = ?1", [name(path)], |r| r.get::<_, i64>(0)))
            .is_ok_and(|n| n > 0)
    }

    pub fn read(path: &Path) -> Result<Vec<u8>> {
        with(|db| db.query_row("SELECT data FROM files WHERE path = ?1", [name(path)], |r| r.get(0)))
    }

    pub fn write(path: &Path, bytes: &[u8]) -> Result<()> {
        with(|db| db.execute("INSERT OR REPLACE INTO files (path, data) VALUES (?1, ?2)", params![name(path), bytes]))
            .map(|_| ())
    }

    pub fn rename(from: &Path, to: &Path) -> Result<()> {
        let moved = with(|db| {
            db.execute("UPDATE OR REPLACE files SET path = ?2 WHERE path = ?1", params![name(from), name(to)])
        })?;
        if moved == 0 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        Ok(())
    }

    pub fn remove(path: &Path) {
        let _ = with(|db| db.execute("DELETE FROM files WHERE path = ?1", [name(path)]));
    }

    pub fn remove_dir(dir: &Path) {
        // By prefix, compared as text (no LIKE wildcards in a path).
        let prefix = format!("{}/", name(dir));
        let _ = with(|db| db.execute("DELETE FROM files WHERE substr(path, 1, length(?1)) = ?1", [prefix]));
    }
}

pub use imp::*;
