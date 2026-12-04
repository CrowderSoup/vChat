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
//!     update <chat>              commit fresh keys for this device
//!     epoch <chat>               this device's MLS epoch for the chat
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
            ("update", [chat]) => {
                let chat = chat_id(&mut client, chat)?;
                client.update_keys(&chat)?;
                print(serde_json::json!({ "epoch": client.epoch(&chat)? }))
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
