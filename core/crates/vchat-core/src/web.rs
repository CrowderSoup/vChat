//! Where a browser keeps its databases. The page's worker says once, before
//! opening anything: on disk (the OPFS VFS it installed) and encrypted with
//! a key it keeps wrapped; or, if not, in memory, gone with the tab.

use rusqlite::{Connection, OpenFlags, Result};
use std::cell::RefCell;

struct Disk {
    vfs: String,
    key: [u8; 32],
}

thread_local! {
    static DISK: RefCell<Option<Disk>> = const { RefCell::new(None) };
}

/// Keep databases in `vfs`, encrypted with `key` (SQLite3MultipleCiphers,
/// ChaCha20-Poly1305, journals too).
pub fn use_disk(vfs: &str, key: [u8; 32]) {
    DISK.set(Some(Disk {
        // The cipher's layer over the VFS; it makes it on first use.
        vfs: format!("multipleciphers-{vfs}"),
        key,
    }));
}

pub(crate) fn connect(name: &str) -> Result<Connection> {
    DISK.with_borrow(|disk| {
        let Some(disk) = disk else { return Connection::open(name) };
        let db = Connection::open_with_flags_and_vfs(name, OpenFlags::default(), disk.vfs.as_str())?;
        let hex: String = disk.key.iter().map(|b| format!("{b:02x}")).collect();
        db.pragma_update(None, "cipher", "chacha20")?;
        db.pragma_update(None, "key", format!("raw:{hex}"))?;
        // Fails here, not later, if the key isn't this database's.
        db.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))?;
        Ok(db)
    })
}
