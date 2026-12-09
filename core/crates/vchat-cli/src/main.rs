//! `vchat`: a vChat device on the command line.
//!
//!     VCHAT_SERVER=http://127.0.0.1:8000 VCHAT_TOKEN=vct_… vchat --state ./aaron <command>
//!
//! Commands (output is JSON, one value per line):
//!     whoami                     this device's handle and id
//!     dm <handle>                start (or find) a DM; prints the chat
//!     send <chat> <text>         send a text message
//!     sync                       fetch and process what's waiting; prints events
//!     chats                      list chats
//!     messages <chat>            a chat's messages
//!     queue <chat> <text>        put a message in the outbox (works offline)
//!     flush                      send the outbox; prints messages whose state changed
//!     summaries                  the chat list: newest message and unread count
//!     read <chat>                mark a chat read
//!     space <name>               make a space (with #general); prints it
//!     spaces                     list spaces
//!     channels <space>           a space's channels
//!     channel <space> <name>     add a channel to a space
//!     invite <space> <handle>    add someone to a space (and all its channels)
//!     members <space>            the people in a space
//!     rename <chat> <title>      rename a channel or space
//!     notify <chat> <all|mentions|none>
//!     photo <chat> <file.jpg> [caption]   send a photo (any bytes; the phone sends JPEG)
//!     photos <chat> <file>… [-- caption]  several photos in one message
//!     getphoto <message> <out> [index]  download and decrypt a photo
//!     reply <chat> <message> <text>  a text quoting another message
//!     react <message> <emoji>    react to a message (again: take it back)
//!     preview <url>              a link's card (no account needed)
//!     send-card <chat> <text> <json>  a text with a link card
//!     code                       this device's link code
//!     devices                    your other devices waiting for approval
//!     approve <device>           add a new device of yours to all your chats
//!     reject <device>            sign it out
//!     update <chat>              commit fresh keys for this device
//!     epoch <chat>               this device's MLS epoch for the chat
//!     delivered                  ask which sent messages arrived; prints events
//!     typing <chat>              tell the others' open apps you're typing
//!
//! `<chat>` is a chat id, or `@handle` for the DM with that person.
//! A token comes from the server: `manage.py create_device <handle>`.
//! The state directory holds the device's SQLite database and its software
//! signing key (`signing.key`, 0600). Never point two devices at one.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use vchat_core::{Client, Error, SoftwareP256};

fn usage() -> ExitCode {
    eprintln!("usage: vchat --state DIR [--server URL] [--token TOKEN] <whoami|dm|send|sync|chats|messages|update|epoch> …");
    ExitCode::from(2)
}

fn load_signer(dir: &Path) -> std::io::Result<SoftwareP256> {
    let path = dir.join("signing.key");
    if let Ok(bytes) = std::fs::read(&path) {
        if let Some(signer) = SoftwareP256::from_bytes(&bytes) {
            return Ok(signer);
        }
    }
    std::fs::create_dir_all(dir)?;
    let signer = SoftwareP256::generate();
    write_private(&path, &signer.to_bytes())?;
    Ok(signer)
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
    file.write_all(bytes)
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::write(path, bytes)
}

fn chat_id(client: &mut Client<SoftwareP256>, arg: &str) -> Result<String, Error> {
    match arg.strip_prefix('@') {
        Some(handle) => Ok(client.start_dm(handle)?.id),
        None => Ok(arg.to_string()),
    }
}

fn print(value: impl serde::Serialize) {
    println!("{}", serde_json::to_string(&value).unwrap());
}

fn main() -> ExitCode {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut take = |flag: &str| -> Option<String> {
        let i = args.iter().position(|a| a == flag)?;
        args.remove(i);
        (i < args.len()).then(|| args.remove(i))
    };
    let state = take("--state").map(PathBuf::from);
    let server = take("--server").or_else(|| std::env::var("VCHAT_SERVER").ok());
    let token = take("--token").or_else(|| std::env::var("VCHAT_TOKEN").ok());
    let (Some(state), Some(server), Some(token)) = (state, server, token) else {
        return usage();
    };
    if args.is_empty() {
        return usage();
    }

    // No account needed: what a link's card would be.
    if let [command, url] = &args[..] {
        if command == "preview" {
            return match vchat_core::link::fetch(url) {
                Ok(mut page) => {
                    page.image = page.image.map(|i| format!("{} base64 chars", i.len()));
                    println!("{}", serde_json::to_string(&page).unwrap_or_default());
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("vchat: {e}");
                    ExitCode::FAILURE
                }
            };
        }
    }

    let signer = match load_signer(&state) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("vchat: can't read the signing key: {e}");
            return ExitCode::FAILURE;
        }
    };
    let result = (|| -> Result<(), Error> {
        let mut client = Client::open(&state.join("vchat.db"), &server, &token, signer)?;
        match (args[0].as_str(), &args[1..]) {
            ("send-card", [chat, text, card]) => {
                let card = serde_json::from_str(card).map_err(|e| Error::Mls(e.to_string()))?;
                let queued = client.queue_text_with_link(chat, text, Some(card), None)?;
                client.flush_outbox()?;
                print(client.message(&queued.id)?)
            }
            ("whoami", []) => print(serde_json::json!({ "handle": client.handle(), "device": client.device_id() })),
            ("dm", [handle]) => print(client.start_dm(handle.trim_start_matches('@'))?),
            ("send", [chat, text]) => {
                let chat = chat_id(&mut client, chat)?;
                print(client.send_text(&chat, text)?)
            }
            ("sync", []) => {
                for event in client.sync()? {
                    print(event);
                }
            }
            ("chats", []) => print(client.chats()?),
            ("queue", [chat, text]) => {
                let chat = chat_id(&mut client, chat)?;
                print(client.queue_text(&chat, text)?)
            }
            ("flush", []) => {
                for message in client.flush_outbox()? {
                    print(message);
                }
            }
            ("summaries", []) => print(client.chat_summaries()?),
            ("read", [chat]) => client.mark_read(chat)?,
            ("messages", [chat]) => {
                let chat = chat_id(&mut client, chat)?;
                print(client.messages(&chat)?)
            }
            ("space", [name]) => print(client.create_space(name)?),
            ("spaces", []) => print(client.spaces()?),
            ("channels", [space]) => print(client.channels(space)?),
            ("channel", [space, name]) => print(client.create_channel(space, name)?),
            ("invite", [space, handle]) => {
                let added = client.add_to_space(space, handle.trim_start_matches('@'))?;
                print(serde_json::json!({ "added": added }))
            }
            ("waiting", [chat]) => print(client.waiting_for(chat)?),
            ("leave", [chat]) => client.leave_chat(chat)?,
            ("members", [space]) => print(client.space_members(space)?),
            ("rename", [chat, title]) => print(client.rename(chat, title)?),
            ("notify", [chat, mode]) => client.set_notify(chat, mode)?,
            ("photo", [chat, file, rest @ ..]) => {
                let chat = chat_id(&mut client, chat)?;
                let bytes = std::fs::read(file).map_err(|e| Error::Storage(e.to_string()))?;
                let caption = rest.first().map(String::as_str).unwrap_or("");
                print(client.send_photo(&chat, &bytes, 1, 1, caption)?)
            }
            ("photos", [chat, rest @ ..]) => {
                let chat = chat_id(&mut client, chat)?;
                let (files, caption) = match rest.iter().position(|a| a == "--") {
                    Some(at) => (&rest[..at], rest[at + 1..].join(" ")),
                    None => (rest, String::new()),
                };
                let uploader = client.photo_uploader();
                let mut staged = Vec::new();
                for file in files {
                    let bytes = std::fs::read(file).map_err(|e| Error::Storage(e.to_string()))?;
                    staged.push(uploader.upload(&bytes, 1, 1, &[])?);
                }
                let queued = client.queue_staged_photos(&chat, &staged, &caption, None)?;
                client.flush_outbox()?;
                print(client.message(&queued.id)?)
            }
            ("reply", [chat, message, text]) => {
                let chat = chat_id(&mut client, chat)?;
                let queued = client.queue_text_with_link(&chat, text, None, Some(message))?;
                client.flush_outbox()?;
                print(client.message(&queued.id)?)
            }
            ("getphoto", [message, out, rest @ ..]) => {
                let index = rest.first().and_then(|i| i.parse().ok()).unwrap_or(0);
                let bytes = client.photo_at(message, index)?;
                std::fs::write(out, &bytes).map_err(|e| Error::Storage(e.to_string()))?;
                print(serde_json::json!({ "bytes": bytes.len() }))
            }
            ("react", [message, emoji]) => {
                let reacted = client.react(message, emoji)?;
                client.flush_outbox()?;
                print(reacted)
            }
            ("code", []) => {
                client.refresh_own_devices()?;
                print(serde_json::json!({ "code": client.own_link_code(), "awaiting": client.awaiting_approval()? }))
            }
            ("devices", []) => print(client.refresh_own_devices()?),
            ("approve", [device]) => client.approve_device(device)?,
            ("reject", [device]) => client.reject_device(device)?,
            ("update", [chat]) => {
                let chat = chat_id(&mut client, chat)?;
                client.update_keys(&chat)?;
                print(serde_json::json!({ "epoch": client.epoch(&chat)? }))
            }
            ("delivered", []) => {
                for event in client.refresh_delivered()? {
                    print(event);
                }
            }
            ("typing", [chat]) => {
                let chat = chat_id(&mut client, chat)?;
                client.typing(&chat)?
            }
            ("epoch", [chat]) => {
                let chat = chat_id(&mut client, chat)?;
                print(serde_json::json!({ "epoch": client.epoch(&chat)? }))
            }
            _ => return Err(Error::Server { status: 2, body: "unknown command".into() }),
        }
        Ok(())
    })();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(Error::Server { status: 2, .. }) => usage(),
        Err(e) => {
            eprintln!("vchat: {e}");
            ExitCode::FAILURE
        }
    }
}
