# vChat addresses: chat.crowdersoup.com → chat.crowder.cloud and vchat.crowdersoup.com → chat-api.crowder.cloud

Source of truth: `vSuite-blood/RULES.md` "Addresses" (decided 2026-12-26). Hosts live in settings,
never in code. One Worker serves both the old and new address for each role; old addresses stay for
years. HTML pages opened by people redirect old→new (302/307 temporarily until old is retired, then
permanent); everything a program calls is answered at both, **without** an address redirect (clients
such as reqwest drop Authorization across hosts). Cookies, CSRF and origin checks are per address.
The same rules apply to the browser static app on `chat.*` and the server on `chat-api.*`.

| Role | Old | New |
|---|---|---|
| Browser app | `https://chat.crowdersoup.com` | `https://chat.crowder.cloud` |
| API/server | `https://vchat.crowdersoup.com` | `https://chat-api.crowder.cloud` |

## 1. Every route: redirect or answer at both

**Old server (`vchat.crowdersoup.com`) — redirect only GET/HEAD HTML pages** (302/307, keep path and
query; do not lose query `?code=` on `/link`):

| Route | Old server behaviour | New server |
|---|---|---|
| `GET/HEAD /` (home HTML) | 302/307 → `https://chat-api.crowder.cloud/` | 200 HTML |
| `GET/HEAD /login/` | redirect to new `/login/` (query kept) | 200 login HTML |
| `GET/HEAD /link` (code query kept) | redirect to new `/link?code=...` | 200 link HTML; approves |
| `GET/HEAD /app` | redirect to new `/app` | 200 download page |
| `GET/HEAD /accounts/login/` (our 302 alias exists too) | redirect old→new same path/query | 302 `/login/` (existing) |
| `GET/HEAD /accounts/logout/` (confirmation HTML) | redirect old→new same path/query | allauth page |
| `GET/HEAD /accounts/inactive/`, `/accounts/3rdparty/login/cancelled/`, `/accounts/3rdparty/login/error/`, `/accounts/3rdparty/signup/`, `/accounts/3rdparty/` | redirect old→new same path/query | existing page |
| `GET/HEAD /accounts/social/{login/cancelled,login/error,signup,connections}/` | redirect old→new same path/query (preserve path/query; new then does its 301 if kept) | existing 301s |
| Any future GET/HEAD HTML page not in the API list | redirect old→new same path/query | answer |
| `/admin/*` | removed (owner decision; 404 at both; not redirected) | 404 |

**Old server — answer at both without address redirect** (all methods, including OPTIONS/preflight,
POST, PUT, DELETE, SSE/streaming; same status/body/headers as the new address except host-relative
links use the address asked or canonical new as specified below):

| Group | Routes | Notes |
|---|---|---|
| Device auth/API | `POST /api/login/start`, `POST /api/login/poll`, `GET /api/me`, `POST /api/devices/current/sign-out`, `POST /api/devices/current/mls`, `GET/POST /api/keypackages`, `POST /api/keypackages/claim`, `GET /api/users/<handle>`, `POST /api/devices/<uuid>/{approve,revoke}`, `POST /api/users/<handle>/wait`, `POST /api/groups`, `/api/groups/{commit,leave,messages}`, `GET /api/sync`, `POST /api/ack`, `/api/delivered`, `/api/typing`, `GET /api/events` (SSE stream) | Auth tokens work at both; old installed apps pinned to old API keep working. CORS for both web origins; event stream never redirects. |
| Push | `POST /api/devices/current/push`, `/api/push/test`, `/api/notices/claim` | old Android/desktop apps keep calling old API. |
| Blobs/releases | `POST /api/blobs`, `GET /api/blobs/<uuid>`, photos PUT/GET signed URLs, `POST /api/releases`, `GET /app/latest.apk`, `GET /app/latest/<platform>`, `GET /dl/<token>/`, `GET /dl/<token>/<filename>` | bytes/photos/releases through vChat's own address (owner decision); signed file URLs must use the API address that asked (or a host that also answers both) so old build CSP/CORS and old Obtainium entries keep working. `/dl` HTML feed is program-consumed and must not address-redirect; its normal download 302 stays. |
| Auth actions / OAuth metadata | `POST /logout/`, `POST /link`, `POST /accounts/logout/`, allauth/Common sign-in **callback/token/OAuth metadata** endpoints (`/accounts/oidc/<provider>/login/` start, `/login/callback/`, `/logout/`, `/logout/callback/`, backchannel; new Antigen/Common OAuth endpoints, `/.well-known/*`), `GET/POST /_inside/*` (internal only) | OAuth issuer/resource/metadata match address asked; existing tokens/grants work at both addresses; cookies/state are per host; POST actions from already-open old pages work. No redirect. |
| Health/static | `GET /healthz`, `/static/*`, `GET /.well-known/assetlinks.json` | health probes/scanners; old open pages need old assets; assetlinks served at both never redirected. |
| Browser app origin (below) | static `/_app/*`, icons, fonts, manifest, `assetlinks.json`, `/healthz` | served at both; only HTML entry is conditional. |
| `/_local_blobs/*` | dev/tests only; no production file-system route (owner decision); local R2 used | dev both. |

**Old browser origin (`https://chat.crowdersoup.com`)** — HTML entry (`GET/HEAD /` and SPA fallback
paths that return `index.html`): **conditional**, not an unconditional redirect. If a local vChat
device exists there (§2), serve the old app plus a notice about the new address; if not, 302/307 to
the same path/query on `https://chat.crowder.cloud`. Static assets, manifest, icons, service worker
(none), `/healthz` are answered at both (old app pages/assets must keep working). New origin always
serves the app. Do not redirect based on user agent, cookies or server state: only the local device
probe decides.

## 2. Browser app at the old address: device-only check, stay vs move, 14-day sign-out

Storage is origin-scoped: `chat.crowdersoup.com` has its own IndexedDB and OPFS, separate from
`chat.crowder.cloud`. The new origin cannot see the old one's storage. Existing code:

* **IndexedDB**: database **`vchat`**, object store **`vault`**, key **`session`**
  (`app/ui/src/web/vault.ts:22-23,35-40`). Value `Kept { wrap, iv, sealed, used }`: `wrap` is a
  non-exportable AES-GCM `CryptoKey`; `sealed` is the encrypted `Session { server, token, user,
  device, signingKey, storageKey }`; `used` is last-use epoch ms (`vault.ts:17,54-89`). `remember`
  on (default) saves it; `remember` off keeps nothing persisted (memory only, so old origin has no
  device and moves on).
* **OPFS**: core opens `vchat.db` (and `files.db`, plus SQLite journal/WAL files) through the
  `opfs-sahpool` VFS (`core/crates/vchat-web/src/lib.rs:22-23,43-51`; `files.rs:52`); persistent
  vChat files live under the origin's OPFS root; worker boot requires both the session record and
  OPFS to open its disk (`worker.ts:67-82`). When no session exists or `load()` rejects (including
  expired), boot calls `clear()` (`vault.ts:91-93`) and `deleteFiles()` (deletes every OPFS entry,
  `vault.ts:96-104`; `worker.ts:74-82`) — the old-origin probe must **not** run worker boot before
  deciding, or it would erase a valid-looking device.

**Non-mutating probe on old origin (before loading the app worker):**

1. Check `indexedDB.databases()` (if supported) for database `vchat`; if absent → no device → redirect
   to new origin. Do not call `indexedDB.open('vchat',1)` on absence (it would create an empty DB).
   If `databases()` is unavailable, fail safe to "no device → redirect" rather than create storage.
2. Only if listed, open `vchat` read-only transaction, `objectStore('vault').get('session')`. Require
   a record with `wrap`, `iv`, `sealed`, `used`; do not decrypt, do not update `used`, do not delete
   anything.
3. Check `used` freshness: `Date.now() - used <= 14*24*60*60*1000` (`IDLE_MS`, `vault.ts:19-21`).
   If older, treat as **no usable device** → redirect. (Server `WEB_IDLE_HOURS=336`,
   `server/apps/devices/models.py:62,98-102`; server revokes on next auth; browser `load()` returns
   null at >14 days and boot clears.)
4. Check OPFS read-only via `navigator.storage.getDirectory()`: look for vChat's database files
   (`vchat.db`/`files.db` or the sqlite-wasm SAH pool entries created by `use_disk`, exact internal
   names controlled by that package). If the session record is fresh and OPFS has vChat data → a
   vChat device is present. If session exists but OPFS is missing/empty (storage partially evicted),
   do not claim a working device; redirect without deleting (never clear/strand). If OPFS has files
   but IndexedDB session is missing/key lost, no usable device → redirect; leave old files alone.
5. If present: serve old app unchanged (old build's `SERVER` is `https://vchat.crowdersoup.com`, which
   answers at both addresses; `session.server` stored in IndexedDB is the old API URL and keeps
   working) **with a notice that vChat has moved to `chat.crowder.cloud`**, explaining this browser's
   device stays here; no auto-redirect. If not present: 302/307 to new origin same path/query.
   The probe itself must only read; never call `clear/deleteFiles/save/touch`.

**14-day sign-out:** `used` is refreshed on load and at most hourly while the app is open
(`worker.ts:223-226`); server `last_seen` updated at most every 5 minutes and idle browsers revoked
after 14 days. A browser unused >14 days is already signed out server-side when next seen and
locally unusable (`load()` null): old-address probe sees stale `used` → sends it to the new origin
(no old app boot, no need to clear old storage; new origin signs in as a fresh browser device). If
the device was removed/revoked on a phone while the old tab was open, the old app's next `/api/me`
or sync gets 401 and its existing `forget()` clears IDB (`clear`) and closes; that is normal sign-out,
not an address move. Never delete a fresh device just because it is at the old address.

## 3. Handing over the encrypted store between origins (analysis only)

Is a **safe** hand-over possible? Data is copyable in principle, but I recommend **no automatic
move** and no silent copy:

* Origin isolation prevents new origin reading old IndexedDB/OPFS. Only a script running on the old
  origin can decrypt/unwrap the session (its `wrap` key is non-exportable and scoped to old origin)
  and read OPFS encrypted files; transfer must be user-initiated via a new window/MessageChannel with
  explicit `targetOrigin`, or a download/import. CSP/new origin must accept the transfer; tokens would
  cross origins in JS memory (old/new pages are both ours, but any XSS on either origin exposes the
  device token/keys; current security model relies on origin separation, `README.md:125-129`).
* To reconstruct at new origin: old page decrypts `Session` with old `wrap`; new page creates a new
  non-exportable `wrap`/AES-GCM key, seals same `Session` (optionally update `server` to new API;
  old API also works); copy OPFS files byte-for-byte (same `storageKey` decrypts them) into the new
  origin's OPFS before opening the core; copy IndexedDB `vault/session`; update `used`; test sync.
  OPFS SAH-pool file layout is private to `sqlite-wasm-vfs`; copying live DB/WAL files needs the old
  core closed and a quiescent snapshot, and new origin must open with same VFS configuration.
* **The fatal risk: one MLS device would exist twice until the old copy is provably retired.** The
  browser storage lock (`navigator.locks`/`BroadcastChannel`, `worker.ts:13,28-50`) is per origin, so
  the two origins do not exclude each other. Both copies share the same device UUID, signing key,
  MLS leaf, ratchet and e2e state. If both ever send/commit/sync concurrently they advance ratchets
  and sequence numbers independently; recipients reject/replay or cannot decrypt; groups can fork at
  an epoch; the server has one device row/token for both (no device handover/rotation/replay
  protection API). Crash during transfer, an old installed PWA/link reopened, or the user keeping
  both tabs gives two live copies. There is no server-side way to atomically retire old and enable
  new while preserving the MLS device identity; revoking kills both; creating a new device loses
  history (plan decision 2) and path.
* Conclusion: **do not copy the encrypted store as an automatic redirect/handover.** Keep the old
  origin serving the device (rule) with a notice; the safe path is a new sign-in at
  `chat.crowder.cloud` as a **new browser device** approved from the phone (same as any new device;
  no history) while the old browser device can be removed normally. If a manual move is ever
  requested, it must be an explicit opt-in tool on the old origin that quiesces and closes all old
  tabs, transfers only after user confirmation, blocks old origin via a persistent "moved" marker
  before activating new, and accepts that a crash/old PWA can still duplicate one MLS device; without
  server/MLS device-transfer support it cannot be called safe.

## 4. CSP, CORS and WEB_ORIGIN for both addresses

Two browser origins and two API origins, all served by the same Worker; configuration comes from
settings, not hard-coded hosts.

| | Old pair | New pair |
|---|---|---|
| Browser origin | `https://chat.crowdersoup.com` | `https://chat.crowder.cloud` |
| API origin | `https://vchat.crowdersoup.com` | `https://chat-api.crowder.cloud` |
| Build-time `VITE_VCHAT_SERVER` / old `worker.ts` default | `https://vchat.crowdersoup.com` | `https://chat-api.crowder.cloud` |
| CSP `connect-src` | `'self' https://vchat.crowdersoup.com` | `'self' https://chat-api.crowder.cloud` |
| Allowed CORS Origin(s) | exact `https://chat.crowdersoup.com` and `https://chat.crowder.cloud` (allowlist match, echo the request Origin, `Vary: Origin`, no credentials) | same exact two origins |
| Cookies/session | per host `chat.crowdersoup.com` / API host `vchat.crowdersoup.com`; `__Host-` cookies host-only | per host `chat.crowder.cloud` / API host `chat-api.crowder.cloud`; separate re-login |
| CSRF trusted origin | `https://vchat.crowdersoup.com` | `https://chat-api.crowder.cloud` |
| Server `ALLOWED_HOSTS` | both old/new API hosts | both old/new API hosts |

* **CSP**: old build talks to old API (`connect-src 'self' https://vchat.crowdersoup.com`); new build
  talks to new API (`'self' https://chat-api.crowder.cloud`). Photos/releases go through vChat's own
  address (owner decision), so no DigitalOcean Spaces/R2 origin is needed in either CSP (old
  `web/csp.mjs` Spaces entry removed); signed URLs returned by the API use the API request host (or
  both hosts answer). Keep exact CSP directives/hashes otherwise (`web/csp.mjs`: default-src none,
  script self+wasm-unsafe-eval+inline hash, worker-src self, etc.). Old origin build must keep old
  API in CSP while old devices stay; new origin new API. Generate CSP per site build.
* **CORS**: each API host (old and new) accepts preflight and adds CORS headers for **either** exact
  browser origin, checked against the request `Origin` (not a single static `WEB_ORIGIN`); no
  wildcard, no `Allow-Credentials`; `Vary: Origin`; methods GET/POST/PUT; headers
  `Authorization, Content-Type`; preflight 204 with `Access-Control-Max-Age: 7200`; errors (400/401/
  404/405) on `/api/*` also carry the allowed origin header. Origin checks/cookies remain per server
  address; a cookie set at old API is not sent to new API (host-only, no Domain).
* **Server link generation**: `login/start` builds `verification_uri` and
  `verification_uri_complete` from the **request's API host** (old if asked at old, new if asked at
  new), not one fixed `PUBLIC_URL`. `/link` works at both hosts. `/app` Obtainium link and any
  HTML links use the request host (or new host for new pages); release download URLs similarly.
  `CSRF_TRUSTED_ORIGINS`/auth callbacks per host; OAuth metadata/issuer match asked host if OAuth is
  exposed.
* Add both hosts to HSTS/security headers same as current; `Public-Key-Pins` none. `web/config`/
  `server/config` env lists both hosts; local dev/test origins stay configurable.

## 5. `/link`, `open_link`, and QR codes

Code facts:

* `app/src-tauri/src/api.rs:10-15`: `server_url()` is compile-time `VCHAT_SERVER` env or default
  `https://vchat.crowdersoup.com`; all app HTTP/API, photo upload URLs, SSE, and the Tauri session
  `server` use it.
* `app/src-tauri/src/lib.rs:147`: starting device sign-in (`sign_in_start`) calls `login_start` and
  immediately opens `started.verification_uri_complete` in the OS browser. `lib.rs:232-239`
  `open_link` (reopen button) accepts a URL **only if it begins with `{server_url()}/`**; it is a
  link-opener guard, not QR scanning. `lib.rs:205` stores the compiled `api::server_url()` in the
  saved `Session.server`; existing sessions keep old server URL and work because old API is answered.
* Browser app (`app/ui/src/web/worker.ts:11,135-151`) uses build-time `VITE_VCHAT_SERVER` (default
  old API) for `login/start`; `verification_uri_complete` is returned as `waiting.link`.
  `app/ui/src/web/index.ts:153-176` `open_link` only checks `http(s)://` (no host check); the browser
  page renders `<QrCode text={waiting.link}>` when it is signing in (`+page.svelte:559-569`). No app
  (Android, desktop, browser) contains a camera/barcode scanner or reads the host of a scanned QR
  code: the phone's **system camera** opens the URL in its browser; the vChat app never parses it.
  The only QR is generated by the browser app from `login/start`'s link; old/new phone apps are not
  involved in reading it.
* `login/start` returns a link at the address it was asked at: old app/browser build asks old API →
  `https://vchat.crowdersoup.com/link?code=...`; new build asks new API →
  `https://chat-api.crowder.cloud/link?code=...`. `/link` works at both; old `/link` GET redirects to
  new `/link` with code/query preserved; old `open_link` accepts old-host link because compiled
  `server_url` is old; new accepts new-host link. An old app cannot open a new-host link passed
  manually (fails prefix check), but it only gets links from its own old API; `/link` old redirection
  happens in the browser after opening.

| New/signing-in device | Server asked → `link` / QR address | Approving phone old or new |
|---|---|---|
| Old installed Android/desktop (`VCHAT_SERVER` compiled/old default) | old API → `https://vchat.crowdersoup.com/link?code=…`; old `open_link` accepts; browser follows old GET `/link` 302 to new `/link` | Phone app only approves via its own API (old/new both work); phone camera opens link in browser (old/new vChat app does not read QR host), redirect/serve at both |
| New build (`VCHAT_SERVER` default new) | new API → `https://chat-api.crowder.cloud/link?code=…`; new `open_link` accepts directly | Phone old app still talks old API to approve; phone new app new API; both see same server state; camera opens new link, no redirect |
| Old browser app at `chat.crowdersoup.com` (has old device) | old web build `VITE_VCHAT_SERVER` old → old link QR; stays old origin | Phone scans/opens old link → new `/link`; approves; old browser polls old API (answered) and approves device |
| New browser app at `chat.crowder.cloud` | new build `VITE_VCHAT_SERVER` new → new link QR | Phone opens new link; approves; new browser polls new API |

Also old text (new UI builds update): `app/ui/src/routes/+page.svelte:568` hard-codes
`vchat.crowdersoup.com/link`; `app/ui/src/lib/ChatSettings.svelte:89` hard-codes
`vchat.crowdersoup.com/app`; `backend.ts` fake/demo links; `server/templates/home.html:6` hard-codes
`vchat.crowdersoup.com/link` (new server can change to new host or request host; old host redirects
GET `/link` anyway). Old displayed text in new builds should point new addresses; old builds keep
old text, which still works (old server pages redirect/answer).

## 6. Obtainium, `/app`, release feeds, uploads

* `/app` is an HTML page: old `GET/HEAD /app` redirects to `https://chat-api.crowder.cloud/app`
  (query kept); new `/app` shows version, download buttons, and an Obtainium link. It builds the
  Obtainium link from the **request API host** (new for new page; if ever shown at old, old), not a
  fixed `PUBLIC_URL`. `DownloadLink` rows/tokens survive unchanged (`DATA.md`); a user's existing
  Obtainium app configured with old `https://vchat.crowdersoup.com/dl/<token>/` keeps working: `/dl/`
  is answered at both without address redirect; its HTML has a relative `<a href="filename">`, and
  `/dl/<token>/<filename>` is answered at both and returns the normal download 302 (signed URL at
  the API host asked or otherwise reachable) with attachment filename. No feed redirect.
* `/app/latest.apk` and `/app/latest/<platform>` are program/download links: answered at both, no
  address redirect; their normal 302 goes to the file URL (through vChat's own address per owner
  decision) and keeps filename/attachment. New `/app` buttons use new host; old bookmarks/scripts
  still work. CI may upload straight to R2 at `POST /api/releases` on either host; update
  `.forgejo/workflows/android.yml`, `desktop.yml` to `https://chat-api.crowder.cloud/api/releases`
  for new uploads (old `vchat.crowdersoup.com` still accepts releases/API, but new is canonical).
* New installs/downloads from `/app`/QA get new build default new API; Obtainium feed old/new both
  deliver same rows/order; release file URLs/keys `releases/<platform>/<filename>` unchanged; R2
  objects survive (DATA).
* App links (Android): current Android manifest in repo declares **no** `VIEW`/`http(s)` app-link
  intent filters for vChat (`app/plugins/push/android/src/main/AndroidManifest.xml` only FCM service,
  share alias, reply receiver); Tauri-generated activity/assetlinks not in repo, no
  `assetlinks.json` or apple-app-site-association exists. Links open in the browser via
  `tauri_plugin_opener`. If Android app links are ever added for the hosts, serve
  `/.well-known/assetlinks.json` at **both** old and new hosts with the vChat package
  (`com.crowdersoup.vchat`) and signing cert fingerprints, never through a redirect. Same for any
  future iOS associated domains. Current behavior: no app-link host check to update.

## 7. What new phone, desktop and web versions change

* **New Android/desktop builds** (CI/packaging): compile/update default `VCHAT_SERVER` to
  `https://chat-api.crowder.cloud` (`app/src-tauri/src/api.rs:10-15`), update app text/links
  (`+page.svelte:568`, `ChatSettings.svelte:89`), fake/demo data, PKGBUILD `url`, CI upload URL,
  README/docs; `VCHAT_SERVER` build override still works for local/dev. New builds sign in at new API,
  `open_link` accepts new link, photos/uploads/SSE use new API; new `session.json` stores new server.
  Existing installed old apps keep old compiled server URL, old `session.json` (`Session.server` old)
  — both work because old API is answered at both; old app updates/APK feed still works. An updated
  app that carries an old `session.json` may use old server for core/live (works) and new compiled
  API for direct commands (same server state; tokens valid at both); sign out/in switches it to new.
  `app/src-tauri/vtodo.rs` point at `todo.crowder.cloud` in new builds for the vTodo integration
  (old vTodo host answers at both per vSuite rules; vChat's server state unchanged).
* **New browser build** at `chat.crowder.cloud`: `VITE_VCHAT_SERVER` = new API, CSP connect new API,
  `session.server` new, QR/link new; old browser device at old origin remains there (safe path is a
  fresh browser device at new origin; no automatic storage copy). New web UI text links/Obtainium use
  new addresses; `/link` at both; new static build's CSP must not include old Spaces bucket. Old
  origin build stays built with old API/CSP for old devices and shows moved notice; do not rebuild
  old origin with new API/CSP while old devices live there (its IndexedDB session.server is old).
  `manifest.json` is origin-relative (`start_url: "/"`), so old/new installs are separate apps/scope;
  old installed PWA opens old origin and device probe keeps it if device present. `web/nginx.conf`/
  csp config must run per-origin with its API host; old HSTS/headers same.
* **Deployment**: DNS/TLS for both old/new hosts, one Worker/static deployment answering old+new;
  old→new HTML redirects temporary 302/307 until old retired; assetlinks both; no code hard-codes
  `crowdersoup.com` or `crowder.cloud` (settings/env per deploy); old and new `ALLOWED_HOSTS`,
  `CSRF_TRUSTED_ORIGINS`, CORS allowlist, cookie domains (host-only default) configured.

## 8. Absolute URLs in code/data (what happens)

| Where | Current value | What happens |
|---|---|---|
| Stored `Session.server` in browser IndexedDB / app `session.json` | old API URL for old sign-ins | old API answered at both; works. New sign-ins store new URL. No rewrite needed. |
| Encrypted message bodies/notes containing old links | ciphertext | never rewritten (server cannot read); old API pages/links redirect/answer; e.g. `vchat.crowdersoup.com/app` old GET `/app` redirects new; `vchat.crowdersoup.com/link` redirects new keeping code. |
| `Devices`, groups, envelopes, keys, blobs, releases, `DownloadLink` rows | ids/tokens/keys, no host; blob keys/URLs generated per request | preserved; signed URLs generated using API request host or dual-answering host (photos/releases through own address). |
| `server/config/deploy.yml` PUBLIC_URL/WEB_ORIGIN/hosts | old values | new env: both hosts, CORS allowlist both browser origins; `login/start`, `/app` Obtainium link use request host not fixed PUBLIC_URL. |
| `server/templates/home.html:6`, `app/ui` text/fakes, `PKGBUILD.url`, README, workflows | old host strings | new builds/pages use new host; old strings in old pages/old builds still resolve via answer/redirect. |
| `web/csp.mjs:22` connect-src | old API + old Spaces bucket | per-build CSP: old build old API; new build new API; remove Spaces (photos/releases own address). |
| `app/src-tauri/src/api.rs:12`, `app/ui/src/web/worker.ts:11` | old default | new version default new API; old installed binaries keep old default and hit old API (answered). |
| `server/net` OAuth/OIDC/Pocket ID URLs in old code | `id.crowdersoup.com` etc | replaced by common Antigen sign-in; old `/.well-known`/OAuth endpoints that remain answer both; OAuth metadata matches asked host. |
| `manifest.json` / `web/nginx.conf` / `.desktop` | relative/origin-relative; no absolute host except docs/config | old/new origins each serve their own manifest; update deploy docs; `.desktop` no URL. |
| `assetlinks.json` / Apple AASA | absent today | if added, serve at both hosts, no redirect. |
| `FCM` payload, notifications, server logs | no host/content | unchanged; no URL to rewrite. |
