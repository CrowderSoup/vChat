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
| `app/` | The app: Tauri v2 (`app/src-tauri`, Rust) and Svelte 5 (`app/ui`). Built for Android in CI; also runs on Linux and macOS. |
| `design/` | The mockups. |

## Where we are: M0 (skeleton)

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
main that touches `app/` as a Forgejo release `v0.1.<run>`, with the APK
attached. Install it with **Obtainium** (add
`https://git.crowdersoup.com/CrowderSoup/vChat`; it updates from the releases),
or download the APK from the latest release.

The signing key is `~/.config/vchat/android/release.jks` (alias `vchat`,
password next to it) on Aaron's laptop. **Back it up** (e.g. Bitwarden): an APK
signed with a different key won't install over this one, so losing it means
uninstalling vChat on every phone, which loses its messages. CI gets it from
the `ANDROID_KEYSTORE_B64` and `ANDROID_KEYSTORE_PASSWORD` secrets.
