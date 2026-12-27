# vChat Blood build plan (Blood + Artery)

Server code is Blood in one Artery package under `worker/`, not TypeScript: `worker/app/*.blood`,
`worker/migrations/*.sql`, `worker/cloudflare.config.ts`, and a small `worker/worker.js` (plus small
`worker/edge/*.mjs` helpers) only for what Artery cannot do yet. `core/` and `app/` stay clients; the
browser app is static assets served on its own origin as in CONTRACT §7. This follows the layout of
`vPages-blood-mcp/worker` (read-only example) and Artery's `DESIGN.md`/`CHANGELOG.md`/examples.

## Baseline: existing Django server test suite

Run once on this laptop, following `.forgejo/workflows/server.yml:41-49` (workflow uses
`postgres:18`; only cached `postgres:16-alpine` was available; throwaway DB, made-up data only):

```sh
docker run -d --name vchat-port-test-$$ -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=vchat \
  -p 127.0.0.1:55539:5432 postgres:16-alpine
cd server && uv sync --locked
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55539/vchat uv run python manage.py makemigrations --check --dry-run
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55539/vchat uv run pytest -q -p no:xdist
docker rm -f vchat-port-test-...   # removed afterwards
```

Result (verified): `makemigrations --check --dry-run` -> **No changes detected**; `pytest -q` ->
**83 passed, 23 skipped in 5.16s**. Skips are `tests/test_contract.py` because `VCHAT_CLI` was not
built (no Rust build on this laptop; no parallel workers, no browsers). Only `port/` is committed.

## Layout and file ownership

```text
worker/
  workspace.blood          # Workspace { members: ["app", ".artery/artery", ".artery/artery_host", ".artery/worker"] }
  package.json             # artery config: {"package":"vchat","app":"vchat.App","layer":"vchat.App.Live"}, scripts
  cloudflare.config.ts     # bindings: DB (D1), FILES (R2), DEVICES/GROUPS (DO exports), vars/secrets, cron trigger
  worker.js                # small JS entry: imports ./build/worker.js, fixed hooks into ./edge/*.mjs
  edge/core.mjs            # CORS/preflight/headers/static/route wrapper hooks (what Artery routes lack)
  edge/events.mjs          # SSE bridge from hibernated DeviceDO WebSocket (owned Live)
  edge/r2.mjs              # streaming R2 PUT/GET signed URLs (owned Blob)
  edge/release.mjs         # CI direct-to-R2 release upload hook (owned Release)
  edge/push.mjs            # FCM JWT/WebCrypto hook if not vendored patch (owned Push)
  edge/web-static.mjs      # API static assets hook (owned Pages)
  edge/cron.mjs            # scheduled handler -> Artery internal route (owned Ops)
  app/package.blood        # Package { name: "vchat" deps: [Dep { name: "artery" }] }
  app/app.blood            # one @derive(artery.Routes) service App, catch-all GET/POST/PUT/PATCH/DELETE
  app/routes.blood         # fixed chain calling each prefix's <Prefix>_route(req, path) stub
  app/core_*.blood         # shared helpers (JSON, b64, errors, auth token hash, time), prefix Core
  app/auth_*.blood         # owned Auth
  app/device_*.blood       # owned Device (device_do.blood + helpers; later slices fill helper files)
  app/group_*.blood        # owned Group (group_do.blood + helpers; later slices fill helper files)
  app/sync_*.blood         # owned Sync
  app/live_*.blood         # owned Live
  app/push_*.blood         # owned Push
  app/blob_*.blood         # owned Blob
  app/release_*.blood      # owned Release
  app/pages_*.blood        # owned Pages
  app/apppage_*.blood      # owned AppPage
  app/sso_*.blood          # owned Sso
  app/admin_*.blood        # owned Admin (conditional)
  app/ops_*.blood          # owned Ops
  migrations/0001_auth.sql, 0002_devices.sql, 0003_blobs.sql, 0004_releases.sql, ...
  dev/check_*.py, dev/local.py, dev/oidc.py, ...   # Python test scripts (not Worker app code), as vPages
  move/                    # migration scripts from Postgres/Spaces to D1/DO/R2 (Ops slice)
  web-static/              # separate static deployment for chat.crowdersoup.com (Web slice)
```

Blood files in this one package share namespace `vchat`, so **every slice uses a name prefix** on
all its public types/functions/services (file names and symbols), and every slice owns only files
with its prefix. Example prefixes: `Core`, `Auth`, `Device`, `Group`, `Sync`, `Live`, `Push`, `Blob`,
`Release`, `Pages`, `AppPage`, `Sso`, `Admin`, `Ops`, `Check`; the static web worker slice owns `web-static/`
only. `Route` files are `app/<prefix>_route.blood`; slice 0 creates one stub per prefix so
`app/routes.blood` never changes after slice 0. DO service files (`device_do.blood`, `group_do.blood`)
are landed once by their owning slice with the full operation list and calls into per-slice helper
files; later slices replace only their own helper file, never the DO service file. Preassigned
migration numbers prevent concurrent migration collisions.

`worker.js` never needs edits after slice 0: it imports fixed `edge/*.mjs` stubs and calls fixed hook
names; each edge feature slice replaces only its own edge module. Artery route `app/app.blood` has
one catch-all per method (Artery routes have no middleware and no OPTIONS attribute); all internal
path dispatch happens in `routes.blood` and the prefix route files.

## What Artery can do today and what needs `worker.js`/`edge/`

**Artery can do now (no worker.js):**

* Routes (`@derive(artery.Routes)`): declaration-order literal paths, one `{name}` segment typed
  `str`/`u64`/`i64`, final `{*rest}`, GET/POST/PUT/PATCH/DELETE, HEAD via GET, 404/405 + `Allow`.
  No regex path converters (validate UUID/base64 in Blood), no OPTIONS/middleware, no custom 404 HTML
  (Artery default is plain; return JSON/HTML from explicit handlers where the contract needs it).
* Inputs: query, urlencoded form, multipart **text fields**, JSON via `@artery.from(...)`; typed
  validation returns 400; multipart file parts are read as text (invalid UTF-8 replaced), no file
  names, no streaming; bodies are buffered whole.
* Templates: compile-time checked `@artery.html` templates and escaping, `#each`/`#if`; no `Option`
  holes, no bool holes (use `#if`), no enum holes; pages only need visual equality (owner decision).
* Bindings: D1 with `query`/`rows`/`run` (typed `artery.Rows`, `@derive(artery.FromRow)`), R2
  `get`/`put`/`head`/`delete`/`list`/`serve` (`serve` streams R2→client through the shim), outgoing
  `artery.Fetch`, `artery.Vars`, KV. **Stock Artery D1 has no `batch`**; multi-statement atomicity is
  by single SQL statement, trigger, or DO. R2 `get`/`put` take whole `Vec<u8>`.
* Durable Objects (`@derive(artery.DurableObject)`): SQLite-key/value storage, `room.sql/exec/rows`,
  `@artery.atomic` single transaction with `rollback()` (cannot wait on D1/R2/fetch/another object/
  alarm inside atomic), alarms (`alarm`, `set_alarm*`), **hibernatable WebSockets** with routes
  returning `artery.websocket(room)`, `on_connect`/`on_message`/`on_close`, `broadcast`/tagged sends;
  typed stubs and JSON-line object RPC. Cross-**class** object stubs are provided automatically in
  the generated object entry; same-class cross-object calls need `provide { Class.Stub }` +
  `needs { artery.ObjectHost }`; all calls wait, args/results must derive `std.Json`, and calls cannot
  run inside `@artery.atomic`. No `newUniqueId` (use `named` or `id(hex)`).
* Tests: `blood test app`/`artery test` with in-memory bindings (`artery.Testing`), `artery dev`/`cf dev`
  on local workerd with real SQL/R2/DO and local R2 for dev/tests (no file-system route).

**Needs small `worker.js` + `edge/` JS (Artery can't do today):**

* **CORS/OPTIONS and header wrapping.** Artery has no OPTIONS route attribute or middleware. `edge/core.mjs`
  handles `OPTIONS` preflight for `/api/*` exactly as `config/cors.py` (allow `WEB_ORIGIN`, methods
  GET/POST/PUT, headers Authorization/Content-Type, max-age 7200, no credentials), adds `Vary:
  Origin` and `Access-Control-Allow-Origin` on allowed API responses (including 400/401/404/405),
  and security headers (nosniff, referrer policy, frame options, HSTS in production) consistently.
* **Existing SSE `/api/events` from a hibernated WebSocket.** Artery cannot stream a Response (open
  problem: no streaming bodies) and has no SSE. `worker.js`/`edge/events.mjs` bridges: (1) receives
  GET `/api/events` with bearer; (2) calls an internal Artery route (e.g. `POST
  /_inside/events-auth` with the original Authorization header, trusted only from worker.js) which
  authenticates via D1 and returns device id or the exact 401 JSON plus CORS headers; (3) opens an
  outbound WebSocket to the DeviceDO class using the DO binding/namespace (`stub.fetch` with
  `Upgrade: websocket` and the Artery `x-artery-name` header; Artery accepts it with
  `ctx.acceptWebSocket`, hibernation holds it while idle); (4) returns a streaming SSE Response
  whose ReadableStream sends the exact initial `event: wake\ndata: {}\n\n`, translates DO messages
  (`wake`, `delivered`, `typing`) to exact `event: <name>\ndata: <json>\n\n` frames with
  `separators=(",",":")`, sends `: ping\n\n` every 25 s and closes after 300 s; on client abort/cancel
  closes the WebSocket so DO `on_close` removes presence. Idle DO is hibernated (no DO duration
  billing); the Worker stream is billed requests/CPU, not idle wall time. Existing clients keep
  using GET SSE unchanged. Tests: Blood native tests for DO socket ops + a `cf dev` Python/Node
  check that reads SSE frames from an HTTP stream (no browser needed).
* **Binary streaming, signed R2 URLs and release uploads.** Photo PUT/GET capability URLs (or R2 S3
  presigned URLs generated in edge JS) stream `request.body` to/from R2 without copying through Blood;
  release CI uploads go straight to R2 (owner decision) via a signed URL from an Artery route; 302
  download links and `Content-Disposition` handled by R2/edge; R2 serves normal reads with
  `R2.serve` where no signing is needed. `edge/r2.mjs` also rejects wrong Content-Length/Content-Type
  and handles expiry. Stock Artery has no WebCrypto/HMAC/`put_all` (vPages has patches for these);
  either vendor the minimal vPages patches or keep JWT/URL signing in `edge/` modules.
* **Cron trigger.** Artery has no cron; `cloudflare.config.ts` declares a scheduled trigger and
  `worker.js.scheduled` calls an internal Artery route (like vPages `_inside/tidy`) to run 30-day
  pruning via D1/DO calls. Local checks trigger `/cdn-cgi/local/scheduled`.
* **Static web dashboard and bundled API static assets.** `worker/web-static/` (or a Workers static
  asset config if `cf` supports it) serves `app/ui/build-web` with the exact headers/CSP from
  `web/nginx.conf`/`web/csp.mjs`, `/healthz` plain `ok`, and 404 behaviour; `edge/web-static.mjs`
  serves `worker/static/` assets for server-rendered pages the same way vPages serves `static/`.
* **FCM JWT signing / OIDC crypto** if not using the vPages `artery.Crypto`/HMAC patch; otherwise
  Artery Fetch handles outbound OIDC/FCM HTTP (reads whole response; fine for small JSON).
* **Custom 404 HTML** if strict HTML parity is required for unmatched routes; otherwise route
  handlers return exact HTML/JSON for matched error cases.

Calls between objects need no JS: routes declare `needs { Device, Group }` and use generated stubs;
a GroupDO calls DeviceDO via its generated stub (cross-class automatically); same-class object calls
need the `provide` rule above. Group→Device fanout and Device→Group acks are the only object graph
edges; no callback loops inside atomic operations.

## Slices (each small enough for one agent in one session)

Each slice lists files it owns (no other slice edits them), its tests, and dependencies. Tests use
`artery test`/`blood test` native with fake bindings plus `python3 dev/check_<slice>.py` against local
`cf dev` (real D1/R2/DO; use made-up data; no production, no browser). Slice 0 creates stubs for
every later route/helper so parallel slices never edit shared files.

**Slice 0 — `Core`: scaffold, entry, edge hooks, route chain, shared helpers**
- Files: `worker/workspace.blood`, `worker/package.json`, `worker/cloudflare.config.ts` (bindings
  `DB`, `FILES`, DO exports `Device`/`Group`, env vars/secrets, cron trigger), `worker/worker.js`,
  `worker/edge/{core,events,r2,web-static,cron}.mjs` stubs, `worker/app/package.blood`,
  `worker/app/app.blood`, `worker/app/routes.blood`, `worker/app/core_*.blood`, every
  `worker/app/<prefix>_route.blood` stub, `worker/dev/local.py`, `worker/dev/check_core.py`.
- Deliverables: build (`artery build`), `GET /healthz` 200 `text/plain ok` (ASGI semantics),
  CORS/preflight/security header wrapper, exact catch-all dispatch hook chain, static web build
  helper entry, helper functions for JSON errors/base64/token SHA-256/ISO timestamps.
- Tests: `artery test` helper/route tests; `cf dev` check for `/healthz`, CORS matrix (web test port),
  unknown paths; `artery build` succeeds.
- Parallel: must finish first (all later slices depend on layout/stubs).

**Slice 1 — `Auth`: device sign-in and token authentication**
- Files: `app/auth_*.blood`, `app/auth_route.blood`, `migrations/0001_auth.sql` (users_user, devices_device, devices_devicelogin, revoke events, auth triggers), `dev/check_auth.py`.
- Deliverables: `POST /api/login/start`, `POST /api/login/poll` (one-time token via single SQL +
  trigger or Auth DO, no D1 batch), `GET /api/me`, `POST /api/devices/current/sign-out` (D1 update
  + revoke event trigger), auth helper used by all routes (bearer hash lookup, idle revoke,
  last_seen throttle, 401 JSON). `/link` page session/HTML waits for Pages/Sso; expose `Auth_approve`
  helper + tests seed/approve via SQL or operator hook.
- Depends: Core. Tests: port `test_device_login.py` API cases, one-time poll, token hash, idle browser
  behavior, CORS errors. Parallel: after Core, with Blob/Release if they only need Auth helpers
  (or Blob after Slice 1 merges).

**Slice 2 — `Device`: DeviceDO keys/users/approval, key packages**
- Files: `app/device_do.blood` (Device DO service + full op list and delegates into helper stubs),
  `app/device_keys.blood`, `app/device_inbox.blood` stub (Sync owns implementation later),
  `app/device_notices.blood` stub (Push owns later), `app/device_live.blood` stub (Live owns later),
  `app/device_route.blood`, other `app/device_*.blood`, `migrations/0002_devices.sql` (mls_waiting,
  key packages triggers if any), `dev/check_device.py`.
- Deliverables: `POST /api/devices/current/mls` (atomic set-once D1 conditional UPDATE),
  `GET/POST /api/keypackages`, `POST /api/keypackages/claim` (DeviceDO `@artery.atomic` pop/delete or
  last-resort), `GET /api/users/<handle>`, `POST /api/devices/<id>/approve` (fix BUGS 4),
  `POST /api/devices/<id>/revoke` (revoke event trigger), `POST /api/users/<handle>/wait`; DeviceDO
  `init` tables (`key_packages`, `envelopes`, `notices`, `device_groups`, outbox helpers). Key
  package claim stop-state/retry per HARD-PARTS §0.5. First-upload waiting wake via DeviceDO durable
  flag processed by Worker (D1 delete-returning) repaired on retry.
- Depends: Auth (token/device rows). Parallel: with Blob/Release after Auth.

**Slice 3 — `Group`: GroupDO, group mutations and group outbox**
- Files: `app/group_do.blood` (full op list + delegates; helpers include outbox/live/typing stub),
  `app/group_state.blood`, `app/group_outbox.blood`, `app/group_route.blood`, `app/group_*.blood`
  (except helpers owned by later slices), `dev/check_group.py`.
- Deliverables: GroupDO SQLite init (group_state, members, deliveries, outbox, typing_rate);
  `POST /api/groups`, `/api/groups/commit`, `/api/groups/leave` (BUGS 3 validation), `/api/groups/messages`
  implementing exact atomic order/response/409 from HARD-PARTS §0.5; outbox pump operation calling
  DeviceDO `deliver`/`wake` idempotently with retry alarm/cron; membership outbox events to DeviceDO;
  `Device.Inbox` deliver helper? Pump calls a DeviceDO op declared in Slice 2 stub; Slice 3 can call
  it and Sync implements storage later; for Group tests use fake Device stub/row tests.
- Depends: Device (DeviceDO service/stub). Parallel: with Pages/Blob/Release/Push once Device lands;
  Group is the critical path for Sync/Live.

**Slice 4 — `Sync`: sync, ack, delivered, inbox helpers**
- Files: `app/sync_*.blood`, `app/sync_route.blood`, `app/device_inbox.blood` (replaces Slice 2
  stub), `dev/check_sync.py`; may add `migrations/0003_...` only if D1 index required.
- Deliverables: `GET /api/sync?after=` page 100 exact JSON/order/cursor; DeviceDO `deliver` atomic
  insert-or-ignore + `wake`, `list_envelopes`; `POST /api/ack` local atomic delete + `delivery_acks`
  outbox; flush acks to GroupDO `acked` idempotently; `POST /api/delivered` query; 30-day prune
  helpers called by Ops cron; legacy envelope id/cursor seeding.
- Depends: Device + Group. Parallel: with Live/Push/Pages; distinct helper file.

**Slice 5 — `Live`: SSE bridge, hibernatable sockets, typing**
- Files: `app/live_*.blood`, `app/live_route.blood`, `app/device_live.blood` (on_connect/on_close/
  socket ops), `app/group_live.blood` (typing rate/membership/fanout helper), `worker/edge/events.mjs`
  (SSE <-> DO WebSocket bridge), `dev/check_live.py`.
- Deliverables: DeviceDO WebSocket presence using Artery hibernation (`on_connect` sends initial
  wake semantics or bridge sends first wake, `on_message`, `on_close`), `device.wake` broadcasts;
  `/api/events` GET in worker.js/edge exact headers/frames/heartbeat/300s/401/close-on-abort;
  `POST /api/typing` membership/3s rate in GroupDO + ephemeral fanout to other users' DeviceDO
  sockets, never stored/pushed; wake FCM fallback hook for Push.
- Depends: Device + Group (GroupDO helper stub). Parallel: with Sync, Push, Pages.

**Slice 6 — `Push`: FCM, notices, delayed test push**
- Files: `app/push_*.blood`, `app/push_route.blood`, `app/device_notices.blood` (replaces stub),
  `worker/edge/push.mjs` (or vendored vPages Crypto/HMAC patch), `dev/check_push.py`.
- Deliverables: `POST /api/devices/current/push`, `/api/push/test` (clamped delay; DeviceDO alarm
  creates notice and wakes; inline for 0), `/api/notices/claim` atomic DeviceDO claim up to 20;
  FCM service-account JWT RS256 via WebCrypto/edge or patched Artery Crypto, token cache in DO/KV,
  exact v1 payload `{"t":"wake"}` body, error classification/clearing; send_test_push operator helper.
- Depends: Device (notices/device row). Parallel with Sync/Live/Pages.

**Slice 7 — `Blob`: encrypted photo R2 flow**
- Files: `migrations/0003_blobs.sql`, `app/blob_*.blood`, `app/blob_route.blood`, `worker/edge/r2.mjs`
  (shared streaming/signing helper; Release imports functions from it without editing), `dev/check_blobs.py`.
- Deliverables: `POST /api/blobs` (size validation, atomic single-statement daily quota or DeviceDO
  quota, insert blob row), capability PUT/GET URL streaming to/from R2 via edge (300 s expiry, exact
  size/Content-Type, no auth on capability, no filesystem route), `GET /api/blobs/<uuid>` 30-day
  check, R2 lifecycle config for `blobs/`, cron cleanup metadata hook.
- Depends: Auth (device auth). Parallel with Device/Release after Auth.

**Slice 8 — `Release`: releases, download URLs, Obtainium data**
- Files: `migrations/0004_releases.sql`, `app/release_*.blood`, `app/release_route.blood`,
  `worker/edge/release.mjs` (CI upload hook if not in r2.mjs; fixed hook), `dev/check_releases.py`.
- Deliverables: `POST /api/releases` with `X-Release-Key` auth and CI direct-to-R2 upload per owner
  decision (keep contract metadata/response; support multipart via edge streaming or presigned
  direct URL for CI workflow), filename/key/sha256/upsert rules, D1 Release/DownloadLink rows;
  download URL generation for `/app/latest*` and `/dl/<token>/<filename>` 302 with attachment;
  Obtainium index HTML data; 200 MiB limit/size checks as decided.
- Depends: Auth for DownloadLink/Release route; page routes in AppPage call Release helpers. Can run
  parallel with Device/Blob after Auth.

**Slice 9 — `Pages`: account pages, `/link`, sessions, static assets**
- Files: `app/pages_*.blood`, `app/pages_route.blood`, `migrations/0005_pages.sql` (django_session),
  `worker/edge/web-static.mjs` (API static files: vchat logo/css/fonts), `worker/static/...` (copied
  theme/static assets), `dev/check_pages.py`.
- Deliverables: `/` home, `/login/`, `/logout/`, `/link` GET/POST approve/deny (uses Auth login
  helpers + session/CSRF), session cookie/CSRF parity with D1 sessions; HTML visual equality enough
  (Artery templates + existing CSS/fonts); static asset serving with correct types/cache.
- Depends: Auth; parallel with Sync/Live/Push; no Release dependency.

**Slice 10 — `AppPage`: app download pages and Obtainium pages**
- Files: `app/apppage_*.blood`, `app/apppage_route.blood`, `dev/check_apppage.py`.
- Deliverables: `/app`, `/app/latest.apk`, `/app/latest/<platform>`, `/dl/<token>/`,
  `/dl/<token>/<filename>` HTML/redirect actions using Release helpers and Pages templates/session.
- Depends: Pages + Release; small and parallel with Sso/Ops.

**Slice 11 — `Sso`: Pocket ID OIDC sign-in**
- Files: `app/sso_*.blood`, `app/sso_route.blood`, `migrations/0006_sso.sql` (account_emailaddress,
  account_emailconfirmation, socialaccount_socialaccount/socialapp/socialtoken), `dev/oidc.py`
  (fake IdP), `dev/check_sso.py`; optional crypto patch/edge module for PKCE/RS256 id_token
  verification.
- Deliverables: `/accounts/oidc/<provider>/login/` redirect with discovery/PKCE/state, callback
  token exchange/userinfo/id_token create/update user/socialaccount mapping via adapters rules,
  logout/callback/backchannel semantics as chosen in QUESTIONS, legacy redirects/error/cancel/inactive
  pages; session rotation; CSRF/state. Tests with fake OIDC; no live production calls.
- Depends: Pages (session/templates) + Auth. Parallel with Sync/Live/Push/Ops.

**Slice 12 — `Admin`: Django admin parity (conditional on QUESTIONS 1)**
- Files: `app/admin_*.blood`, `app/admin_route.blood`, `migrations/0007_admin.sql` (auth_group,
  auth_permission, django_content_type, django_admin_log, users_user_groups,
  users_user_user_permissions, auth_group_permissions), `dev/check_admin.py`; if full parity approved,
  split into two sessions (`Admin` models/log/action + `AdminStaff` login/logout/password/index/
  autocomplete/jsi18n) with separate prefixes; keep within one session each. If owner chooses small
  replacement admin, implement only those routes/UI.
- Deliverables: routes from CONTRACT §6 for models/actions/admin auth/admin log per owner decision;
  PBKDF2 verification if Django staff passwords retained (Crypto/edge).
- Depends: Auth/Pages (nullable; not on core client path except existing admin users).

**Slice 13 — `Ops`: cron pruning, operator commands/API, migration tooling**
- Files: `app/ops_*.blood`, `app/ops_route.blood`, `worker/edge/cron.mjs` (scheduled hook),
  `cloudflare.config.ts` cron trigger (coordinate with Core; declared in Core),
  `worker/dev/check_ops.py`, `worker/move/*` (export/copy/verify scripts).
- Deliverables: 30-day prune via cron (D1 blobs/deliveries, GroupDO deliveries, DeviceDO envelopes/
  acks, R2 lifecycle; never drop pending outbox), operator authenticated endpoint/CLI replacing
  `create_device`, `approve_device_login`, `send_test_push`; Postgres→D1/DO/R2 migration scripts
  preserving ids/tokens/keys/groups/envelopes/cursors/releases per DATA §5 with verification and
  rollback; no production credentials.
- Depends: all schemas/DOs; can start migration scripts after slices 0–3; pruning/ops after Sync/Push.
- Parallel: migration scripts with Wave later; cron/ops after device/group DOs.

**Slice 14 — `Web`: static browser app on Workers**
- Files: `worker/web-static/` (static assets deployment/config + `tools/build-headers.mjs` invoking
  existing `web/csp.mjs`), `worker/dev/check_web_static.py`; no `worker/app/*.blood` edits.
- Deliverables: serve `app/ui/build-web` for chat.crowdersoup.com with exact headers from
  `web/nginx.conf` (CSP per-build hash, HSTS, nosniff, referrer-policy no-referrer, COOP/CORP,
  Permissions-Policy, cache immutable/no-cache), `/healthz` 200 text/plain `ok`, gzip/br, 404 and
  path routing parity; verify no localhost in production build; local R2/extras irrelevant.
- Depends: none on Blood app; can run on a separate worker from Core (parallel early). Tests HTTP
  headers/body without browser.

**Slice 15 — `Check`: contract, integration and cutover verification**
- Files: `worker/dev/check_all.py` (runs per-slice checks in order), `worker/dev/check_contract.py`
  (CLI contract harness), `worker/dev/check_static.py`; `worker/app/check_tests.blood` only for
  shared native test helpers if needed.
- Deliverables: run all `check_*.py` with fresh local workerd, cross-check full API JSON/status/headers
  against CONTRACT, concurrency checks (two commits, stale retry, claim race, outbox crash/retry
  simulated), SSE stream check, upgrade/downgrade migration check; cutover runbook.

### Pointing the existing contract test / vchat-cli at the new server

`vchat-cli` is URL/token driven: `--server URL --token TOKEN` or `VCHAT_SERVER`/`VCHAT_TOKEN`
(`core/crates/vchat-cli/src/main.rs:125-137`; README.md:45-49), and core uses `VCHAT_SERVER` as the
base for every API route (`core/crates/vchat-core/src/api.rs:114-145`). Against a running new Worker:

```sh
cd core && cargo build -p vchat-cli
# mint a test device token via the Ops test helper (or worker/dev/local seed), then:
VCHAT_SERVER=http://localhost:8787 VCHAT_TOKEN='vct_...' core/target/debug/vchat --state /tmp/vchat-aaron whoami
VCHAT_SERVER=http://localhost:8787 VCHAT_TOKEN='vct_...' core/target/debug/vchat --state /tmp/vchat-aaron dm AveryQuinn
```

The existing `server/tests/test_contract.py` itself is tied to Django `live_server`, ORM token
creation, `settings.PUBLIC_URL`, and `Envelope/Delivery/Group` ORM assertions
(`tests/test_contract.py:26-31,74-78,186-203,367-369,457-459,498-509`), so it cannot simply have its
URL swapped. Put an adapted harness in `worker/dev/check_contract.py`: keep the same CLI command
sequences and assertions, replace `Device_` with a helper that creates a device through the new
Worker's local test/operator route (or inserts D1 rows in local `cf dev`) and sets `VCHAT_SERVER`
to the local Worker URL, and replace ORM assertions with HTTP/API checks (sync/ack/delivered) or
local D1 reads in the check script. For `web/e2e/run.mjs` (browser, run later on a larger machine),
point `VITE_VCHAT_SERVER`, CLI `VCHAT_SERVER`, and the e2e static server at the new Worker/local
static site; replace `manage.py` calls with the Ops helper. Do not modify the reference Django server
or tests to add hooks.

### Parallelism summary

* Wave 0: Slice 0 Core. Web static slice 14 may run in parallel from the start (separate `web-static/`).
* Wave 1: Slice 1 Auth.
* Wave 2: Slice 2 Device, Slice 7 Blob, Slice 8 Release (all after Auth, separate prefixes/files).
* Wave 3: Slice 3 Group (after Device); Slice 6 Push (after Device); Slice 9 Pages (after Auth);
  Slice 10 AppPage (after Pages+Release, small). Group is the critical path.
* Wave 4: Slice 4 Sync, Slice 5 Live (after Device+Group; separate helper files); Slice 11 Sso (after
  Pages); Slice 13 Ops migration scripts can start after schemas.
* Wave 5: Slice 12 Admin (conditional, after Auth/Pages), Slice 13 cron/operators, Slice 15 Check.
* Concurrency rules: no slice edits another's prefix files; DO service files and `routes.blood` are
  landed once with stubs; edge modules and migrations are preassigned; no parallel test workers,
  Rust builds or browsers on this laptop; each slice's native tests and its own local check script
  run on its own port with a fresh temp state like vPages `dev/local.py`.
