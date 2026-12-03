# vChat

Read README.md first. The plan is the vJournal note "vChat First Pass Plan";
its Decisions section is binding (P-256 MLS, no history on a new phone, FCM
wake-only push with no content, lock-screen previews off by default, per-chat
photo saving off by default).

- Server: `cd server && uv run pytest -q && uv run python manage.py makemigrations --check --dry-run`.
- App: `cd app/ui && npm run check && npm test`; `cd app/src-tauri && cargo test`.
- The server must never see message content, channel names or photos in the
  clear. Anything it stores about a message is ciphertext or routing metadata.
- The webview never holds the device token or talks to the network; Rust does,
  behind Tauri commands (`app/src-tauri/src/lib.rs`).
- Device tokens are stored hashed (`apps/devices`). Never log one.
- Colours and fonts come from the vSuite tokens (copied from vJournal's
  `packages/theme`); don't edit the copies.
- Merges to main deploy the server and publish an Android release. Claude may
  merge and deploy vChat alone.
