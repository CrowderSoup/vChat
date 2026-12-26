//! A signed-in device: its MLS groups, its chats, and the server.
//!
//! One MLS group per chat. A DM is a two-person group; a **space**
//! ("Household") is a hidden roster group of its members, and each of its
//! **channels** is its own group with the same members. Every device is its
//! own member. What a chat is (DM, space, channel; its name; a channel's
//! space) travels inside the group as a `chat.info` message, so the server
//! never learns it.
//!
//! The server orders commits per group: a commit or message is sent for the
//! group's current epoch, and if someone else got there first the server
//! answers 409, this device syncs (processing their commit) and tries again.
//! A device never applies its own commit until the server accepted it.

use crate::api::{b64, unb64, Api, CommitRequest, Envelope};
use crate::envelope::{now_ms, reply_id, AppMessage, ChatInfo, PhotoRef, ReplyPreview, MAX_PHOTOS};
use crate::error::{mls, Error, Result};
use crate::files;
use crate::photo;
use crate::signer::DeviceSigner;
use crate::store::Store;
use crate::CIPHERSUITE;
use openmls::prelude::tls_codec::{Deserialize as _, Serialize as _};
use openmls::prelude::*;
use openmls_traits::OpenMlsProvider;
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// How many past epochs' keys to keep, so a message sent just before a
/// commit still decrypts after it.
const MAX_PAST_EPOCHS: usize = 16;
/// Keep at least this many one-time key packages on the server.
const KEY_PACKAGE_LOW: u32 = 5;
const KEY_PACKAGE_BATCH: usize = 20;
/// Tries for a send or commit that keeps losing the race.
const ATTEMPTS: usize = 4;

const CHAT_COLS: &str = "group_id, kind, peer_handle, title, space, notify, save_photos";
const MESSAGE_COLS: &str =
    "id, sender_handle, body, kind, sent_at, outgoing, state, mentions, photo, link, photos, reply_to, reply_preview, delivered";

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Chat {
    /// Base64 of the MLS group id.
    pub id: String,
    /// "dm", "space" (a space's roster, not shown as a chat) or "channel".
    pub kind: String,
    pub peer_handle: Option<String>,
    pub title: Option<String>,
    /// A channel's space.
    pub space: Option<String>,
    /// "all", "mentions" or "none".
    pub notify: String,
    /// Save this chat's incoming photos to the phone (off by default).
    pub save_photos: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Message {
    pub id: String,
    pub chat: String,
    pub sender_handle: String,
    pub body: String,
    /// "text" or "photo" (body = caption).
    pub kind: String,
    pub sent_at: i64,
    pub outgoing: bool,
    /// Outgoing: "pending" (in the outbox), "sent", or "failed". Incoming: "sent".
    pub state: String,
    /// Outgoing and sent: it's on a device of everyone else in the chat (✓✓).
    /// Never "read": vChat has no read receipts. False also when unknown
    /// (sent before this version): one check, honestly.
    pub delivered: bool,
    pub mentions: Vec<String>,
    /// The first photo (as before several photos).
    pub photo: Option<PhotoRef>,
    /// Every photo, in order (one for a single photo or an older message).
    pub photos: Vec<PhotoRef>,
    /// The message this one quotes, and what it said (from this device's
    /// copy when it has one, else the sender's preview).
    pub reply_to: Option<String>,
    pub reply_preview: Option<ReplyPreview>,
    /// The quoted message is on this device, and the preview is from it.
    /// Otherwise the preview is only the sender's word for it.
    pub reply_found: bool,
    /// A link's card, from the sender.
    pub link: Option<crate::link::LinkPreview>,
    /// Who reacted with what, oldest emoji first.
    pub reactions: Vec<Reaction>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Reaction {
    pub emoji: String,
    pub handles: Vec<String>,
}

/// Another device signed in as you, waiting for your OK before it's added to
/// your chats. Compare `code` with the one it shows.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct PendingDevice {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub code: String,
}

/// Another of your devices that's signed in and in your chats.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct OwnDevice {
    pub id: String,
    pub name: String,
    pub platform: String,
    /// ISO 8601, to within a few minutes.
    pub last_seen: Option<String>,
}

/// A device's 6-digit link code, from its signature key: the new device shows
/// it, your other device shows what the server says the key is. If a server
/// swapped in its own key, the codes differ.
pub fn link_code(signature_key: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(signature_key);
    let n = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
    format!("{:03} {:03}", n / 1000, n % 1000)
}

/// A chat for the chat list: its newest message and how many are unread.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ChatSummary {
    pub chat: Chat,
    pub last: Option<Message>,
    pub unread: u32,
    /// A channel's space's name.
    pub space_title: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
// A sync's events live briefly; boxing Message isn't worth the noise.
#[allow(clippy::large_enum_variant)]
pub enum Event {
    /// Someone added this device to a chat.
    ChatStarted { chat: Chat },
    Message { message: Message },
    /// Someone reacted (or took a reaction back) to a message.
    Reaction { chat: String, message: String },
    /// Your message reached everyone in the chat (✓✓).
    Delivered { chat: String, message: String },
    /// This device is out of a chat (you left it, here or on another device).
    ChatLeft { chat: String },
    /// A message or commit that couldn't be processed (M5: "Repair chat").
    Undecryptable { chat: String, reason: String },
}

pub struct Client<S: DeviceSigner> {
    store: Store,
    api: Api,
    signer: S,
    handle: String,
    device_id: String,
    photos: PathBuf,
    /// People who left a group during this sync: taken out after it.
    departures: Vec<(Vec<u8>, String)>,
}

/// Someone's devices, ready to be added to a group.
struct Invitee {
    handle: String,
    devices: Vec<String>,
    key_packages: Vec<KeyPackage>,
}

impl<S: DeviceSigner> Client<S> {
    /// Open the device's database. The first time (or after the device
    /// changed), this needs the server: it learns who the token belongs to,
    /// and registers the device's key and key packages. After that it works
    /// offline; [`Self::sync`] finishes anything registration left undone.
    pub fn open(db: &Path, server: &str, token: &str, signer: S) -> Result<Self> {
        let store = Store::open(db)?;
        let api = Api::new(server, token)?;
        let (handle, device_id) = match (store.meta_string("handle")?, store.meta_string("device_id")?) {
            (Some(h), Some(d)) => (h, d),
            _ => {
                let me = api.me()?;
                store.set_meta("handle", me.user.handle.as_bytes())?;
                store.set_meta("device_id", me.device.id.as_bytes())?;
                (me.user.handle, me.device.id)
            }
        };
        let photos = photos_dir(db);
        let mut client = Self {
            store,
            api,
            signer,
            handle,
            device_id,
            photos,
            departures: Vec::new(),
        };
        match client.register() {
            Ok(()) | Err(Error::Network(_)) => Ok(client),
            Err(e) => Err(e),
        }
    }

    pub fn handle(&self) -> &str {
        &self.handle
    }

    /// This device's link code (to compare with your other device's prompt).
    pub fn own_link_code(&self) -> String {
        link_code(&self.signer.public_key())
    }

    // --- your other devices ---------------------------------------------------

    /// Your other devices the server lists. One that signed in after this
    /// device is pending until you approve it here; older ones were already
    /// in your chats when this device joined.
    pub fn refresh_own_devices(&mut self) -> Result<Vec<PendingDevice>> {
        let user = self.api.user(&self.handle)?;
        let listed: BTreeSet<String> = user.devices.iter().map(|d| d.id.clone()).collect();
        let mine = user.devices.iter().find(|d| d.id == self.device_id).and_then(|d| d.created_at.clone());
        for device in &user.devices {
            if device.id == self.device_id {
                continue;
            }
            let key = unb64(&device.signature_key)?;
            let older = match (&device.created_at, &mine) {
                (Some(theirs), Some(mine)) => theirs < mine,
                _ => false,
            };
            let state = if older { "known" } else { "pending" };
            self.store.db.execute(
                "INSERT INTO vchat_own_devices (device_id, signature_key, name, platform, state, first_seen)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(device_id) DO UPDATE SET name = excluded.name, platform = excluded.platform",
                params![device.id, key, device.name, device.platform, state, now_ms()],
            )?;
        }
        // Signed out elsewhere: forget them.
        let known: Vec<String> = {
            let mut statement = self.store.db.prepare("SELECT device_id FROM vchat_own_devices")?;
            let rows = statement.query_map([], |r| r.get(0))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        for id in known.iter().filter(|id| !listed.contains(*id)) {
            self.store.db.execute("DELETE FROM vchat_own_devices WHERE device_id = ?1", [id])?;
        }
        if user.devices.iter().any(|d| d.id == self.device_id && d.approved == Some(true)) {
            self.store.set_meta("approved", b"1")?;
        }
        // Approved here before the server kept track: tell it now.
        let approved_here = self.trusted_siblings()?;
        for device in user.devices.iter().filter(|d| d.approved == Some(false) && approved_here.contains(&d.id)) {
            let state: Option<String> = self
                .store
                .db
                .query_row("SELECT state FROM vchat_own_devices WHERE device_id = ?1", [&device.id], |r| r.get(0))
                .ok();
            if state.as_deref() == Some("approved") {
                let _ = self.api.approve_device(&device.id);
            }
        }
        self.heal_own_devices();
        self.remove_signed_out(&listed);
        self.pending_devices()
    }

    /// Your other devices, for the list in You (ones still waiting for your
    /// approval are in [`Self::pending_devices`] instead).
    pub fn own_devices(&self) -> Result<Vec<OwnDevice>> {
        let pending: BTreeSet<String> = self.pending_devices()?.into_iter().map(|d| d.id).collect();
        Ok(self
            .api
            .user(&self.handle)?
            .devices
            .into_iter()
            .filter(|d| d.id != self.device_id && !pending.contains(&d.id))
            .map(|d| OwnDevice {
                id: d.id,
                name: d.name.unwrap_or_else(|| "Device".into()),
                platform: d.platform.unwrap_or_default(),
                last_seen: d.last_seen,
            })
            .collect())
    }

    /// Take your devices that were signed out (not `listed` by the server any
    /// more) out of every chat, so new messages aren't encrypted to them.
    /// Best effort: tried again next sync. If two of your devices do it at
    /// once, the slower one syncs and finds it done.
    fn remove_signed_out(&mut self, listed: &BTreeSet<String>) {
        if !listed.contains(&self.device_id) {
            return;
        }
        let Ok(chats) = self.all_chats() else { return };
        for chat in chats {
            let Ok(group_id) = unb64(&chat.id) else { continue };
            let me = self.handle.clone();
            if let Err(e) = self.remove_members(&group_id, |h, d| h == me && !listed.contains(d), false) {
                log::warn!("couldn't take a signed-out device out of a chat: {e}");
            }
        }
    }

    /// Your devices this one lets into chats: ones it approved, and ones that
    /// were here before it.
    fn trusted_siblings(&self) -> Result<BTreeSet<String>> {
        let mut statement = self
            .store
            .db
            .prepare("SELECT device_id FROM vchat_own_devices WHERE state IN ('approved', 'known')")?;
        let rows = statement.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Add your trusted devices to any chat of this device's they're missing
    /// from (a chat made before they were approved, or by an older version).
    /// Best effort: a device out of key packages is tried again next sync.
    fn heal_own_devices(&mut self) {
        let Ok(trusted) = self.trusted_siblings() else { return };
        if trusted.is_empty() {
            return;
        }
        let Ok(chats) = self.all_chats() else { return };
        let me = self.handle.clone();
        for chat in chats {
            let Ok(group_id) = unb64(&chat.id) else { continue };
            let Ok(members) = self.group_members(&group_id) else { continue };
            let missing: BTreeSet<String> =
                trusted.iter().filter(|id| !members.iter().any(|(_, d)| d == *id)).cloned().collect();
            if missing.is_empty() {
                continue;
            }
            match self.add_to_group(&group_id, &me, Some(&missing)) {
                Ok(()) => {
                    let _ = self.send_info(&group_id, &chat_info(&chat));
                }
                Err(e) => log::warn!("couldn't add your other device to a chat: {e}"),
            }
        }
    }

    pub fn pending_devices(&self) -> Result<Vec<PendingDevice>> {
        let mut statement = self.store.db.prepare(
            "SELECT device_id, signature_key, name, platform FROM vchat_own_devices WHERE state = 'pending' ORDER BY first_seen",
        )?;
        let rows = statement.query_map([], |r| {
            let key: Vec<u8> = r.get(1)?;
            Ok(PendingDevice {
                id: r.get(0)?,
                code: link_code(&key),
                name: r.get::<_, Option<String>>(2)?.unwrap_or_else(|| "Device".into()),
                platform: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Let a new device of yours in: add it to every chat (and space) this
    /// device is in. It starts with no history (plan decision 2).
    pub fn approve_device(&mut self, device_id: &str) -> Result<()> {
        let only: BTreeSet<String> = [device_id.to_string()].into();
        for chat in self.all_chats()? {
            let group_id = unb64(&chat.id)?;
            let already = self.group_members(&group_id)?.iter().any(|(_, d)| d == device_id);
            if !already {
                self.add_to_group(&group_id, &self.handle.clone(), Some(&only))?;
                self.send_info(&group_id, &chat_info(&chat))?;
            }
        }
        self.store
            .db
            .execute("UPDATE vchat_own_devices SET state = 'approved' WHERE device_id = ?1", [device_id])?;
        // So it stops waiting, even if there were no chats to add it to yet.
        self.api.approve_device(device_id)?;
        Ok(())
    }

    /// "Not me": sign that device out.
    pub fn reject_device(&mut self, device_id: &str) -> Result<()> {
        self.api.revoke_device(device_id)?;
        self.store.db.execute("DELETE FROM vchat_own_devices WHERE device_id = ?1", [device_id])?;
        Ok(())
    }

    /// Whether this device has siblings but isn't in any chat yet: it's
    /// waiting for one of them to approve it.
    pub fn awaiting_approval(&self) -> Result<bool> {
        if self.store.meta_string("approved")?.is_some() {
            return Ok(false);
        }
        let siblings: i64 = self
            .store
            .db
            .query_row("SELECT count(*) FROM vchat_own_devices WHERE state = 'known'", [], |r| r.get(0))?;
        Ok(siblings > 0 && self.all_chats()?.is_empty())
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    fn register(&mut self) -> Result<()> {
        let registered = self.store.meta_string("registered_device")?;
        if registered.as_deref() != Some(self.device_id.as_str()) {
            self.api.register_signature_key(&self.signer.public_key())?;
            let last_resort = self.new_key_package(true)?;
            let batch = (0..KEY_PACKAGE_BATCH)
                .map(|_| self.new_key_package(false))
                .collect::<Result<Vec<_>>>()?;
            self.api.upload_key_packages(&batch, Some(&last_resort))?;
            self.store.set_meta("registered_device", self.device_id.as_bytes())?;
        }
        Ok(())
    }

    /// Top up one-time key packages, so others can keep starting chats.
    pub fn top_up_key_packages(&mut self) -> Result<u32> {
        let available = self.api.key_package_count()?;
        if available >= KEY_PACKAGE_LOW {
            return Ok(available);
        }
        let batch = (0..KEY_PACKAGE_BATCH)
            .map(|_| self.new_key_package(false))
            .collect::<Result<Vec<_>>>()?;
        self.api.upload_key_packages(&batch, None)
    }

    fn identity(&self) -> String {
        format!("{}/{}", self.handle, self.device_id)
    }

    fn credential(&self) -> CredentialWithKey {
        CredentialWithKey {
            credential: BasicCredential::new(self.identity().into_bytes()).into(),
            signature_key: self.signer.public_key().into(),
        }
    }

    fn new_key_package(&self, last_resort: bool) -> Result<Vec<u8>> {
        let mut builder = KeyPackage::builder();
        if last_resort {
            builder = builder.mark_as_last_resort();
        }
        let bundle = builder
            .build(CIPHERSUITE, &self.store.provider, &self.signer, self.credential())
            .map_err(mls)?;
        bundle.key_package().tls_serialize_detached().map_err(mls)
    }

    fn load(&self, group_id: &[u8]) -> Result<MlsGroup> {
        MlsGroup::load(self.store.provider.storage(), &GroupId::from_slice(group_id))
            .map_err(mls)?
            .ok_or(Error::NoSuchChat)
    }

    fn join_config() -> MlsGroupJoinConfig {
        MlsGroupJoinConfig::builder()
            .use_ratchet_tree_extension(true)
            .max_past_epochs(MAX_PAST_EPOCHS)
            .build()
    }

    // --- people -------------------------------------------------------------

    /// One fresh key package for each of `handle`'s devices (or just
    /// `only` of them), checked against the keys their devices registered.
    fn invitee(&self, handle: &str, only: Option<&BTreeSet<String>>) -> Result<Invitee> {
        let user = self.api.user(handle)?;
        let claimed = self.api.claim_key_packages(&user.handle)?;
        let mut invitee = Invitee {
            handle: user.handle.clone(),
            devices: Vec::new(),
            key_packages: Vec::new(),
        };
        for item in &claimed {
            if only.is_some_and(|set| !set.contains(&item.device_id)) {
                continue;
            }
            let device = user
                .devices
                .iter()
                .find(|d| d.id == item.device_id)
                .ok_or_else(|| Error::BadKey(format!("unknown device {}", item.device_id)))?;
            invitee
                .key_packages
                .push(self.verify_key_package(&user.handle, device, &item.key_package)?);
            invitee.devices.push(item.device_id.clone());
        }
        if invitee.devices.is_empty() {
            return Err(Error::NoSuchUser(handle.into()));
        }
        Ok(invitee)
    }

    /// A key package from the server must be for the device the server says,
    /// signed with the key that device registered.
    fn verify_key_package(&self, handle: &str, device: &crate::api::UserDevice, data: &str) -> Result<KeyPackage> {
        let bytes = unb64(data)?;
        let key_package = KeyPackageIn::tls_deserialize_exact(&bytes)
            .map_err(|e| Error::BadKey(format!("{e:?}")))?
            .validate(self.store.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(|e| Error::BadKey(format!("{e:?}")))?;
        if key_package.ciphersuite() != CIPHERSUITE {
            return Err(Error::BadKey("wrong ciphersuite".into()));
        }
        let leaf = key_package.leaf_node();
        let identity = identity_of(leaf.credential()).ok_or_else(|| Error::BadKey("not a basic credential".into()))?;
        if identity != format!("{handle}/{}", device.id) {
            return Err(Error::BadKey(format!("credential is for {identity}")));
        }
        if leaf.signature_key().as_slice() != unb64(&device.signature_key)?.as_slice() {
            return Err(Error::BadKey("signature key doesn't match the device's".into()));
        }
        Ok(key_package)
    }

    /// Everyone in a group but this device: handle → device ids.
    fn group_members(&self, group_id: &[u8]) -> Result<Vec<(String, String)>> {
        let group = self.load(group_id)?;
        let mut members = Vec::new();
        for member in group.members() {
            if let Some(id) = identity_of(&member.credential) {
                if let Some((handle, device)) = id.split_once('/') {
                    if device != self.device_id {
                        members.push((handle.to_string(), device.to_string()));
                    }
                }
            }
        }
        Ok(members)
    }

    // --- making groups ------------------------------------------------------------

    /// A new group with these people in it (none is fine: a space before
    /// anyone joins), announced with `info`.
    fn new_group(&mut self, mut invitees: Vec<Invitee>, info: ChatInfo) -> Result<Chat> {
        // Your other devices too (the ones you've let in), unless already listed.
        let mut siblings = self.trusted_siblings()?;
        for invitee in &invitees {
            for device in &invitee.devices {
                siblings.remove(device);
            }
        }
        if !siblings.is_empty() {
            match self.invitee(&self.handle.clone(), Some(&siblings)) {
                Ok(mine) => invitees.push(mine),
                // Fixed up on a later sync (heal_own_devices).
                Err(e) => log::warn!("couldn't add your other devices to a new chat: {e}"),
            }
        }
        let mut group_id = [0u8; 16];
        getrandom::getrandom(&mut group_id).map_err(|e| Error::Mls(e.to_string()))?;
        self.api.create_group(&group_id)?;
        let mut group = MlsGroup::builder()
            .with_group_id(GroupId::from_slice(&group_id))
            .ciphersuite(CIPHERSUITE)
            .use_ratchet_tree_extension(true)
            .max_past_epochs(MAX_PAST_EPOCHS)
            .build(&self.store.provider, &self.signer, self.credential())
            .map_err(mls)?;
        let key_packages: Vec<KeyPackage> = invitees.iter().flat_map(|i| i.key_packages.clone()).collect();
        if !key_packages.is_empty() {
            let devices: Vec<String> = invitees.iter().flat_map(|i| i.devices.clone()).collect();
            let (commit, welcome, _) = group
                .add_members(&self.store.provider, &self.signer, &key_packages)
                .map_err(mls)?;
            let request = CommitRequest {
                group_id: b64(&group_id),
                epoch: group.epoch().as_u64(),
                commit: b64(&commit.tls_serialize_detached().map_err(mls)?),
                welcome: Some(b64(&welcome.tls_serialize_detached().map_err(mls)?)),
                add_devices: &devices,
                remove_devices: &[],
            };
            if let Err(e) = self.api.commit(&request) {
                let _ = group.clear_pending_commit(self.store.provider.storage());
                return Err(e);
            }
            group.merge_pending_commit(&self.store.provider).map_err(mls)?;
        }
        let peer = (info.kind == "dm")
            .then(|| invitees.iter().find(|i| i.handle != self.handle).map(|i| i.handle.clone()))
            .flatten();
        let chat = self.save_chat(&group_id, &info, peer.as_deref())?;
        if !key_packages.is_empty() {
            self.send_info(&group_id, &info)?;
        }
        Ok(chat)
    }

    fn send_info(&mut self, group_id: &[u8], info: &ChatInfo) -> Result<()> {
        let payload = serde_json::to_vec(&AppMessage::info(info.clone())).map_err(|e| Error::Mls(e.to_string()))?;
        self.send_payload(group_id, &payload, None)
    }

    /// Add people (all their devices) to an existing group.
    fn add_to_group(&mut self, group_id: &[u8], handle: &str, only: Option<&BTreeSet<String>>) -> Result<()> {
        for attempt in 0..ATTEMPTS {
            let invitee = self.invitee(handle, only)?;
            let mut group = self.load(group_id)?;
            let (commit, welcome, _) = group
                .add_members(&self.store.provider, &self.signer, &invitee.key_packages)
                .map_err(mls)?;
            let request = CommitRequest {
                group_id: b64(group_id),
                epoch: group.epoch().as_u64(),
                commit: b64(&commit.tls_serialize_detached().map_err(mls)?),
                welcome: Some(b64(&welcome.tls_serialize_detached().map_err(mls)?)),
                add_devices: &invitee.devices,
                remove_devices: &[],
            };
            match self.api.commit(&request) {
                Ok(()) => {
                    group.merge_pending_commit(&self.store.provider).map_err(mls)?;
                    return Ok(());
                }
                Err(Error::Conflict) if attempt + 1 < ATTEMPTS => {
                    group.clear_pending_commit(self.store.provider.storage()).map_err(mls)?;
                    self.sync_inner()?;
                }
                Err(e) => {
                    let _ = group.clear_pending_commit(self.store.provider.storage());
                    return Err(e);
                }
            }
        }
        Err(Error::Conflict)
    }

    // --- chats ----------------------------------------------------------------

    /// Start a DM with `handle` (every one of their devices), or return the
    /// one we already have.
    pub fn start_dm(&mut self, handle: &str) -> Result<Chat> {
        if handle.eq_ignore_ascii_case(&self.handle) {
            return Err(Error::NoSuchUser(handle.into()));
        }
        if let Some(chat) = self.chats()?.into_iter().find(|c| {
            c.kind == "dm" && c.peer_handle.as_deref().is_some_and(|p| p.eq_ignore_ascii_case(handle))
        }) {
            return Ok(chat);
        }
        let invitee = match self.invitee(handle, None) {
            Ok(invitee) => invitee,
            Err(Error::NotInstalled(_)) => return self.dm_waiting_for(handle),
            Err(e) => return Err(e),
        };
        let title = self.api.user(&invitee.handle).ok().map(|u| u.display_name);
        let mut chat = self.new_group(
            vec![invitee],
            ChatInfo {
                kind: "dm".into(),
                title: None,
                space: None,
            },
        )?;
        if let Some(title) = title {
            self.store
                .db
                .execute("UPDATE vchat_chats SET title = ?1 WHERE group_id = ?2", params![title, unb64(&chat.id)?])?;
            chat.title = Some(title);
        }
        Ok(chat)
    }

    /// A DM with someone who hasn't installed vChat yet: just you for now;
    /// they're added when they do (see [`Self::add_waiting`]).
    fn dm_waiting_for(&mut self, handle: &str) -> Result<Chat> {
        self.api.wait_for(handle)?;
        let info = ChatInfo {
            kind: "dm".into(),
            title: None,
            space: None,
        };
        let chat = self.new_group(Vec::new(), info)?;
        let group_id = unb64(&chat.id)?;
        self.store
            .db
            .execute("UPDATE vchat_chats SET peer_handle = ?1 WHERE group_id = ?2", params![handle, group_id])?;
        self.remember_invite(&group_id, handle)?;
        self.chat_info(&chat.id)
    }

    fn remember_invite(&self, group_id: &[u8], handle: &str) -> Result<()> {
        self.store.db.execute(
            "INSERT OR IGNORE INTO vchat_pending_invites (group_id, handle, created_at) VALUES (?1, ?2, ?3)",
            params![group_id, handle, now_ms()],
        )?;
        Ok(())
    }

    /// People invited (to a space or DM) who hadn't installed vChat: add the
    /// ones who have since. Returns how many were added.
    pub fn add_waiting(&mut self) -> Result<usize> {
        let waiting: Vec<(Vec<u8>, String)> = {
            let mut statement = self.store.db.prepare("SELECT group_id, handle FROM vchat_pending_invites")?;
            let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        let mut added = 0;
        for (group_id, handle) in waiting {
            let done = match self.chat(&group_id)? {
                None => true, // the chat is gone
                Some(chat) if chat.kind == "space" => match self.add_to_space(&chat.id, &handle) {
                    Ok(true) => {
                        added += 1;
                        true
                    }
                    Ok(false) | Err(Error::NotInstalled(_)) => false,
                    Err(e) => {
                        log::warn!("couldn't add a waiting invitee: {e}");
                        false
                    }
                },
                Some(chat) => match self.add_to_group(&group_id, &handle, None) {
                    Ok(()) => {
                        let _ = self.send_info(&group_id, &chat_info(&chat));
                        if let Some(title) = self.api.user(&handle).ok().map(|u| u.display_name) {
                            self.store
                                .db
                                .execute("UPDATE vchat_chats SET title = ?1 WHERE group_id = ?2", params![title, group_id])?;
                        }
                        added += 1;
                        true
                    }
                    Err(Error::NotInstalled(_)) => false,
                    Err(e) => {
                        log::warn!("couldn't add a waiting invitee: {e}");
                        false
                    }
                },
            };
            if done {
                self.store.db.execute(
                    "DELETE FROM vchat_pending_invites WHERE group_id = ?1 AND handle = ?2",
                    params![group_id, handle],
                )?;
            }
        }
        Ok(added)
    }

    /// Who's invited to a chat but hasn't installed vChat yet.
    pub fn waiting_for(&self, chat: &str) -> Result<Vec<String>> {
        let mut statement = self
            .store
            .db
            .prepare("SELECT handle FROM vchat_pending_invites WHERE group_id = ?1 ORDER BY created_at")?;
        let rows = statement.query_map([unb64(chat)?], |r| r.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// A new space with one channel, #general. Add people with [`Self::add_to_space`].
    pub fn create_space(&mut self, name: &str) -> Result<Chat> {
        let space = self.new_group(
            Vec::new(),
            ChatInfo {
                kind: "space".into(),
                title: Some(name.trim().into()),
                space: None,
            },
        )?;
        self.create_channel(&space.id, "general")?;
        Ok(space)
    }

    pub fn spaces(&self) -> Result<Vec<Chat>> {
        Ok(self.all_chats()?.into_iter().filter(|c| c.kind == "space").collect())
    }

    /// A space's channels.
    pub fn channels(&self, space: &str) -> Result<Vec<Chat>> {
        Ok(self
            .all_chats()?
            .into_iter()
            .filter(|c| c.kind == "channel" && c.space.as_deref() == Some(space))
            .collect())
    }

    /// The people in a space (handles), this device's person included.
    pub fn space_members(&self, space: &str) -> Result<Vec<String>> {
        let mut handles: BTreeSet<String> = self
            .group_members(&unb64(space)?)?
            .into_iter()
            .map(|(handle, _)| handle)
            .collect();
        handles.insert(self.handle.clone());
        Ok(handles.into_iter().collect())
    }

    /// A new channel in a space, with everyone in the space.
    pub fn create_channel(&mut self, space: &str, name: &str) -> Result<Chat> {
        let name = name.trim().trim_start_matches('#').to_lowercase().replace(' ', "-");
        if name.is_empty() || name.len() > 40 {
            return Err(Error::Mls("channel names are 1–40 characters".into()));
        }
        let space_id = unb64(space)?;
        let mut by_handle: std::collections::BTreeMap<String, BTreeSet<String>> = Default::default();
        for (handle, device) in self.group_members(&space_id)? {
            by_handle.entry(handle).or_default().insert(device);
        }
        let mut invitees = Vec::new();
        for (handle, devices) in &by_handle {
            invitees.push(self.invitee(handle, Some(devices))?);
        }
        self.new_group(
            invitees,
            ChatInfo {
                kind: "channel".into(),
                title: Some(name),
                space: Some(space.to_string()),
            },
        )
    }

    /// Add someone to a space: to its roster and every channel. `false`: they
    /// haven't installed vChat yet, and are added once they do.
    pub fn add_to_space(&mut self, space: &str, handle: &str) -> Result<bool> {
        if self.space_members(space)?.iter().any(|h| h.eq_ignore_ascii_case(handle)) {
            return Ok(true);
        }
        let space_id = unb64(space)?;
        let space_chat = self.chat(&space_id)?.ok_or(Error::NoSuchChat)?;
        match self.add_to_group(&space_id, handle, None) {
            Err(Error::NotInstalled(_)) => {
                self.api.wait_for(handle)?;
                self.remember_invite(&space_id, handle)?;
                return Ok(false);
            }
            other => other?,
        }
        self.send_info(&space_id, &chat_info(&space_chat))?;
        for channel in self.channels(space)? {
            let id = unb64(&channel.id)?;
            self.add_to_group(&id, handle, None)?;
            self.send_info(&id, &chat_info(&channel))?;
        }
        Ok(true)
    }

    // --- leaving ------------------------------------------------------------------

    /// Leave a chat; a space means its every channel too. Your other devices
    /// leave with this one; the others in it see you go.
    pub fn leave_chat(&mut self, chat: &str) -> Result<()> {
        let group_id = unb64(chat)?;
        let found = self.chat(&group_id)?.ok_or(Error::NoSuchChat)?;
        if found.kind == "space" {
            for channel in self.channels(chat)? {
                self.leave_group(&unb64(&channel.id)?)?;
            }
        }
        self.leave_group(&group_id)
    }

    fn leave_group(&mut self, group_id: &[u8]) -> Result<()> {
        let payload = serde_json::to_vec(&AppMessage::leave()).map_err(|e| Error::Mls(e.to_string()))?;
        self.send_payload(group_id, &payload, None)?;
        self.api.leave_group(group_id)?;
        self.forget(group_id)
    }

    /// Drop a chat from this device: its messages, photos and keys.
    fn forget(&mut self, group_id: &[u8]) -> Result<()> {
        let photos: Vec<String> = {
            let mut statement = self
                .store
                .db
                .prepare("SELECT id FROM vchat_messages WHERE group_id = ?1 AND (photo IS NOT NULL OR photos IS NOT NULL)")?;
            let rows = statement.query_map([group_id], |r| r.get(0))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        for id in photos {
            for index in 0..MAX_PHOTOS {
                files::remove(&self.photo_path(&id, index));
            }
        }
        self.store.db.execute(
            "DELETE FROM vchat_reactions WHERE message_id IN (SELECT id FROM vchat_messages WHERE group_id = ?1)",
            [group_id],
        )?;
        self.store.db.execute("DELETE FROM vchat_messages WHERE group_id = ?1", [group_id])?;
        self.store.db.execute("DELETE FROM vchat_pending_invites WHERE group_id = ?1", [group_id])?;
        self.store.db.execute("DELETE FROM vchat_chats WHERE group_id = ?1", [group_id])?;
        if let Ok(mut group) = self.load(group_id) {
            group.delete(self.store.provider.storage()).map_err(mls)?;
        }
        Ok(())
    }

    /// Take someone who left out of a group. One device does it: the
    /// remaining member with the lowest leaf (so they don't all race).
    fn remove_departed(&mut self, group_id: &[u8], handle: &str) -> Result<()> {
        self.remove_members(group_id, |h, _| h == handle, true)
    }

    /// Take the members `gone(handle, device)` picks out of a group. `elect`:
    /// only if this device has the lowest leaf of those staying.
    fn remove_members(&mut self, group_id: &[u8], gone: impl Fn(&str, &str) -> bool, elect: bool) -> Result<()> {
        for attempt in 0..ATTEMPTS {
            let Ok(mut group) = self.load(group_id) else { return Ok(()) };
            let of = |m: &Member| identity_of(&m.credential).and_then(|id| id.split_once('/').map(|(h, d)| (h.to_string(), d.to_string())));
            let leaving: Vec<(LeafNodeIndex, String)> = group
                .members()
                .filter_map(|m| of(&m).filter(|(h, d)| gone(h, d)).map(|(_, d)| (m.index, d)))
                .collect();
            if leaving.is_empty() {
                return Ok(());
            }
            let first_remaining = group
                .members()
                .filter(|m| of(m).is_some_and(|(h, d)| !gone(&h, &d)))
                .map(|m| m.index)
                .min();
            if elect && first_remaining != Some(group.own_leaf_index()) {
                return Ok(());
            }
            let leaves: Vec<LeafNodeIndex> = leaving.iter().map(|(i, _)| *i).collect();
            let devices: Vec<String> = leaving.into_iter().map(|(_, d)| d).collect();
            let (commit, _, _) = group
                .remove_members(&self.store.provider, &self.signer, &leaves)
                .map_err(mls)?;
            let request = CommitRequest {
                group_id: b64(group_id),
                epoch: group.epoch().as_u64(),
                commit: b64(&commit.tls_serialize_detached().map_err(mls)?),
                welcome: None,
                add_devices: &[],
                remove_devices: &devices,
            };
            match self.api.commit(&request) {
                Ok(()) => {
                    group.merge_pending_commit(&self.store.provider).map_err(mls)?;
                    return Ok(());
                }
                Err(Error::Conflict) if attempt + 1 < ATTEMPTS => {
                    group.clear_pending_commit(self.store.provider.storage()).map_err(mls)?;
                    self.sync_inner()?;
                }
                Err(e) => {
                    let _ = group.clear_pending_commit(self.store.provider.storage());
                    return Err(e);
                }
            }
        }
        Err(Error::Conflict)
    }

    /// Rename a channel or space, for everyone in it.
    pub fn rename(&mut self, chat: &str, title: &str) -> Result<Chat> {
        let group_id = unb64(chat)?;
        let mut current = self.chat(&group_id)?.ok_or(Error::NoSuchChat)?;
        if current.kind == "dm" {
            return Err(Error::Mls("a DM can't be renamed".into()));
        }
        let title = if current.kind == "channel" {
            title.trim().trim_start_matches('#').to_lowercase().replace(' ', "-")
        } else {
            title.trim().to_string()
        };
        current.title = Some(title.clone());
        self.send_info(&group_id, &chat_info(&current))?;
        self.store
            .db
            .execute("UPDATE vchat_chats SET title = ?1 WHERE group_id = ?2", params![title, group_id])?;
        Ok(current)
    }

    /// "all", "mentions" or "none" (stays on this phone).
    pub fn set_notify(&self, chat: &str, mode: &str) -> Result<()> {
        if !matches!(mode, "all" | "mentions" | "none") {
            return Err(Error::Mls("notify is all, mentions or none".into()));
        }
        self.store
            .db
            .execute("UPDATE vchat_chats SET notify = ?1 WHERE group_id = ?2", params![mode, unb64(chat)?])?;
        Ok(())
    }

    pub fn set_save_photos(&self, chat: &str, on: bool) -> Result<()> {
        self.store.db.execute(
            "UPDATE vchat_chats SET save_photos = ?1 WHERE group_id = ?2",
            params![on as i64, unb64(chat)?],
        )?;
        Ok(())
    }

    /// Whether a new incoming message should make a notification.
    pub fn should_notify(&self, message: &Message) -> Result<bool> {
        let Some(chat) = self.chat(&unb64(&message.chat)?)? else {
            return Ok(false);
        };
        Ok(!message.outgoing
            && match chat.notify.as_str() {
                "none" => false,
                "mentions" => self.mentions_me(message),
                _ => true,
            })
    }

    pub fn mentions_me(&self, message: &Message) -> bool {
        message.mentions.iter().any(|h| h.eq_ignore_ascii_case(&self.handle))
    }

    fn save_chat(&self, group_id: &[u8], info: &ChatInfo, peer: Option<&str>) -> Result<Chat> {
        let space = info.space.as_deref().map(unb64).transpose()?;
        self.store.db.execute(
            "INSERT OR IGNORE INTO vchat_chats (group_id, kind, peer_handle, title, space, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![group_id, info.kind, peer, info.title, space, now_ms()],
        )?;
        self.chat(group_id)?.ok_or(Error::NoSuchChat)
    }

    fn chat(&self, group_id: &[u8]) -> Result<Option<Chat>> {
        Ok(self
            .store
            .db
            .query_row(
                &format!("SELECT {CHAT_COLS} FROM vchat_chats WHERE group_id = ?1"),
                [group_id],
                row_chat,
            )
            .optional()?)
    }

    fn all_chats(&self) -> Result<Vec<Chat>> {
        let mut statement = self
            .store
            .db
            .prepare(&format!("SELECT {CHAT_COLS} FROM vchat_chats ORDER BY created_at"))?;
        let rows = statement.query_map([], row_chat)?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// DMs and channels (not spaces' rosters).
    pub fn chats(&self) -> Result<Vec<Chat>> {
        Ok(self.all_chats()?.into_iter().filter(|c| c.kind != "space").collect())
    }

    pub fn chat_info(&self, chat: &str) -> Result<Chat> {
        self.chat(&unb64(chat)?)?.ok_or(Error::NoSuchChat)
    }

    pub fn messages(&self, chat: &str) -> Result<Vec<Message>> {
        let group_id = unb64(chat)?;
        let mut statement = self.store.db.prepare(&format!(
            "SELECT {MESSAGE_COLS} FROM vchat_messages WHERE group_id = ?1 AND kind != 'reaction' ORDER BY received_at, rowid"
        ))?;
        let rows = statement.query_map([&group_id], |r| row_message(r, chat))?;
        let mut messages: Vec<Message> = rows.collect::<std::result::Result<_, _>>()?;
        // A quote of a message that's here comes from it, not the sender.
        let here: std::collections::HashMap<String, ReplyPreview> = messages
            .iter()
            .map(|m| (m.id.clone(), ReplyPreview::of(&m.sender_handle, &m.body, !m.photos.is_empty())))
            .collect();
        for message in &mut messages {
            message.reactions = self.reactions(&message.id)?;
            if let Some(preview) = message.reply_to.as_ref().and_then(|id| here.get(id)) {
                message.reply_preview = Some(preview.clone());
                message.reply_found = true;
            }
        }
        Ok(messages)
    }

    fn reactions(&self, message_id: &str) -> Result<Vec<Reaction>> {
        let mut statement = self
            .store
            .db
            .prepare("SELECT emoji, handle FROM vchat_reactions WHERE message_id = ?1 ORDER BY rowid")?;
        let rows = statement.query_map([message_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut reactions: Vec<Reaction> = Vec::new();
        for row in rows {
            let (emoji, handle) = row?;
            match reactions.iter_mut().find(|r| r.emoji == emoji) {
                Some(r) => r.handles.push(handle),
                None => reactions.push(Reaction { emoji, handles: vec![handle] }),
            }
        }
        Ok(reactions)
    }

    fn apply_reaction(&self, sender: &str, message: &AppMessage) -> Result<Option<String>> {
        let Some(target) = &message.target else { return Ok(None) };
        // Any one emoji: ZWJ sequences (👨‍👩‍👧) and skin tones run to a dozen code points.
        let emoji: String = message.body.chars().take(32).collect();
        if emoji.is_empty() {
            return Ok(None);
        }
        if message.remove {
            self.store.db.execute(
                "DELETE FROM vchat_reactions WHERE message_id = ?1 AND handle = ?2 AND emoji = ?3",
                params![target, sender, emoji],
            )?;
        } else {
            self.store.db.execute(
                "INSERT OR IGNORE INTO vchat_reactions (message_id, handle, emoji) VALUES (?1, ?2, ?3)",
                params![target, sender, emoji],
            )?;
        }
        Ok(Some(target.clone()))
    }

    /// React to a message (or take your reaction back): shown at once, sent
    /// through the outbox.
    pub fn react(&mut self, message_id: &str, emoji: &str) -> Result<Message> {
        let target = self.message(message_id)?.ok_or(Error::NoSuchChat)?;
        let mine = self
            .reactions(message_id)?
            .iter()
            .any(|r| r.emoji == emoji && r.handles.iter().any(|h| h == &self.handle));
        let reaction = AppMessage::reaction(message_id, emoji, mine);
        self.apply_reaction(&self.handle.clone(), &reaction)?;
        self.queue(&target.chat, reaction)?;
        self.message(message_id)?.ok_or(Error::NoSuchChat)
    }

    /// The chat list: newest activity first.
    pub fn chat_summaries(&self) -> Result<Vec<ChatSummary>> {
        let spaces: std::collections::HashMap<String, Option<String>> =
            self.spaces()?.into_iter().map(|s| (s.id, s.title)).collect();
        let mut summaries = Vec::new();
        for chat in self.chats()? {
            let group_id = unb64(&chat.id)?;
            let last = self
                .store
                .db
                .query_row(
                    &format!(
                        "SELECT {MESSAGE_COLS} FROM vchat_messages WHERE group_id = ?1 AND kind != 'reaction'
                         ORDER BY received_at DESC, rowid DESC LIMIT 1"
                    ),
                    [&group_id],
                    |r| row_message(r, &chat.id),
                )
                .optional()?;
            let unread: u32 = self.store.db.query_row(
                "SELECT count(*) FROM vchat_messages WHERE group_id = ?1 AND read = 0 AND kind != 'reaction'",
                [&group_id],
                |r| r.get(0),
            )?;
            let space_title = chat.space.as_ref().and_then(|s| spaces.get(s).cloned().flatten());
            summaries.push(ChatSummary {
                chat,
                last,
                unread,
                space_title,
            });
        }
        summaries.sort_by_key(|s| std::cmp::Reverse(s.last.as_ref().map(|m| m.sent_at).unwrap_or(0)));
        Ok(summaries)
    }

    pub fn mark_read(&self, chat: &str) -> Result<()> {
        self.store
            .db
            .execute("UPDATE vchat_messages SET read = 1 WHERE group_id = ?1 AND read = 0", [unb64(chat)?])?;
        Ok(())
    }

    /// Store a message; false if it was already there (delivered twice).
    fn save_message(&self, group_id: &[u8], sender: &str, message: &AppMessage, outgoing: bool, state: &str) -> Result<bool> {
        let payload = (state == "pending")
            .then(|| serde_json::to_vec(message))
            .transpose()
            .map_err(|e| Error::Mls(e.to_string()))?;
        // A sender's photos, checked (at most MAX_PHOTOS, previews within
        // limits); the first is `photo` even if the sender left that out.
        let all = message.all_photos();
        let photo = all
            .first()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| Error::Mls(e.to_string()))?;
        // Whatever a sender put in a card, kept within the limits.
        let link = message
            .link
            .clone()
            .and_then(crate::link::LinkPreview::checked)
            // The card's link must be one the message shows: tapping it
            // opens that, not somewhere else.
            .filter(|l| message.body.contains(&l.url))
            .map(|l| serde_json::to_string(&l))
            .transpose()
            .map_err(|e| Error::Mls(e.to_string()))?;
        // The list whenever the sender sent one (one photo: `photo` alone).
        let photos = (!message.photos.is_empty() && !all.is_empty())
            .then(|| serde_json::to_string(&all))
            .transpose()
            .map_err(|e| Error::Mls(e.to_string()))?;
        let (reply_to, reply_preview) = match message.reply_to.as_deref().map(reply_id) {
            Some(id) if !id.is_empty() => {
                // This device's copy of the quoted message says what it was;
                // the sender's preview is only for one this device never had.
                let preview = match self.reply_preview(group_id, &id)? {
                    Some(here) => Some(here),
                    None => message.reply_preview.clone().and_then(ReplyPreview::checked),
                };
                let preview = preview
                    .map(|p| serde_json::to_string(&p))
                    .transpose()
                    .map_err(|e| Error::Mls(e.to_string()))?;
                (Some(id), preview)
            }
            _ => (None, None),
        };
        let inserted = self.store.db.execute(
            "INSERT OR IGNORE INTO vchat_messages
               (id, group_id, sender_handle, body, kind, sent_at, received_at, outgoing, state, read, payload, mentions, photo, link,
                photos, reply_to, reply_preview, delivered)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 0)",
            params![
                message.id,
                group_id,
                sender,
                message.body,
                message.kind,
                message.client_ts,
                now_ms(),
                outgoing as i64,
                state,
                outgoing as i64,
                payload,
                serde_json::to_string(&message.mentions).unwrap_or_else(|_| "[]".into()),
                photo,
                link,
                photos,
                reply_to,
                reply_preview,
            ],
        )?;
        Ok(inserted == 1)
    }

    /// A message in this chat, as a reply's quote. `None` if this device
    /// doesn't have it.
    fn reply_preview(&self, group_id: &[u8], id: &str) -> Result<Option<ReplyPreview>> {
        Ok(self
            .store
            .db
            .query_row(
                "SELECT sender_handle, body, photo IS NOT NULL OR photos IS NOT NULL FROM vchat_messages
                 WHERE id = ?1 AND group_id = ?2 AND kind != 'reaction'",
                params![id, group_id],
                |r| Ok(ReplyPreview::of(&r.get::<_, String>(0)?, &r.get::<_, String>(1)?, r.get(2)?)),
            )
            .optional()?)
    }

    /// The quote for a reply this device sends: from its copy of the
    /// message (a message it doesn't have, or in another chat, isn't quoted).
    fn quote(&self, message: &mut AppMessage, chat: &str, reply_to: Option<&str>) -> Result<()> {
        let Some(id) = reply_to.map(reply_id) else { return Ok(()) };
        if let Some(preview) = self.reply_preview(&unb64(chat)?, &id)? {
            message.reply_to = Some(id);
            message.reply_preview = Some(preview);
        }
        Ok(())
    }

    // --- sending --------------------------------------------------------------

    fn queue(&mut self, chat: &str, message: AppMessage) -> Result<Message> {
        let group_id = unb64(chat)?;
        self.load(&group_id)?; // a chat we're in
        self.save_message(&group_id, &self.handle.clone(), &message, true, "pending")?;
        self.message(&message.id)?.ok_or(Error::NoSuchChat)
    }

    /// Put a text message in the outbox; it's shown at once as "pending".
    /// [`Self::flush_outbox`] sends it.
    pub fn queue_text(&mut self, chat: &str, text: &str) -> Result<Message> {
        self.queue(chat, AppMessage::text(text))
    }

    /// A text with a link card the sender's app made (see [`crate::link`]),
    /// maybe quoting another message (`reply_to`). A card whose link isn't
    /// in the text is dropped.
    pub fn queue_text_with_link(
        &mut self,
        chat: &str,
        text: &str,
        link: Option<crate::link::LinkPreview>,
        reply_to: Option<&str>,
    ) -> Result<Message> {
        let mut message = AppMessage::text(text);
        message.link = link.and_then(crate::link::LinkPreview::checked).filter(|l| text.contains(&l.url));
        self.quote(&mut message, chat, reply_to)?;
        self.queue(chat, message)
    }

    /// Encrypt a photo (JPEG, already resized and without metadata), upload
    /// the ciphertext, and put the message in the outbox. Needs the network
    /// for the upload.
    pub fn queue_photo(
        &mut self,
        chat: &str,
        jpeg: &[u8],
        width: u32,
        height: u32,
        preview: &[u8],
        caption: &str,
    ) -> Result<Message> {
        let staged = self.photo_uploader().upload(jpeg, width, height, preview)?;
        self.queue_staged_photos(chat, &[staged], caption, None)
    }

    /// Encrypts and uploads photos for this device, without the client: a
    /// caller holding a lock around the client can let go while they upload.
    pub fn photo_uploader(&self) -> PhotoUploader {
        PhotoUploader {
            api: self.api.clone(),
            staged: self.photos.join(STAGED),
        }
    }

    /// One message with photos already uploaded ([`PhotoUploader::upload`]),
    /// maybe quoting another message. Their JPEGs become the message's
    /// cached copies.
    pub fn queue_staged_photos(
        &mut self,
        chat: &str,
        staged: &[StagedPhoto],
        caption: &str,
        reply_to: Option<&str>,
    ) -> Result<Message> {
        if staged.is_empty() || staged.len() > MAX_PHOTOS {
            return Err(Error::Mls(format!("send 1–{MAX_PHOTOS} photos at a time")));
        }
        let mut message = AppMessage::photos(caption, staged.iter().map(|s| s.reference.clone()).collect());
        self.quote(&mut message, chat, reply_to)?;
        let queued = self.queue(chat, message)?;
        for (index, photo) in staged.iter().enumerate() {
            // If the move fails, the photo is downloaded like anyone else's.
            if files::rename(&photo.path, &self.photo_path(&queued.id, index)).is_err() {
                files::remove(&photo.path);
            }
        }
        Ok(queued)
    }

    /// A photo message's (first) picture (JPEG); see [`Self::photo_at`].
    pub fn photo(&self, message_id: &str) -> Result<Vec<u8>> {
        self.photo_at(message_id, 0)
    }

    /// One of a message's pictures (JPEG): from this phone's cache, or
    /// downloaded, checked and decrypted, then cached.
    pub fn photo_at(&self, message_id: &str, index: usize) -> Result<Vec<u8>> {
        let path = self.photo_fetch(message_id, index)?.run()?;
        files::read(&path).map_err(|e| Error::Storage(e.to_string()))
    }

    /// Getting one of a message's photos: already on this phone, or a
    /// download that needs no client ([`PhotoFetch::run`]), so a caller can
    /// let go of it while the bytes travel.
    pub fn photo_fetch(&self, message_id: &str, index: usize) -> Result<PhotoFetch> {
        let path = self.photo_path(message_id, index);
        if files::exists(&path) {
            return Ok(PhotoFetch { path, download: None });
        }
        let message = self.message(message_id)?.ok_or(Error::NoSuchChat)?;
        let reference = message.photos.get(index).cloned().ok_or(Error::NoSuchChat)?;
        Ok(PhotoFetch {
            path,
            download: Some((self.api.clone(), reference)),
        })
    }

    /// The decrypted (first) photo as a file on this phone (for saving to the gallery).
    pub fn photo_file(&self, message_id: &str) -> Result<PathBuf> {
        self.photo_file_at(message_id, 0)
    }

    pub fn photo_file_at(&self, message_id: &str, index: usize) -> Result<PathBuf> {
        self.photo_fetch(message_id, index)?.run()
    }

    /// The first photo keeps the name it had before several photos.
    fn photo_path(&self, message_id: &str, index: usize) -> PathBuf {
        let safe: String = message_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
        match index {
            0 => self.photos.join(format!("{safe}.jpg")),
            n => self.photos.join(format!("{safe}-{n}.jpg")),
        }
    }

    /// Send everything in the outbox, oldest first. Stops at the first
    /// network error (the rest stay pending for next time); a message the
    /// server or MLS refuses is marked failed and the rest go on. Returns
    /// the messages whose state changed.
    pub fn flush_outbox(&mut self) -> Result<Vec<Message>> {
        let pending: Vec<(String, Vec<u8>, Vec<u8>, String)> = {
            let mut statement = self.store.db.prepare(
                "SELECT id, group_id, payload, kind FROM vchat_messages WHERE state = 'pending' ORDER BY received_at, rowid",
            )?;
            let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        let mut changed = Vec::new();
        for (id, group_id, payload, kind) in pending {
            // Messages get ✓✓; a reaction doesn't show one.
            let track = (kind != "reaction").then_some(id.as_str());
            let state = match self.send_payload(&group_id, &payload, track) {
                Ok(()) => "sent",
                Err(Error::Network(_)) | Err(Error::Unauthorized) => break,
                Err(_) => "failed",
            };
            self.store.db.execute(
                "UPDATE vchat_messages SET state = ?1, payload = CASE WHEN ?1 = 'sent' THEN NULL ELSE payload END WHERE id = ?2",
                params![state, id],
            )?;
            if let Some(message) = self.message(&id)? {
                changed.push(message);
            }
        }
        Ok(changed)
    }

    /// Try a failed message again.
    pub fn retry(&mut self, message_id: &str) -> Result<Vec<Message>> {
        self.store.db.execute(
            "UPDATE vchat_messages SET state = 'pending' WHERE id = ?1 AND state = 'failed' AND payload IS NOT NULL",
            [message_id],
        )?;
        self.flush_outbox()
    }

    pub fn message(&self, id: &str) -> Result<Option<Message>> {
        Ok(self
            .store
            .db
            .query_row(
                &format!("SELECT {MESSAGE_COLS}, group_id FROM vchat_messages WHERE id = ?1"),
                [id],
                |r| {
                    let chat = b64(&r.get::<_, Vec<u8>>(14)?);
                    row_message(r, &chat)
                },
            )
            .optional()?
            .map(|mut m| {
                m.reactions = self.reactions(&m.id).unwrap_or_default();
                if let (Some(id), Ok(group_id)) = (m.reply_to.clone(), unb64(&m.chat)) {
                    if let Ok(Some(preview)) = self.reply_preview(&group_id, &id) {
                        m.reply_preview = Some(preview);
                        m.reply_found = true;
                    }
                }
                m
            }))
    }

    /// Encrypt and send. `message_id`: track its delivery (✓✓).
    fn send_payload(&mut self, group_id: &[u8], plaintext: &[u8], message_id: Option<&str>) -> Result<()> {
        for attempt in 0..ATTEMPTS {
            let mut group = self.load(group_id)?;
            let out = group
                .create_message(&self.store.provider, &self.signer, plaintext)
                .map_err(mls)?;
            let data = out.tls_serialize_detached().map_err(mls)?;
            match self.api.send(group_id, group.epoch().as_u64(), &data, message_id) {
                Ok(()) => return Ok(()),
                Err(Error::Conflict) if attempt + 1 < ATTEMPTS => {
                    self.sync_inner()?;
                }
                Err(e) => return Err(e),
            }
        }
        Err(Error::Conflict)
    }

    /// Send a text message now (queue it and flush the outbox).
    pub fn send_text(&mut self, chat: &str, text: &str) -> Result<Message> {
        let queued = self.queue_text(chat, text)?;
        self.finish_send(&queued.id)
    }

    /// Send a photo now (see [`Self::queue_photo`]).
    pub fn send_photo(&mut self, chat: &str, jpeg: &[u8], width: u32, height: u32, caption: &str) -> Result<Message> {
        let queued = self.queue_photo(chat, jpeg, width, height, &[], caption)?;
        self.finish_send(&queued.id)
    }

    fn finish_send(&mut self, id: &str) -> Result<Message> {
        self.flush_outbox()?;
        let message = self.message(id)?.ok_or(Error::NoSuchChat)?;
        match message.state.as_str() {
            "sent" => Ok(message),
            "pending" => Err(Error::Network("queued; will send when back online".into())),
            _ => Err(Error::Mls("the message couldn't be sent".into())),
        }
    }

    /// A commit that only refreshes this device's keys (post-compromise
    /// security; also what the race tests use).
    pub fn update_keys(&mut self, chat: &str) -> Result<()> {
        let group_id = unb64(chat)?;
        for attempt in 0..ATTEMPTS {
            let mut group = self.load(&group_id)?;
            let bundle = group
                .self_update(&self.store.provider, &self.signer, LeafNodeParameters::default())
                .map_err(mls)?;
            let request = CommitRequest {
                group_id: b64(&group_id),
                epoch: group.epoch().as_u64(),
                commit: b64(&bundle.commit().tls_serialize_detached().map_err(mls)?),
                welcome: None,
                add_devices: &[],
                remove_devices: &[],
            };
            match self.api.commit(&request) {
                Ok(()) => {
                    group.merge_pending_commit(&self.store.provider).map_err(mls)?;
                    return Ok(());
                }
                Err(Error::Conflict) if attempt + 1 < ATTEMPTS => {
                    group.clear_pending_commit(self.store.provider.storage()).map_err(mls)?;
                    self.sync_inner()?;
                }
                Err(e) => {
                    let _ = group.clear_pending_commit(self.store.provider.storage());
                    return Err(e);
                }
            }
        }
        Err(Error::Conflict)
    }

    // --- delivered marks and typing -------------------------------------------

    /// Ask the server which of your sent messages have reached everyone since
    /// (what an open app hears live, caught up after it was closed). Only
    /// recent ones: the server forgets after 30 days.
    pub fn refresh_delivered(&mut self) -> Result<Vec<Event>> {
        const MONTH_MS: i64 = 30 * 24 * 60 * 60 * 1000;
        let waiting: Vec<String> = {
            let mut statement = self.store.db.prepare(
                "SELECT id FROM vchat_messages
                 WHERE outgoing = 1 AND state = 'sent' AND delivered = 0 AND kind != 'reaction' AND received_at > ?1
                 ORDER BY received_at DESC LIMIT 500",
            )?;
            let rows = statement.query_map([now_ms() - MONTH_MS], |r| r.get(0))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        if waiting.is_empty() {
            return Ok(Vec::new());
        }
        let delivered = self.api.delivered(&waiting)?;
        self.mark_delivered(None, &delivered)
    }

    /// These messages of yours reached everyone (the server said so, live or
    /// on asking). `chat`: only in that chat. Returns an event per message
    /// that changed.
    pub fn mark_delivered(&mut self, chat: Option<&str>, ids: &[String]) -> Result<Vec<Event>> {
        let group = chat.map(unb64).transpose()?;
        let mut events = Vec::new();
        for id in ids {
            let changed = self.store.db.execute(
                "UPDATE vchat_messages SET delivered = 1
                 WHERE id = ?1 AND outgoing = 1 AND delivered = 0 AND (?2 IS NULL OR group_id = ?2)",
                params![id, group],
            )?;
            if changed == 1 {
                if let Some(message) = self.message(id)? {
                    events.push(Event::Delivered {
                        chat: message.chat,
                        message: message.id,
                    });
                }
            }
        }
        Ok(events)
    }

    /// Tell the others in a chat whose apps are open that you're typing.
    /// Content-free and not an MLS message (that would cost a ratchet step).
    pub fn typing(&self, chat: &str) -> Result<()> {
        self.api.typing(&unb64(chat)?)
    }

    // --- receiving ------------------------------------------------------------

    /// Fetch and process everything waiting for this device, in order (and
    /// tell the server it can drop them), then send anything in the outbox.
    pub fn sync(&mut self) -> Result<Vec<Event>> {
        self.register()?;
        let mut events = self.sync_inner()?;
        for (group_id, handle) in std::mem::take(&mut self.departures) {
            if let Err(e) = self.remove_departed(&group_id, &handle) {
                log::warn!("couldn't take someone who left out of a chat: {e}");
            }
        }
        let _ = self.flush_outbox();
        match self.refresh_delivered() {
            Ok(delivered) => events.extend(delivered),
            Err(e) => log::warn!("couldn't check which messages were delivered: {e}"),
        }
        let _ = self.refresh_own_devices();
        if let Err(e) = self.add_waiting() {
            log::warn!("adding people who've installed vChat: {e}");
        }
        Ok(events)
    }

    fn sync_inner(&mut self) -> Result<Vec<Event>> {
        let mut events = Vec::new();
        let mut cursor: i64 = self
            .store
            .meta_string("cursor")?
            .and_then(|c| c.parse().ok())
            .unwrap_or(0);
        loop {
            let batch = self.api.sync(cursor)?;
            if batch.is_empty() {
                break;
            }
            for envelope in &batch {
                if let Some(event) = self.process(envelope) {
                    events.push(event);
                }
                cursor = envelope.id;
                self.store.set_meta("cursor", cursor.to_string().as_bytes())?;
            }
            self.api.ack(cursor)?;
        }
        let _ = self.top_up_key_packages();
        Ok(events)
    }

    fn process(&mut self, envelope: &Envelope) -> Option<Event> {
        let chat = envelope.group_id.clone();
        let result = match envelope.kind.as_str() {
            "welcome" => self.process_welcome(envelope),
            "commit" | "application" => self.process_group_message(envelope),
            other => Err(Error::Mls(format!("unknown envelope kind {other}"))),
        };
        match result {
            Ok(event) => event,
            Err(e) => Some(Event::Undecryptable {
                chat,
                reason: e.to_string(),
            }),
        }
    }

    fn process_welcome(&mut self, envelope: &Envelope) -> Result<Option<Event>> {
        let bytes = unb64(&envelope.data)?;
        let MlsMessageBodyIn::Welcome(welcome) = MlsMessageIn::tls_deserialize_exact(&bytes).map_err(mls)?.extract()
        else {
            return Err(Error::Mls("not a welcome".into()));
        };
        let group = StagedWelcome::new_from_welcome(&self.store.provider, &Self::join_config(), welcome, None)
            .map_err(mls)?
            .into_group(&self.store.provider)
            .map_err(mls)?;
        // The server says who added us; the group's own credentials must agree.
        let prefix = format!("{}/", envelope.sender_handle);
        let sender_is_member = group
            .members()
            .any(|m| identity_of(&m.credential).is_some_and(|id| id.starts_with(&prefix)));
        if !sender_is_member {
            return Err(Error::BadKey("the welcome's sender isn't in the group".into()));
        }
        let group_id = group.group_id().as_slice().to_vec();
        // Until the group's chat.info arrives (next), it looks like a DM with
        // whoever added us; if that was another device of ours (approving
        // this one), with the other person in it.
        let mut peer = envelope.sender_handle.clone();
        if peer == self.handle {
            if let Some(other) = group
                .members()
                .filter_map(|m| identity_of(&m.credential))
                .filter_map(|id| id.split('/').next().map(str::to_string))
                .find(|h| h != &self.handle)
            {
                peer = other;
            }
        }
        let title = self.api.user(&peer).ok().map(|u| u.display_name);
        let info = ChatInfo {
            kind: "dm".into(),
            title,
            space: None,
        };
        let chat = self.save_chat(&group_id, &info, Some(&peer))?;
        Ok(Some(Event::ChatStarted { chat }))
    }

    /// What a group is, from one of its members.
    fn apply_info(&self, group_id: &[u8], info: &ChatInfo) -> Result<()> {
        match info.kind.as_str() {
            // A DM keeps its peer and their display name.
            "dm" => self
                .store
                .db
                .execute("UPDATE vchat_chats SET kind = 'dm' WHERE group_id = ?1", [group_id])?,
            "space" | "channel" => {
                let space = match (&info.kind[..], &info.space) {
                    ("channel", Some(space)) => Some(unb64(space)?),
                    _ => None,
                };
                self.store.db.execute(
                    "UPDATE vchat_chats SET kind = ?1, title = ?2, space = ?3, peer_handle = NULL WHERE group_id = ?4",
                    params![info.kind, info.title, space, group_id],
                )?
            }
            _ => 0,
        };
        Ok(())
    }

    fn process_group_message(&mut self, envelope: &Envelope) -> Result<Option<Event>> {
        let group_id = unb64(&envelope.group_id)?;
        let mut group = match self.load(&group_id) {
            Ok(group) => group,
            // A chat this device left (late traffic, e.g. its removal): nothing to show.
            Err(Error::NoSuchChat) if self.chat(&group_id)?.is_none() => return Ok(None),
            Err(e) => return Err(e),
        };
        let bytes = unb64(&envelope.data)?;
        let message = MlsMessageIn::tls_deserialize_exact(&bytes)
            .map_err(mls)?
            .try_into_protocol_message()
            .map_err(mls)?;
        let processed = group.process_message(&self.store.provider, message).map_err(mls)?;
        // Who sent it, from the MLS credential, not the server's word.
        let sender = identity_of(processed.credential())
            .and_then(|id| id.split('/').next().map(str::to_string))
            .unwrap_or_else(|| envelope.sender_handle.clone());
        match processed.into_content() {
            ProcessedMessageContent::ApplicationMessage(app) => {
                let message: AppMessage =
                    serde_json::from_slice(&app.into_bytes()).map_err(|e| Error::Mls(e.to_string()))?;
                if message.kind == "reaction" {
                    // Reactions are stored as their own rows, never shown as messages.
                    return Ok(self.apply_reaction(&sender, &message)?.map(|target| Event::Reaction {
                        chat: envelope.group_id.clone(),
                        message: target,
                    }));
                }
                if message.kind == "chat.info" {
                    if let Some(info) = &message.info {
                        self.apply_info(&group_id, info)?;
                    }
                    return Ok(None);
                }
                if message.kind == "chat.leave" {
                    if sender.eq_ignore_ascii_case(&self.handle) {
                        // You left on another device: this one goes too.
                        drop(group);
                        let _ = self.api.leave_group(&group_id);
                        self.forget(&group_id)?;
                        return Ok(Some(Event::ChatLeft {
                            chat: envelope.group_id.clone(),
                        }));
                    }
                    self.departures.push((group_id, sender));
                    return Ok(None);
                }
                // Sent from another of my devices: it's mine (right side, no notification).
                let mine = sender.eq_ignore_ascii_case(&self.handle);
                if self.save_message(&group_id, &sender, &message, mine, "sent")? {
                    if let Some(saved) = self.message(&message.id)? {
                        return Ok(Some(Event::Message { message: saved }));
                    }
                }
                Ok(None)
            }
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                group.merge_staged_commit(&self.store.provider, *staged).map_err(mls)?;
                Ok(None)
            }
            _ => Ok(None),
        }
    }

    /// The device's MLS epoch for a chat (tests and debugging).
    pub fn epoch(&self, chat: &str) -> Result<u64> {
        Ok(self.load(&unb64(chat)?)?.epoch().as_u64())
    }

    /// Whether this device holds the chat's MLS group.
    pub fn has_group(&self, chat: &str) -> Result<bool> {
        Ok(self.chat(&unb64(chat)?)?.is_some())
    }
}

/// Where photos uploaded but not yet sent wait, under the photo cache.
const STAGED: &str = "staged";

fn photos_dir(db: &Path) -> PathBuf {
    db.parent().unwrap_or(Path::new(".")).join("photos")
}

/// Delete photos uploaded but never sent, from before this run (call it at
/// startup, before anything stages new ones). `db` as for [`Client::open`].
pub fn clear_staged_photos(db: &Path) {
    files::remove_dir(&photos_dir(db).join(STAGED));
}

/// A photo encrypted and uploaded but not yet in a message: its reference
/// (key included, so it stays in Rust), and its JPEG waiting on disk to
/// become the message's cached copy.
#[derive(Clone, Debug)]
pub struct StagedPhoto {
    pub id: String,
    reference: PhotoRef,
    path: PathBuf,
}

impl StagedPhoto {
    /// Never sent after all: delete its JPEG. (Its ciphertext stays in the
    /// bucket, unreadable without the key that's now gone.)
    pub fn discard(self) {
        files::remove(&self.path);
    }
}

/// A photo encrypted for upload ([`PhotoUploader::seal_as`]).
pub struct SealedPhoto {
    pub ciphertext: Vec<u8>,
    pub put_url: String,
    reference: PhotoRef,
}

/// Encrypts and uploads photos with its own handle to the server.
#[derive(Clone)]
pub struct PhotoUploader {
    api: Api,
    staged: PathBuf,
}

impl PhotoUploader {
    /// For the device with this database and token, without its client (a
    /// sync may be holding that). Keep it: its connections are reused.
    pub fn new(db: &Path, server: &str, token: &str) -> Result<Self> {
        Ok(Self {
            api: Api::new(server, token)?,
            staged: photos_dir(db).join(STAGED),
        })
    }

    /// Encrypt a photo (JPEG, already resized and without metadata), upload
    /// the ciphertext, and keep the JPEG until it's sent or discarded.
    pub fn upload(&self, jpeg: &[u8], width: u32, height: u32, preview: &[u8]) -> Result<StagedPhoto> {
        self.upload_as(jpeg, None, width, height, preview)
    }

    /// [`Self::upload`] for a picture sent as itself rather than as a JPEG:
    /// `mime` "image/gif" (an animated GIF, or WebP) is checked against the
    /// bytes and goes in the message, so it shows (and plays) as what it is.
    pub fn upload_as(
        &self,
        bytes: &[u8],
        mime: Option<&str>,
        width: u32,
        height: u32,
        preview: &[u8],
    ) -> Result<StagedPhoto> {
        let sealed = self.seal_as(bytes, mime, width, height, preview)?;
        self.api.put_bytes(&sealed.put_url, sealed.ciphertext.clone())?;
        self.uploaded(sealed, bytes)
    }

    /// The first half of [`Self::upload_as`], for a caller that does the
    /// upload itself: PUT `ciphertext` to `put_url` (Content-Type
    /// application/octet-stream), then [`Self::uploaded`].
    pub fn seal_as(
        &self,
        bytes: &[u8],
        mime: Option<&str>,
        width: u32,
        height: u32,
        preview: &[u8],
    ) -> Result<SealedPhoto> {
        let mime = match mime {
            None | Some("image/jpeg") => None,
            Some(m) if photo::sniff(bytes) == Some(m) => Some(m.to_string()),
            Some(_) => return Err(Error::Mls("that picture isn't what it says it is".into())),
        };
        let sealed = photo::seal(bytes)?;
        let (blob, put_url) = self.api.create_blob(sealed.ciphertext.len() as u64)?;
        let mut reference = photo::reference(&sealed, blob, width, height, preview);
        reference.mime = mime;
        Ok(SealedPhoto {
            ciphertext: sealed.ciphertext,
            put_url,
            reference,
        })
    }

    /// The ciphertext is in the bucket: keep the picture until it's sent.
    pub fn uploaded(&self, sealed: SealedPhoto, bytes: &[u8]) -> Result<StagedPhoto> {
        let id = uuid::Uuid::new_v4().to_string();
        let path = self.staged.join(format!("{id}.jpg"));
        files::write(&path, bytes).map_err(|e| Error::Storage(e.to_string()))?;
        Ok(StagedPhoto {
            id,
            reference: sealed.reference,
            path,
        })
    }
}

/// One of a message's photos: on this phone already, or to be downloaded.
pub struct PhotoFetch {
    path: PathBuf,
    download: Option<(Api, PhotoRef)>,
}

impl PhotoFetch {
    /// The decrypted JPEG's file on this phone: downloaded, checked against
    /// its hash, decrypted and cached first if need be.
    pub fn run(self) -> Result<PathBuf> {
        let Some(url) = self.url()? else { return Ok(self.path) };
        let ciphertext = match &self.download {
            Some((api, _)) => api.get_bytes(&url, photo::MAX_BYTES)?,
            None => return Ok(self.path),
        };
        self.downloaded(&ciphertext)
    }

    /// Where to download the ciphertext, for a caller that does it itself
    /// (then [`Self::downloaded`]). `None`: it's here already.
    pub fn url(&self) -> Result<Option<String>> {
        match &self.download {
            Some((api, reference)) if !files::exists(&self.path) => api.blob_url(&reference.blob).map(Some),
            _ => Ok(None),
        }
    }

    /// Check, decrypt and cache what was downloaded.
    pub fn downloaded(self, ciphertext: &[u8]) -> Result<PathBuf> {
        let Some((_, reference)) = &self.download else { return Ok(self.path) };
        let jpeg = photo::open(ciphertext, reference)?;
        files::write(&self.path, &jpeg).map_err(|e| Error::Storage(e.to_string()))?;
        Ok(self.path)
    }
}

fn chat_info(chat: &Chat) -> ChatInfo {
    ChatInfo {
        kind: chat.kind.clone(),
        title: chat.title.clone(),
        space: chat.space.clone(),
    }
}

fn row_chat(r: &rusqlite::Row) -> rusqlite::Result<Chat> {
    Ok(Chat {
        id: b64(&r.get::<_, Vec<u8>>(0)?),
        kind: r.get(1)?,
        peer_handle: r.get(2)?,
        title: r.get(3)?,
        space: r.get::<_, Option<Vec<u8>>>(4)?.map(|s| b64(&s)),
        notify: r.get(5)?,
        save_photos: r.get::<_, i64>(6)? != 0,
    })
}

fn row_message(r: &rusqlite::Row, chat: &str) -> rusqlite::Result<Message> {
    let mentions: String = r.get(7)?;
    let photo: Option<String> = r.get(8)?;
    let link: Option<String> = r.get(9)?;
    let photo: Option<PhotoRef> = photo.and_then(|p| serde_json::from_str(&p).ok());
    let photos: Vec<PhotoRef> = r
        .get::<_, Option<String>>(10)?
        .and_then(|p| serde_json::from_str(&p).ok())
        .unwrap_or_else(|| photo.iter().cloned().collect());
    let reply_preview: Option<String> = r.get(12)?;
    Ok(Message {
        id: r.get(0)?,
        chat: chat.to_string(),
        sender_handle: r.get(1)?,
        body: r.get(2)?,
        kind: r.get(3)?,
        sent_at: r.get(4)?,
        outgoing: r.get::<_, i64>(5)? != 0,
        state: r.get(6)?,
        mentions: serde_json::from_str(&mentions).unwrap_or_default(),
        photo,
        photos,
        reply_to: r.get(11)?,
        reply_preview: reply_preview.and_then(|p| serde_json::from_str(&p).ok()),
        reply_found: false,
        link: link.and_then(|l| serde_json::from_str(&l).ok()),
        // NULL: sent before delivered marks existed; shown as one check.
        delivered: r.get::<_, Option<i64>>(13)? == Some(1),
        reactions: Vec::new(),
    })
}

fn identity_of(credential: &Credential) -> Option<String> {
    let basic = BasicCredential::try_from(credential.clone()).ok()?;
    String::from_utf8(basic.identity().to_vec()).ok()
}
