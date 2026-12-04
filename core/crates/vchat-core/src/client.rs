//! A signed-in device: its MLS groups, its chats, and the server.
//!
//! One MLS group per chat; a DM is a two-member group (one member per
//! device). The server orders commits per group: a commit or message is sent
//! for the group's current epoch, and if someone else got there first the
//! server answers 409, this device syncs (processing their commit) and tries
//! again. A device never applies its own commit until the server accepted it.

use crate::api::{b64, unb64, Api, CommitRequest, Envelope};
use crate::envelope::{now_ms, AppMessage};
use crate::error::{mls, Error, Result};
use crate::signer::DeviceSigner;
use crate::store::Store;
use crate::CIPHERSUITE;
use openmls::prelude::tls_codec::{Deserialize as _, Serialize as _};
use openmls::prelude::*;
use openmls_traits::OpenMlsProvider;
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use std::path::Path;

/// How many past epochs' keys to keep, so a message sent just before a
/// commit still decrypts after it.
const MAX_PAST_EPOCHS: usize = 16;
/// Keep at least this many one-time key packages on the server.
const KEY_PACKAGE_LOW: u32 = 5;
const KEY_PACKAGE_BATCH: usize = 20;
/// Tries for a send or commit that keeps losing the race.
const ATTEMPTS: usize = 4;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Chat {
    /// Base64 of the MLS group id.
    pub id: String,
    pub kind: String,
    pub peer_handle: Option<String>,
    pub title: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Message {
    pub id: String,
    pub chat: String,
    pub sender_handle: String,
    pub body: String,
    pub kind: String,
    pub sent_at: i64,
    pub outgoing: bool,
    /// Outgoing: "pending" (in the outbox), "sent", or "failed". Incoming: "sent".
    pub state: String,
}

/// A chat for the chat list: its newest message and how many are unread.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ChatSummary {
    pub chat: Chat,
    pub last: Option<Message>,
    pub unread: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Event {
    /// Someone added this device to a chat.
    ChatStarted { chat: Chat },
    Message { message: Message },
    /// A message or commit that couldn't be processed (M5: "Repair chat").
    Undecryptable { chat: String, reason: String },
}

pub struct Client<S: DeviceSigner> {
    store: Store,
    api: Api,
    signer: S,
    handle: String,
    device_id: String,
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
        let mut client = Self {
            store,
            api,
            signer,
            handle,
            device_id,
        };
        match client.register() {
            Ok(()) | Err(Error::Network(_)) => Ok(client),
            Err(e) => Err(e),
        }
    }

    pub fn handle(&self) -> &str {
        &self.handle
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

    // --- chats --------------------------------------------------------------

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
        let user = self.api.user(handle)?;
        let claimed = self.api.claim_key_packages(&user.handle)?;
        if claimed.is_empty() {
            return Err(Error::NoSuchUser(handle.into()));
        }
        let mut key_packages = Vec::new();
        let mut devices = Vec::new();
        for item in &claimed {
            let device = user
                .devices
                .iter()
                .find(|d| d.id == item.device_id)
                .ok_or_else(|| Error::BadKey(format!("unknown device {}", item.device_id)))?;
            key_packages.push(self.verify_key_package(&user.handle, device, &item.key_package)?);
            devices.push(item.device_id.clone());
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
        self.save_chat(&group_id, "dm", Some(&user.handle), Some(&user.display_name))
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

    fn save_chat(&self, group_id: &[u8], kind: &str, peer: Option<&str>, title: Option<&str>) -> Result<Chat> {
        self.store.db.execute(
            "INSERT OR IGNORE INTO vchat_chats (group_id, kind, peer_handle, title, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![group_id, kind, peer, title, now_ms()],
        )?;
        Ok(Chat {
            id: b64(group_id),
            kind: kind.into(),
            peer_handle: peer.map(Into::into),
            title: title.map(Into::into),
        })
    }

    pub fn chats(&self) -> Result<Vec<Chat>> {
        let mut statement = self
            .store
            .db
            .prepare("SELECT group_id, kind, peer_handle, title FROM vchat_chats ORDER BY created_at")?;
        let rows = statement.query_map([], |r| {
            Ok(Chat {
                id: b64(&r.get::<_, Vec<u8>>(0)?),
                kind: r.get(1)?,
                peer_handle: r.get(2)?,
                title: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn messages(&self, chat: &str) -> Result<Vec<Message>> {
        let group_id = unb64(chat)?;
        let mut statement = self.store.db.prepare(
            "SELECT id, sender_handle, body, kind, sent_at, outgoing, state FROM vchat_messages
             WHERE group_id = ?1 ORDER BY received_at, rowid",
        )?;
        let rows = statement.query_map([&group_id], |r| row_message(r, chat))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// The chat list: newest activity first.
    pub fn chat_summaries(&self) -> Result<Vec<ChatSummary>> {
        let mut summaries = Vec::new();
        for chat in self.chats()? {
            let group_id = unb64(&chat.id)?;
            let last = self
                .store
                .db
                .query_row(
                    "SELECT id, sender_handle, body, kind, sent_at, outgoing, state FROM vchat_messages
                     WHERE group_id = ?1 ORDER BY received_at DESC, rowid DESC LIMIT 1",
                    [&group_id],
                    |r| row_message(r, &chat.id),
                )
                .optional()?;
            let unread: u32 = self.store.db.query_row(
                "SELECT count(*) FROM vchat_messages WHERE group_id = ?1 AND read = 0",
                [&group_id],
                |r| r.get(0),
            )?;
            summaries.push(ChatSummary { chat, last, unread });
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
    fn save_message(&self, group_id: &[u8], sender: &str, message: &AppMessage, outgoing: bool) -> Result<bool> {
        let inserted = self.store.db.execute(
            "INSERT OR IGNORE INTO vchat_messages (id, group_id, sender_handle, body, kind, sent_at, received_at, outgoing, state, read)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'sent', ?9)",
            params![message.id, group_id, sender, message.body, message.kind, message.client_ts, now_ms(), outgoing as i64, outgoing as i64],
        )?;
        Ok(inserted == 1)
    }

    // --- sending --------------------------------------------------------------

    /// Put a text message in the outbox; it's shown at once as "pending".
    /// [`Self::flush_outbox`] sends it.
    pub fn queue_text(&mut self, chat: &str, text: &str) -> Result<Message> {
        let group_id = unb64(chat)?;
        self.load(&group_id)?; // a chat we're in
        let message = AppMessage::text(text);
        let payload = serde_json::to_vec(&message).map_err(|e| Error::Mls(e.to_string()))?;
        self.store.db.execute(
            "INSERT INTO vchat_messages (id, group_id, sender_handle, body, kind, sent_at, received_at, outgoing, state, read, payload)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, 'pending', 1, ?8)",
            params![message.id, group_id, self.handle, message.body, message.kind, message.client_ts, now_ms(), payload],
        )?;
        let mut queued = self.message_from(chat, &self.handle.clone(), &message, true);
        queued.state = "pending".into();
        Ok(queued)
    }

    /// Send everything in the outbox, oldest first. Stops at the first
    /// network error (the rest stay pending for next time); a message the
    /// server or MLS refuses is marked failed and the rest go on. Returns
    /// the messages whose state changed.
    pub fn flush_outbox(&mut self) -> Result<Vec<Message>> {
        let pending: Vec<(String, Vec<u8>, Vec<u8>)> = {
            let mut statement = self.store.db.prepare(
                "SELECT id, group_id, payload FROM vchat_messages WHERE state = 'pending' ORDER BY received_at, rowid",
            )?;
            let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        let mut changed = Vec::new();
        for (id, group_id, payload) in pending {
            let state = match self.send_payload(&group_id, &payload) {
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

    fn message(&self, id: &str) -> Result<Option<Message>> {
        Ok(self
            .store
            .db
            .query_row(
                "SELECT id, sender_handle, body, kind, sent_at, outgoing, state, group_id FROM vchat_messages WHERE id = ?1",
                [id],
                |r| {
                    let chat = b64(&r.get::<_, Vec<u8>>(7)?);
                    row_message(r, &chat)
                },
            )
            .optional()?)
    }

    fn send_payload(&mut self, group_id: &[u8], plaintext: &[u8]) -> Result<()> {
        for attempt in 0..ATTEMPTS {
            let mut group = self.load(group_id)?;
            let out = group
                .create_message(&self.store.provider, &self.signer, plaintext)
                .map_err(mls)?;
            let data = out.tls_serialize_detached().map_err(mls)?;
            match self.api.send(group_id, group.epoch().as_u64(), &data) {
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
        self.flush_outbox()?;
        let message = self.message(&queued.id)?.ok_or(Error::NoSuchChat)?;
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

    fn message_from(&self, chat: &str, sender: &str, message: &AppMessage, outgoing: bool) -> Message {
        Message {
            id: message.id.clone(),
            chat: chat.to_string(),
            sender_handle: sender.to_string(),
            body: message.body.clone(),
            kind: message.kind.clone(),
            sent_at: message.client_ts,
            outgoing,
            state: "sent".into(),
        }
    }

    // --- receiving ------------------------------------------------------------

    /// Fetch and process everything waiting for this device, in order (and
    /// tell the server it can drop them), then send anything in the outbox.
    pub fn sync(&mut self) -> Result<Vec<Event>> {
        self.register()?;
        let events = self.sync_inner()?;
        let _ = self.flush_outbox();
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
        // Their display name, for the chat list (best effort).
        let title = self.api.user(&envelope.sender_handle).ok().map(|u| u.display_name);
        let chat = self.save_chat(&group_id, "dm", Some(&envelope.sender_handle), title.as_deref())?;
        Ok(Some(Event::ChatStarted { chat }))
    }

    fn process_group_message(&mut self, envelope: &Envelope) -> Result<Option<Event>> {
        let group_id = unb64(&envelope.group_id)?;
        let mut group = self.load(&group_id)?;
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
                if self.save_message(&group_id, &sender, &message, false)? {
                    return Ok(Some(Event::Message {
                        message: self.message_from(&envelope.group_id, &sender, &message, false),
                    }));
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
        let group_id = unb64(chat)?;
        Ok(self
            .store
            .db
            .query_row("SELECT 1 FROM vchat_chats WHERE group_id = ?1", [&group_id], |_| Ok(()))
            .optional()?
            .is_some())
    }
}

fn row_message(r: &rusqlite::Row, chat: &str) -> rusqlite::Result<Message> {
    Ok(Message {
        id: r.get(0)?,
        chat: chat.to_string(),
        sender_handle: r.get(1)?,
        body: r.get(2)?,
        kind: r.get(3)?,
        sent_at: r.get(4)?,
        outgoing: r.get::<_, i64>(5)? != 0,
        state: r.get(6)?,
    })
}

fn identity_of(credential: &Credential) -> Option<String> {
    let basic = BasicCredential::try_from(credential.clone()).ok()?;
    String::from_utf8(basic.identity().to_vec()).ok()
}
