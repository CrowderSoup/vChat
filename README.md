# vChat

Family chat that only family can read: end-to-end encrypted (MLS), Android
first, with our own server at **vchat.crowdersoup.com**. Part of vSuite.

The design and plan live in vJournal: **vChat Design** (the product),
**vChat First Pass Plan** (what we're building now: Aaron and Avery, one
Android phone each), and **vSuite Encryption Design** (the crypto). The
first-pass screens are in [`design/first-pass/`](design/first-pass/index.html)
and published privately at https://crowdersoup.vpages.site/vchat-first-pass/.

| Folder | What |
|---|---|
| `server/` | Django 6 on uvicorn: device sign-in now; MLS delivery, push and photo blobs next. Deployed with Kamal on every push to main that touches it. |
| `core/` | The client core in Rust: `vchat-core` (MLS with OpenMLS, P-256; the server API; local SQLite), `vchat-cli` (a command-line device) and `vchat-web` (the same core as WebAssembly, for a browser tab as a device). |
| `app/` | The app: Tauri v2 (`app/src-tauri`, Rust) and Svelte 5 (`app/ui`). Built for Android in CI; also runs on Linux and macOS. |
| `web/` | vChat in a browser, **chat.crowdersoup.com**: how `app/ui` is served as a page (nginx, its Content-Security-Policy, Kamal), and its end-to-end test. |
| `design/` | The mockups. |

## Where we are

- **M0** (skeleton): done. **M1** (push spike): FCM wake-ups reach a closed app; done.
- **M2** (MLS core + delivery service): `vchat-core`, `vchat-cli`, and the
  server's `apps/mls`. Two CLI devices DM each other end to end encrypted.

### The delivery service (server/apps/mls)

The server never parses MLS. It stores each device's key packages (one-time,
plus one last-resort) for others to claim, each group's membership (which
devices to deliver to) and **epoch**, and each device's undelivered
envelopes until it acknowledges them (`POST /api/ack`; anything left after
30 days goes, `manage.py prune_envelopes`). A commit or message is accepted
only for the group's current epoch, otherwise **409**: the device syncs
(processing what it missed) and retries, so commits never fork. New
envelopes wake the recipient: `/api/events` (SSE, in-process) if its app is
open, FCM otherwise.

### Try it with two CLI devices

```sh
cd server && DEBUG=true uv run python manage.py migrate
uv run python manage.py create_device aaron --create-user        # prints a token
uv run python manage.py create_device AveryQuinn --create-user
uv run uvicorn config.asgi:application --port 8000
cd ../core && cargo build -p vchat-cli
export VCHAT_SERVER=http://127.0.0.1:8000
VCHAT_TOKEN=<aaron's> target/debug/vchat --state /tmp/aaron send @AveryQuinn "milk?"
VCHAT_TOKEN=<avery's> target/debug/vchat --state /tmp/avery sync
```

## M0: the skeleton

- **Server**: `/healthz`, Pocket ID sign-in for the web pages, and **device
  sign-in**. A phone asks for a code (`POST /api/login/start`), opens
  `/link?code=…` in the browser, you approve it there, and the phone picks up
  a long-lived device token (`POST /api/login/poll`). The server keeps only
  the token's SHA-256. `GET /api/me`; `POST /api/devices/current/sign-out`.
- **App**: sign in (design screen 1), the code while you approve, and a
  signed-in placeholder with Chats and You (sign out).

The rest is the plan's M1–M6: the push spike, the MLS core and delivery
service, the DM, the Household space and photos, trust, then the trial.

## Server

```sh
cd server
uv sync
uv run pytest -q
uv run python manage.py makemigrations --check --dry-run
DEBUG=true uv run python manage.py runserver
```

Without `POCKET_ID_*` the sign-in page says so; locally, make a superuser and
sign in through `/admin/login/?next=/link`.

Deploys: `.forgejo/workflows/server.yml`, after the tests. Repository secrets
are set with `server/scripts/set-secrets.sh`. Infrastructure (the database,
the PgBouncer pool, the A record and the photo bucket) is in crowder-cloud's
Terraform: `terraform/vchat.tf`, `docs/vchat.md`.

## App

```sh
cd app/ui && npm ci && npm run check && npm test
npm run dev          # http://127.0.0.1:5174, with a fake backend (no server, no phone)
cd ../src-tauri && cargo test
```

`cargo tauri dev` (with `tauri-cli` 2.12.4) runs it as a desktop app. Point
it at a local server with `VCHAT_SERVER=http://127.0.0.1:8000` at build time.

### Android

`.forgejo/workflows/android.yml` builds, signs and publishes every push to
main that touches `app/` as release `v0.1.<run>`, with the APK attached.
GitHub gets the same release (`.github/workflows/release.yml`). Install it with
**Obtainium** (add `https://github.com/CrowderSoup/vChat`; it updates from the
releases), or download the APK from the
[latest release](https://github.com/CrowderSoup/vChat/releases/latest).

The signing key is `~/.config/vchat/android/release.jks` (alias `vchat`,
password next to it) on Aaron's laptop. **Back it up** (e.g. Bitwarden): an APK
signed with a different key won't install over this one, so losing it means
uninstalling vChat on every phone, which loses its messages. CI gets it from
the `ANDROID_KEYSTORE_B64` and `ANDROID_KEYSTORE_PASSWORD` secrets.

## In a browser

https://chat.crowdersoup.com is the same UI (`app/ui` built with
`VCHAT_WEB=1`), with `vchat-core` as WebAssembly in a worker
(`app/ui/src/web/`) where the phone app has Tauri. A browser is a device of
its own: scan the QR code with your phone and approve it, then open vChat on
the phone and let it in. It starts with no history.

- **Remember this computer** (on by default): the chats, token and keys stay
  in the browser's private storage, encrypted; the key that opens them can't
  be exported. Unused for 14 days, it signs itself out. Off: everything is in
  memory and goes with the tab.
- Remove a browser from any other device: You → Your other devices.
- **Installs as an app** (`app/ui/static/manifest.json`): Chrome and Edge from
  You → Install vChat or the address bar; Safari on a Mac with File → Add to
  Dock. No service worker: it needs the network to open. In Chrome and Edge it
  shares the tab's sign-in; Safari's Dock app signs in as a new device.
- One tab at a time; another offers "Use here".
- **The tradeoff**: a page's code comes from its server on every visit, so
  whoever controls chat.crowdersoup.com could serve code that reads that
  tab's chats. Hence its own origin, apart from the API, and a strict
  Content-Security-Policy (`web/csp.mjs`). The phone app doesn't have this
  problem.

```sh
cargo install wasm-bindgen-cli --version 0.2.130 --locked   # core/Cargo.lock's version
scripts/build-web-core.sh       # the core -> app/ui/web-core/
cd app/ui && npm run dev:web    # http://localhost:5175, against localhost:8000
cd core && cargo build -p vchat-cli
cd web/e2e && npm ci && npx playwright install chromium && npm test
```

Deploys: `.forgejo/workflows/web.yml`, after that test. The `chat` A record
and the photo bucket's CORS rule are in crowder-cloud's Terraform.

## Test phones

Two spare phones live on Aaron's laptop for end-to-end testing (they can be
wiped at will):

| Phone | Android | Account | Connected |
|---|---|---|---|
| Pixel 6 (`25091FDF6001Q0`) | 17 | @vchat-test-1 | Wi-Fi debugging (USB when plugged in) |
| Pixel 4 (`995AFS000005Q1`) | 12, WebView 95 (old on purpose) | @vchat-test-2 | USB |

The test accounts exist only in vChat, not Pocket ID. Sign a phone in by
tapping Sign in, then approving its code from the server:

```sh
scripts/prod-manage.sh approve_device_login <CODE> vchat-test-1 --create-user
```

- `scripts/droid.py SERIAL texts|tap TEXT|type TEXT|wait TEXT|shot FILE`
  drives a phone over ADB. The Pixel 4's old WebView doesn't expose the page
  to accessibility, so there use `shot` and coordinates.
- `scripts/prod-manage.sh <command>` runs `manage.py` in the live container.
- Push in deep sleep: `adb shell am kill com.crowdersoup.vchat`, screen off,
  `adb shell dumpsys battery unplug && adb shell dumpsys deviceidle force-idle`,
  `scripts/prod-manage.sh send_test_push vchat-test-1`, then
  `adb shell dumpsys notification --noredact | grep -A40 com.crowdersoup.vchat`.
  Afterwards: `deviceidle unforce`, `battery reset`. Don't `am force-stop`:
  a force-stopped app gets no FCM until it's opened again.
- Always pass `-s SERIAL`: Aaron's own phone may be connected too.
