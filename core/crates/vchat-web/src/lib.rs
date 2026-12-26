//! vChat's core for a browser tab, which is a device of its own.
//!
//! Load it in a **dedicated Web Worker**: its HTTP is synchronous and its
//! storage (OPFS) only exists there. Only one worker per origin can have the
//! storage open; a second tab's [`install_storage`] fails.
#![cfg(target_arch = "wasm32")]

use serde::Serialize;
use sqlite_wasm_vfs::sahpool::{install, OpfsSAHPoolCfg};
use std::path::Path;
use vchat_core::{Client, SoftwareP256};
use wasm_bindgen::prelude::*;

const DB: &str = "vchat.db";

fn failure(e: impl std::fmt::Display) -> JsError {
    JsError::new(&e.to_string())
}

fn json(value: &impl Serialize) -> Result<String, JsError> {
    serde_json::to_string(value).map_err(failure)
}

/// A panic says where it was in the console, not just "unreachable".
#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
}

/// Keep this browser's chats across visits. Call once, before anything
/// else; without it everything is in memory and goes with the tab.
#[wasm_bindgen]
pub async fn install_storage() -> Result<(), JsError> {
    install::<sqlite_wasm_rs::WasmOsCallback>(&OpfsSAHPoolCfg::default(), true)
        .await
        .map(|_| ())
        .map_err(|e| JsError::new(&format!("{e:?}")))
}

/// A new signing key for this browser (32 secret bytes: the caller stores
/// them wrapped).
#[wasm_bindgen]
pub fn new_signing_key() -> Vec<u8> {
    SoftwareP256::generate().to_bytes()
}

/// The signed-in device. Values come back as JSON.
#[wasm_bindgen]
pub struct Device(Client<SoftwareP256>);

#[wasm_bindgen]
impl Device {
    #[wasm_bindgen(constructor)]
    pub fn open(server: &str, token: &str, signing_key: &[u8]) -> Result<Device, JsError> {
        let signer = SoftwareP256::from_bytes(signing_key).ok_or_else(|| JsError::new("bad signing key"))?;
        Client::open(Path::new(DB), server, token, signer).map(Device).map_err(failure)
    }

    pub fn sync(&mut self) -> Result<String, JsError> {
        json(&self.0.sync().map_err(failure)?)
    }

    pub fn chat_summaries(&self) -> Result<String, JsError> {
        json(&self.0.chat_summaries().map_err(failure)?)
    }

    pub fn messages(&self, chat: &str) -> Result<String, JsError> {
        json(&self.0.messages(chat).map_err(failure)?)
    }

    pub fn start_dm(&mut self, handle: &str) -> Result<String, JsError> {
        json(&self.0.start_dm(handle).map_err(failure)?)
    }

    pub fn send_text(&mut self, chat: &str, text: &str) -> Result<String, JsError> {
        json(&self.0.send_text(chat, text).map_err(failure)?)
    }

    /// `jpeg`: resized, without metadata.
    pub fn send_photo(&mut self, chat: &str, jpeg: &[u8], width: u32, height: u32, caption: &str) -> Result<String, JsError> {
        json(&self.0.send_photo(chat, jpeg, width, height, caption).map_err(failure)?)
    }

    pub fn photo(&self, message: &str, index: usize) -> Result<Vec<u8>, JsError> {
        self.0.photo_at(message, index).map_err(failure)
    }
}
