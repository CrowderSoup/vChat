//! vChat's client core: what a device does, independent of its UI.
//!
//! - [`signer`]: the device's long-lived P-256 signing key ([`DeviceSigner`]).
//!   Software here (tests, CLI, Linux); Android Keystore later, behind the
//!   same trait. OpenMLS only ever asks it to sign, in DER.
//! - [`store`]: local storage, one SQLite file: OpenMLS's state
//!   (`openmls_sqlite_storage`) and vChat's own (chats, messages, cursor).
//! - [`api`]: the server's HTTP API.
//! - [`client`]: the operations: register, start a DM, send, sync.
//!
//! The server only ever sees ciphertext and routing metadata (which device is
//! in which group). A message's text lives inside an MLS application message
//! as an [`envelope::AppMessage`].

pub mod api;
pub mod client;
pub mod envelope;
pub mod error;
mod files;
mod http;
pub mod link;
pub mod photo;
pub mod signer;
pub mod store;
#[cfg(target_arch = "wasm32")]
pub mod web;

pub use client::{
    clear_staged_photos, link_code, Chat, ChatSummary, Client, Event, Message, OwnDevice, PendingDevice, PhotoFetch,
    PhotoUploader, SealedPhoto, StagedPhoto,
};
pub use envelope::{PhotoRef, ReplyPreview};
pub use link::LinkPreview;
pub use error::{Error, Result};
pub use signer::{DeviceSigner, SoftwareP256};

/// Every vChat group uses this ciphersuite: P-256, so the signing key can
/// live in hardware (Android Keystore, Secure Enclave), plan decision 1.
pub const CIPHERSUITE: openmls::prelude::Ciphersuite =
    openmls::prelude::Ciphersuite::MLS_128_DHKEMP256_AES128GCM_SHA256_P256;
