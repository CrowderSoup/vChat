# vChat

Read README.md first. The plan is the vJournal note "vChat First Pass Plan";
its Decisions section is binding (P-256 MLS, no history on a new phone, FCM
wake-only push with no content, lock-screen previews off by default, per-chat
photo saving off by default).

- Server: `cd server && uv run pytest -q && uv run python manage.py makemigrations --check --dry-run`.
- App: `cd app/ui && npm run check && npm test`; `cd app/src-tauri && cargo test`.
- Core: `cd core && cargo test && cargo build -p vchat-cli`, then the contract:
  `cd server && VCHAT_CLI=$PWD/../core/target/debug/vchat uv run pytest tests/test_contract.py`.
  Change the server's API and `vchat-core` in the same commit.
- `vchat-core` also builds for browsers: `cd core && cargo build --profile web -p vchat-web --target wasm32-unknown-unknown`.
  No `std::fs`, `SystemTime` or reqwest outside its `cfg(not(wasm32))` parts; use `files`, `now_ms` and `http`.
- Browser app: `scripts/build-web-core.sh`, then `cd web/e2e && npm test` (README, "In a browser").
  A new UI command also goes in `core/crates/vchat-web/src/lib.rs` or `app/ui/src/web/`;
  a new origin the page talks to goes in `web/csp.mjs`.
- The server must never see message content, channel names or photos in the
  clear. Anything it stores about a message is ciphertext or routing metadata.
- The webview never holds the device token or talks to the network; Rust does,
  behind Tauri commands (`app/src-tauri/src/lib.rs`). In a browser, the worker does (`app/ui/src/web/worker.ts`).
- Device tokens are stored hashed (`apps/devices`). Never log one.
- Colours and fonts come from the vSuite tokens (copied from vJournal's
  `packages/theme`); don't edit the copies.
- Merges to main deploy the server and publish an Android release. Claude may
  merge and deploy vChat alone.
