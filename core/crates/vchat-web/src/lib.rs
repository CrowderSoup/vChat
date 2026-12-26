//! vChat's core for a browser tab, which is a device of its own.
//!
//! Load it in a **dedicated Web Worker** (app/ui/src/web/worker.ts): its HTTP
//! is synchronous and its storage (OPFS) only exists there. Only one worker
//! per origin can have the storage open.
//!
//! [`Device::call`] takes the same commands as the phone app's Tauri ones
//! (app/src-tauri/src/lib.rs), so the UI is the same.
#![cfg(target_arch = "wasm32")]

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use sqlite_wasm_vfs::sahpool::{install, OpfsSAHPoolCfgBuilder};
use std::collections::HashMap;
use std::path::Path;
use vchat_core::{
    envelope::MAX_PHOTOS, Client, Error, Event, LinkPreview, Message, PhotoUploader, SealedPhoto, SoftwareP256,
    StagedPhoto,
};
use wasm_bindgen::prelude::*;

const DB: &str = "vchat.db";
const VFS: &str = "opfs-sahpool";
/// The biggest GIF sent as itself (as the app's GIF_MAX).
const GIF_MAX: usize = 8 * 1024 * 1024;

type Failed = JsError;

fn failure(e: impl std::fmt::Display) -> Failed {
    JsError::new(&e.to_string())
}

/// A panic says where it was in the console, not just "unreachable".
#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
}

/// Keep this browser's chats across visits, encrypted with `key` (32 bytes).
/// Before opening the [`Device`]; without it everything is in memory and
/// goes with the tab.
#[wasm_bindgen]
pub async fn use_disk(key: &[u8]) -> Result<(), Failed> {
    let key: [u8; 32] = key.try_into().map_err(|_| JsError::new("the storage key is 32 bytes"))?;
    // Three databases, each with a journal, and room to spare.
    let config = OpfsSAHPoolCfgBuilder::new().vfs_name(VFS).initial_capacity(12).build();
    install::<sqlite_wasm_rs::WasmOsCallback>(&config, false)
        .await
        .map_err(|e| JsError::new(&format!("storage: {e:?}")))?;
    vchat_core::web::use_disk(VFS, key);
    Ok(())
}

/// A new signing key for this browser (32 secret bytes; the worker keeps
/// them wrapped).
#[wasm_bindgen]
pub fn new_signing_key() -> Vec<u8> {
    SoftwareP256::generate().to_bytes()
}

/// Every command's arguments; each uses its own few.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Args {
    chat: String,
    message: String,
    text: String,
    link: Option<LinkPreview>,
    reply_to: Option<String>,
    emoji: String,
    handle: String,
    name: String,
    title: String,
    space: String,
    mode: String,
    on: bool,
    device: String,
    ids: Vec<String>,
    staged: Vec<String>,
    caption: String,
}

/// A new message to notify about: who, never what (this may be a computer
/// other people can see).
#[derive(Serialize)]
struct Notice {
    chat: String,
    from: String,
}

/// A photo sealed and on its way to the bucket: its chat, and the picture.
struct Uploading {
    chat: String,
    uploader: PhotoUploader,
    sealed: SealedPhoto,
    bytes: Vec<u8>,
}

#[wasm_bindgen]
pub struct Device {
    client: Client<SoftwareP256>,
    uploading: HashMap<u32, Uploading>,
    staged: HashMap<String, (String, StagedPhoto)>,
    next: u32,
}

#[wasm_bindgen]
impl Device {
    #[wasm_bindgen(constructor)]
    pub fn open(server: &str, token: &str, signing_key: &[u8]) -> Result<Device, Failed> {
        let signer = SoftwareP256::from_bytes(signing_key).ok_or_else(|| JsError::new("bad signing key"))?;
        // Uploaded last time but never sent: nothing refers to them now.
        vchat_core::clear_staged_photos(Path::new(DB));
        Ok(Device {
            client: Client::open(Path::new(DB), server, token, signer).map_err(failure)?,
            uploading: HashMap::new(),
            staged: HashMap::new(),
            next: 0,
        })
    }

    /// Run a command; arguments and result are JSON.
    pub fn call(&mut self, command: &str, args: &str) -> Result<String, Failed> {
        let args: Args = serde_json::from_str(args).map_err(failure)?;
        self.run(command, args).map_err(failure)
    }

    /// Encrypt a picture for `chat`; returns a number for the next three.
    pub fn photo_seal(
        &mut self,
        chat: &str,
        bytes: Vec<u8>,
        mime: Option<String>,
        width: u32,
        height: u32,
        preview: &[u8],
    ) -> Result<u32, Failed> {
        if mime.as_deref().is_some_and(|m| m != "image/jpeg") && bytes.len() > GIF_MAX {
            return Err(JsError::new("That GIF is too big to send as a GIF (8 MB at most)."));
        }
        self.client.chat_info(chat).map_err(failure)?; // a chat we're in
        let uploader = self.client.photo_uploader();
        let sealed = uploader
            .seal_as(&bytes, mime.as_deref(), width, height, preview)
            .map_err(failure)?;
        self.next += 1;
        self.uploading.insert(
            self.next,
            Uploading {
                chat: chat.into(),
                uploader,
                sealed,
                bytes,
            },
        );
        Ok(self.next)
    }

    /// Where to PUT it, and what.
    pub fn photo_put_url(&self, upload: u32) -> Option<String> {
        self.uploading.get(&upload).map(|u| u.sealed.put_url.clone())
    }

    pub fn photo_ciphertext(&self, upload: u32) -> Option<Vec<u8>> {
        self.uploading.get(&upload).map(|u| u.sealed.ciphertext.clone())
    }

    /// The upload finished (`ok`) or failed. Returns the staged photo's id.
    pub fn photo_uploaded(&mut self, upload: u32, ok: bool) -> Result<Option<String>, Failed> {
        let Some(up) = self.uploading.remove(&upload).filter(|_| ok) else {
            return Ok(None);
        };
        let photo = up.uploader.uploaded(up.sealed, &up.bytes).map_err(failure)?;
        let id = photo.id.clone();
        self.staged.insert(id.clone(), (up.chat, photo));
        Ok(Some(id))
    }

    /// Where to download a message's picture; nothing if it's here already.
    pub fn photo_url(&self, message: &str, index: usize) -> Result<Option<String>, Failed> {
        self.client.photo_fetch(message, index).and_then(|f| f.url()).map_err(failure)
    }

    /// The downloaded ciphertext: checked, decrypted and kept.
    pub fn photo_downloaded(&self, message: &str, index: usize, ciphertext: &[u8]) -> Result<(), Failed> {
        if ciphertext.len() > vchat_core::photo::MAX_BYTES {
            return Err(JsError::new("the photo is too big"));
        }
        self.client
            .photo_fetch(message, index)
            .and_then(|f| f.downloaded(ciphertext))
            .map(|_| ())
            .map_err(failure)
    }

    /// A picture that's here, as a data: URL.
    pub fn photo(&self, message: &str, index: usize) -> Result<String, Failed> {
        let bytes = self.client.photo_at(message, index).map_err(failure)?;
        // Labelled by its bytes, whatever the message said.
        let mime = vchat_core::photo::sniff(&bytes).unwrap_or("image/jpeg");
        Ok(format!("data:{mime};base64,{}", B64.encode(bytes)))
    }
}

/// Why a command failed, in words for the person.
struct Refused(String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<Error> for Refused {
    fn from(e: Error) -> Self {
        // The worker signs this browser out when it reads this.
        Refused(match e {
            Error::Unauthorized => "This browser was signed out.".into(),
            e => e.to_string(),
        })
    }
}

fn json(value: &impl Serialize) -> Result<String, Refused> {
    serde_json::to_string(value).map_err(|e| Refused(e.to_string()))
}

fn refuse(why: &str) -> Refused {
    Refused(why.into())
}

fn handle(value: &str) -> &str {
    value.trim().trim_start_matches('@')
}

impl Device {
    fn run(&mut self, command: &str, a: Args) -> Result<String, Refused> {
        let client = &mut self.client;
        match command {
            "chats" => json(&client.chat_summaries()?),
            "messages" => {
                client.mark_read(&a.chat)?;
                json(&client.messages(&a.chat)?)
            }
            "send" => {
                let text = a.text.trim();
                if text.is_empty() || text.len() > 20_000 {
                    return Err(refuse("Messages can be up to 20,000 characters"));
                }
                json(&client.queue_text_with_link(&a.chat, text, a.link, a.reply_to.as_deref())?)
            }
            "send_photos" => self.send_photos(a),
            "discard_photos" => {
                for id in &a.staged {
                    if let Some((_, photo)) = self.staged.remove(id) {
                        photo.discard();
                    }
                }
                json(&())
            }
            "react" => {
                let emoji = a.emoji.trim();
                if emoji.is_empty() || emoji.chars().count() > 32 {
                    return Err(refuse("Pick one emoji"));
                }
                json(&client.react(&a.message, emoji)?)
            }
            "retry" => {
                client.retry(&a.message)?;
                json(&())
            }
            "flush" => json(&client.flush_outbox()?),
            "start_dm" => match handle(&a.handle) {
                "" => Err(refuse("Type their handle")),
                h => json(&client.start_dm(h)?),
            },
            "spaces" => json(&client.spaces()?),
            "create_space" => match a.name.trim() {
                n if n.is_empty() || n.len() > 60 => Err(refuse("Give the space a name")),
                n => json(&client.create_space(n)?),
            },
            "create_channel" => json(&client.create_channel(&a.space, &a.name)?),
            "invite" => json(&client.add_to_space(&a.space, handle(&a.handle))?),
            "waiting" => json(&client.waiting_for(&a.chat)?),
            "leave_chat" => {
                client.leave_chat(&a.chat)?;
                json(&())
            }
            "members" => json(&client.space_members(&a.space)?),
            "chat_info" => json(&client.chat_info(&a.chat)?),
            "rename" => json(&client.rename(&a.chat, &a.title)?),
            "set_notify" => {
                client.set_notify(&a.chat, &a.mode)?;
                json(&())
            }
            "set_save_photos" => {
                client.set_save_photos(&a.chat, a.on)?;
                json(&())
            }
            "link_status" => {
                let pending = client.refresh_own_devices().unwrap_or_default();
                json(&serde_json::json!({
                    "code": client.own_link_code(),
                    "awaiting": client.awaiting_approval()?,
                    "pending": pending,
                }))
            }
            "own_devices" => json(&client.own_devices()?),
            "approve_device" => {
                client.approve_device(&a.device)?;
                json(&())
            }
            "reject_device" => {
                client.reject_device(&a.device)?;
                json(&())
            }
            "delivered" => json(&client.mark_delivered(Some(&a.chat), &a.ids)?),
            "sync" => {
                let events = client.sync()?;
                json(&serde_json::json!({ "notices": self.notices(&events)?, "events": events }))
            }
            _ => Err(refuse("This isn't available in a browser")),
        }
    }

    fn send_photos(&mut self, a: Args) -> Result<String, Refused> {
        let caption = a.caption.trim();
        if caption.len() > 20_000 {
            return Err(refuse("Captions can be up to 20,000 characters"));
        }
        let unique: std::collections::BTreeSet<&String> = a.staged.iter().collect();
        if a.staged.is_empty() || a.staged.len() > MAX_PHOTOS || unique.len() != a.staged.len() {
            return Err(refuse("Send up to 10 photos at a time"));
        }
        let photos: Option<Vec<StagedPhoto>> = a
            .staged
            .iter()
            .map(|id| self.staged.get(id).filter(|(chat, _)| *chat == a.chat).map(|(_, p)| p.clone()))
            .collect();
        let photos = photos.ok_or_else(|| refuse("Those photos need uploading again"))?;
        // If it can't be queued they stay staged, to try again.
        let sent = self
            .client
            .queue_staged_photos(&a.chat, &photos, caption, a.reply_to.as_deref())?;
        for id in &a.staged {
            self.staged.remove(id);
        }
        json(&sent)
    }

    fn notices(&self, events: &[Event]) -> Result<Vec<Notice>, Refused> {
        let mut notices: Vec<Notice> = Vec::new();
        for event in events {
            let Event::Message { message } = event else { continue };
            if self.client.should_notify(message)? {
                notices.push(Notice {
                    chat: message.chat.clone(),
                    from: self.sender_name(message)?,
                });
            }
        }
        Ok(notices)
    }

    /// The DM's display name, or their handle.
    fn sender_name(&self, message: &Message) -> Result<String, Refused> {
        let chat = self.client.chat_info(&message.chat)?;
        Ok(match chat.title {
            Some(title) if chat.kind == "dm" => title,
            _ => message.sender_handle.clone(),
        })
    }
}
