use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("not signed in, or the device was signed out")]
    Unauthorized,
    #[error("couldn't reach vChat: {0}")]
    Network(String),
    #[error("vChat said {status}: {body}")]
    Server { status: u16, body: String },
    #[error("someone else changed the chat first; sync and try again")]
    Conflict,
    #[error("there's no @{0} on vChat")]
    NoSuchUser(String),
    /// Has an account, but no device yet: invite them and they're added
    /// once they install vChat.
    #[error("@{0} hasn't installed vChat yet")]
    NotInstalled(String),
    #[error("a key from the server didn't check out: {0}")]
    BadKey(String),
    #[error("no such chat")]
    NoSuchChat,
    #[error("storage: {0}")]
    Storage(String),
    #[error("encryption: {0}")]
    Mls(String),
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::Storage(e.to_string())
    }
}

/// OpenMLS errors are many generic types; keep their message.
pub(crate) fn mls<E: std::fmt::Debug>(e: E) -> Error {
    Error::Mls(format!("{e:?}"))
}
