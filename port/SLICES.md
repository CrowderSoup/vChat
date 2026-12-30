# vChat Blood build plan (one object, Blood + Artery, common package)

Server code is Blood in one Artery package under `worker/` (no TypeScript or Python app code in the
Worker; `worker/worker.js` plus small `worker/edge/*.mjs` helpers only for what Artery cannot do).
Storage is **one** SQLite-backed Durable Object holding every relational table, R2 for bytes.
Sign-in (Antigen), account linking, sessions/CSRF, server-sent events, email and test tools come from
the shared Blood package being built in `../common` (`vSuite-blood/common`); vChat depends on and
calls it, and does **not** rebuild those. This replaces the earlier multi-DO/TypeScript plan. Layout
and conventions follow `vPages-blood-mcp/worker` and `spike-object/` (read-only examples).

## Baseline: existing Django server test suite

Run once on this laptop, following `.forgejo/workflows/server.yml:41-49` (workflow uses
`postgres:18`; cached image was `postgres:16-alpine`, throwaway DB, made-up data only):

```sh
docker run -d --name vchat-port-test-$$ -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=vchat \
  -p 127.0.0.1:55539:5432 postgres:16-alpine
cd server && uv sync --locked
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55539/vchat uv run python manage.py makemigrations --check --dry-run
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55539/vchat uv run pytest -q -p no:xdist
docker rm -f -v vchat-port-test-...
```

Verified: **No changes detected**; **83 passed, 23 skipped in 5.16s** (23 skips =
`tests/test_contract.py` because `VCHAT_CLI` unset; no Rust/browser on this laptop; no parallel test
workers). Only `port/` is committed.

## Layout, one object, package and file ownership

```text
worker/
  workspace.blood          # includes app, .artery/artery, .artery/artery_host, .artery/worker, common
  package.json             # artery config {package:"vchat", app:"vchat.App", layer:"vchat.App.Live"};
                           # deps artery + ../common package; scripts dev/build/test/check
  cloudflare.config.ts     # bindings: FILES (R2), STORE (one SQLite DO export), vars/secrets, cron
  worker.js                # small JS entry: imports build/worker.js; fixed hooks into ./edge/*.mjs
  edge/core.mjs            # CORS/preflight/security headers/route wrapping (Artery lacks these)
  edge/r2.mjs              # streaming R2 PUT/GET signed URLs (owner: Blob; Release imports)
  edge/release.mjs         # CI direct-to-R2 upload hook (owner: Release)
  edge/push.mjs            # FCM JWT/WebCrypto hook if needed (owner: Push)
  edge/web-static.mjs      # API static files hook (owner: Pages)
  edge/events.mjs          # thin SSE hook calling the common package's SSE bridge (owner: Live)
  edge/cron.mjs            # scheduled handler calling Store prune/dispatch/cleanup/export (Ops)
  app/package.blood        # Package { name: "vchat", deps: [Dep { name: "artery" }, Dep { name: "common" }] }
  app/app.blood            # one @derive(artery.Routes) App catch-all GET/POST/PUT/PATCH/DELETE
  app/routes.blood         # fixed chain calling the common routes/session hooks then <Prefix>_route
  app/core_*.blood         # shared helpers (JSON/b64/errors/auth glue/receipts), prefix Core
  app/store_*.blood        # the one @derive(artery.DurableObject) Store service + generic dispatch
  app/<prefix>_route.blood # route module for one slice (stubs created by Core)
  app/<prefix>_store.blood # Store operation dispatch helper for one slice
  app/<prefix>_*.blood     # types/functions/tests for one slice
  dev/check_*.py, dev/local.py, ...  # test scripts (not Worker app code), using common test tools
  move/                    # Postgres/R2 export + load/verify scripts (Move slice)
  web-static/              # static deployment for old/new chat origins (Web slice; ADDRESSES.md)
```

Blood files share namespace `vchat`; every slice prefixes all its public symbols/files with its
slice prefix: `Core`, `Schema`, `Move`, `Auth`, `Device`, `Mls`, `Sync`, `Push`, `Blob`, `Release`,
`Pages`, `AppPage`, `Live`, `Ops`, `Check` (and `Web` for `web-static/`). The single `Store` service
file is owned by Core and exposes generic, stable operations (`write(domain, op, args) -> str`
marked `@artery.atomic`, `read(domain, op, args) -> str`, and reserved `init`, `alarm`,
`on_connect`, `on_message`, `on_close`). It dispatches to `<prefix>_store` helpers in slice files;
later slices replace only their own helper file, never `store_*.blood`, `routes.blood`, `app.blood`
or `worker.js`. Slice 0 creates all prefix route/store stubs and fixed edge/worker hooks. All SQL
for one API mutation/read runs inside one object operation; `@artery.atomic` operations do only
local SQL (no R2/fetch/alarm/await) and return JSON text to the route, which handles HTTP.

## Shared `common` package boundary (do not rebuild)

`vSuite-blood/common` is being built; vChat waits for and consumes it for:

* Antigen sign-in/OIDC routes and callbacks, account links `(issuer,sub)->account`, first-sign-in
  verified-email linking rules, sessions/CSRF/cookies, sign-out. Old Pocket ID/Google/Django
  sessions go; signed-in websites sign in once more.
* Server-sent events: Worker-held stream plus hibernating WebSocket to the Store object, presence,
  event framing and test helpers. vChat only wires its `wake`/`delivered`/`typing` events and the
  exact SSE frames/headers from CONTRACT; no polling the object.
* Email work/outbox and the test tools (local dev server, fake IdP, HTTP assertions, workerd/
  Miniflare harness). vChat does not create another account/session/SSE/email implementation.
* Common tables/schema live in the same Store object; vChat's `Schema`/`Move` call common's schema/
  load hooks and never redefine account/session/SSE tables. Until the package lands, Core uses a
  tiny placeholder interface matching the above so non-common slices compile; integration replaces
  the adapter in `Core_common_*` only.

## What Artery can do today vs what needs `worker.js`/`edge/`

**Artery 0.3.0 today:** typed routes GET/POST/PUT/PATCH/DELETE, path params str/u64/i64 and final
`{*rest}`, declaration order, 404/405/Allow/HEAD; query/urlencoded form/multipart-text/JSON inputs
(no binary multipart, whole body buffered); compile-time templates with escaping, `#each`/`#if`
(no Option/bool/enum holes; visual equality enough); D1/R2/Fetch/Vars services (R2 `get`/`put` with
whole bytes, `serve` streams R2→client via shim); **one** SQLite-backed Durable Object
(`@derive(artery.DurableObject)`, `artery.Storage` SQL/KV, `@artery.atomic` transactions that
cannot wait on R2/fetch/alarms/other objects, SQL cursors, alarms, hibernatable WebSockets via
`artery.websocket`, `on_connect`/`on_message`/`on_close`, broadcast/tagged); typed object stub;
`blood test`/`artery test` native tests with fake bindings (no SQL engine in fakes); `artery build`
generates `build/worker.js` + `app.wasm` + `shim.mjs`; `cf dev`/`artery dev` local workerd with real
SQL/R2 and local R2 for dev/tests. Limits: 100 bound params, 8 MB row/string, 100 KB SQL, 50-byte
LIKE, 30 s CPU, 10 GB/object, ~1k req/s/object. Stock Artery has no D1 batch (irrelevant now), no
WebCrypto/HMAC (vPages has patches; use vendored patches or edge JS for FCM JWT/signing), no SSE/
streaming Responses, no cron/queues, no binary multipart/file names.

**Needs `worker.js`/`edge/` (kept small, fixed hooks in Core):**

* `edge/core.mjs`: OPTIONS preflight and CORS exactly as `config/cors.py` (allow only `WEB_ORIGIN`,
  methods GET/POST/PUT, headers Authorization/Content-Type, max-age 7200, no credentials, `Vary:
  Origin`/ACAO on API paths including errors); security headers (nosniff/referrer/clickjacking/
  HSTS), cache/static header wrapping; raw body limits (request body max before Artery sees it,
  reject oversize for JSON endpoints; release upload handled by edge).
* `edge/events.mjs` + common SSE: Artery cannot stream responses; the common package owns the
  Worker-held SSE `ReadableStream` + hibernated WebSocket to Store. vChat's edge only authenticates
  `/api/events` through the common session/device-auth helper (or calls an internal Artery route
  like vPages `_inside`), subscribes the device tag, sends exact initial `event: wake\ndata:
  {}\n\n`, 25 s `: ping\n\n`, closes at 300 s, and wakes the object via broadcast; DO stays
  hibernated while idle (no polling; `spike-object` only proved polling + eviction, so this must be
  proven by tests with object eviction while stream open). On client abort/cancel close the
  WebSocket so `on_close` clears presence.
* `edge/r2.mjs` + `edge/release.mjs`: streaming binary PUT/GET signed capability URLs on vChat's own
  address asked (`https://vchat.crowdersoup.com` old / `https://chat-api.crowder.cloud` new; owner
  decision; no bucket origin in CSP; ADDRESSES.md); release CI direct
  upload to R2 (owner decision) with streaming multipart/raw bytes and sha256/size check; Artery
  route returns metadata/row only after bytes exist; generation/verification of signed tokens in
  edge JS (or vendored crypto patch); prevents buffering 15 MB photos/200 MiB releases through wasm.
  R2 `serve` may handle authenticated GET where no expiry signing needed.
* `edge/web-static.mjs` + Pages static bundle: serve server-rendered pages' CSS/fonts/logos (vPages
  pattern with `tools/static` generated module or static assets); static SPA `web-static/` is a
  separate worker/config serving `app/ui/build-web` with exact headers/CSP from `web/nginx.conf`/
  `web/csp.mjs`, `/healthz` text `ok`, compression/cache rules.
* `edge/cron.mjs`: Cloudflare cron trigger (`cloudflare.config.ts`), calls internal Artery route to
  run atomic prune, work_outbox dispatch, R2 orphan cleanup (>1 day only), nightly export.
* `edge/push.mjs`: FCM RS256 service-account JWT via WebCrypto/token cache if not using vPages'
  vendored `artery.Crypto`/HMAC patches; exact v1 payload, 10 s timeout, unregistered clearing.
* Custom 404/405 HTML/JSON bodies only where contract requires; Artery catch-all handlers own
  matched routes' exact error JSON/HTML.

No cross-object calls exist: there is only the one Store object. All its work is one operation per
request/page read; external work is rows + non-atomic dispatch after commit.

## Slices (each small enough for one agent in one session)

Tests per slice: `artery test`/`blood test` native with fake bindings + `python3 dev/check_<slice>.py`
against local `cf dev`/Miniflare with local R2 and D1-free SQLite object, using `common` test tools
once available; made-up data only; no production, no browsers; one workerd at a time.

**Slice 0 — `Core`: scaffold, one Store service, route chain, edge hooks, common adapter**
- Files: `worker/workspace.blood`, `package.json`, `cloudflare.config.ts` (one `STORE` DO export
  SQLite, `FILES` R2, vars/secrets incl `FCM_SERVICE_ACCOUNT`/`RELEASE_UPLOAD_KEY`, cron trigger),
  `worker/worker.js`, `edge/{core,r2,release,push,web-static,events,cron}.mjs` stubs,
  `app/package.blood`, `app/app.blood`, `app/routes.blood`, `app/core_*.blood`, `app/store_*.blood`
  (`Store` service: `write`/`read`/lifecycle generic dispatch + stubs for every prefix),
  `app/<prefix>_route.blood` + `app/<prefix>_store.blood` stubs, `dev/local.py`, `dev/check_core.py`.
- Deliverables: request-id generator and Worker retry with stored object receipts (RULES Storage);
  Artery build/test; `/healthz` (200 text/plain `ok`, ASGI semantics); CORS/headers
  wrapper; catch-all route chain; common adapter stubs (sign-in/session/SSE/email/test hooks);
  generic Store dispatch with no cross-object waits; health/404/405 baseline. Host/address config from
  settings (`ADDRESSES.md`): one Worker answers both old and new API hosts (`vchat.crowdersoup.com`,
  `chat-api.crowder.cloud`); old-host GET/HEAD HTML pages redirect 302/307 to new host preserving
  path/query; all `/api/*`, `/dl`, `/app/latest*`, health, static, OAuth/program endpoints answered
  at both with no address redirect; CORS allowlist matches both browser origins exact (no
  credentials); `login/start` and links use the request host, not a fixed PUBLIC_URL.
- Can start immediately; common wiring points filled when `common` API lands. Parallel: Web static
  slice (14) can start immediately; Core is prerequisite for all server slices.

**Slice 1 — `Schema`: object SQLite schema + init/meta/import tables**
- Files: `app/schema_*.blood`, `app/schema_route.blood` if internal inspect, `migrations/0001_schema.sql`
  (or Blood init SQL constant; common schema hook), `dev/check_schema.py`.
- Deliverables: `Store.init` creates all vChat tables/indexes/constraints from DATA §3 including
  `receipts` (id, answer, created_at; pruned after one day) plus common
  package's schema hook; `meta`, `import_state`, `work_outbox`, `typing_rate`; sequence seeding
  helpers; schema version; tests creating/dropping temp local object, FK/integrity checks, migration
  of table definitions idempotent on restart.
- Starts after Core (common schema hook shape needed when common ready; vChat tables can start
  before). Parallel: none until schema shared; after Schema wave starts.

**Slice 2 — `Move`: repeatable load, verification, four accounts, backup tooling**
- Files: `app/move_*.blood`, `app/move_route.blood`, `app/move_store.blood`, `move/*.py|mjs`
  export/copy/verify scripts, `dev/check_move.py` (synthetic source with 4 accounts: two `email=''`
  device-only; mapping missing tests).
- Deliverables: protected load route disabled by `meta.import_finalized`, atomic per-batch steps for
  every table in DATA §5 order with row hash/exact-match checks and `import_state` checkpoints;
  accounts/links step from reviewed mapping (stop/list unmapped); sequence seed; verification
  queries/counts/digests/FKs/4 accounts/devices/R2 inventory; repeat-after-lost-response tests;
  R2 object copy/inventory plan. Export tooling can be written before common; account/link step and
  mapping tests wait common account/link schema/API.
- Depends: Schema (+ common for accounts/links). Parallel: with Auth/Device? load route needs schema;
  export script work independent. Run in Wave after Schema/common.

**Slice 3 — `Auth`: device bearer auth and device sign-in API**
- Files: `app/auth_*.blood`, `app/auth_route.blood`, `app/auth_store.blood`, `dev/check_auth.py`.
- Deliverables: every write object op checks/inserts `(request_id, answer)` receipt atomically;
  object auth operation (token SHA-256 lookup, revoked/user-active checks, idle
  browser revoke + atomic departures, last_seen throttle 5 min), `POST /api/login/start` (`verification_uri`/
  `complete` built from the API host asked — old or new; `/link` queried at either), `/poll`
  (single atomic consume+device create+token once; no D1 batch), `GET /api/me`, `POST
  /api/devices/current/sign-out`; `Auth_approve` helper for `/link`/ops; pending cleanup on start
  (50 cap); exact JSON/limits. Device/login API answers at both API hosts.
- Depends: Schema. Can start before common (device bearer API doesn't need browser sessions);
  `/link` page approval waits Pages/common OIDC/session. Parallel with Push/Blob/Release after
  Auth/Schema? Wave: after Auth, Device/Push/Blob/Release/Mls can go.

**Slice 4 — `Device`: users/keys/key packages/approval/revoke**
- Files: `app/device_*.blood`, `app/device_route.blood`, `app/device_store.blood`,
  `dev/check_device.py`.
- Deliverables: atomic `POST /api/devices/current/mls` set-once; `GET/POST /api/keypackages`
  (cap/last-resort/first waiters/work rows); `POST /api/keypackages/claim` (one atomic operation
  across target devices; at-most-once one-time, last-resort reuse); `GET /api/users/<handle>` (idle
  revoke side effect atomic); `POST /api/devices/<id>/approve` (BUGS 4), `/revoke`, `POST
  /api/users/<handle>/wait`; exact JSON/errors.
- Depends: Auth/Schema. Can start before common. Parallel with Push/Blob/Release/Move after schema.

**Slice 5 — `Mls`: groups, commit/message/leave, deliveries**
- Files: `app/mls_*.blood`, `app/mls_route.blood`, `app/mls_store.blood`, `dev/check_mls.py`.
- Deliverables: one `@artery.atomic` op each for `POST /api/groups`, `/commit`, `/leave` (BUGS 3
  validation), `/messages`; global `mls_envelope.id` AUTOINCREMENT order; epoch checks; membership;
  delivery record/departure; work_outbox wake rows; exact 200/201/400/404/409 JSON; atomic
  failure/trap rollback; repeat/lost-answer behavior per HARD-PARTS §1; no outside calls inside
  atomic.
- Depends: Auth/Device/Schema. Parallel with Push/Blob/Release; Sync/Live depend on it.

**Slice 6 — `Sync`: sync, ack, delivered**
- Files: `app/sync_*.blood`, `app/sync_route.blood`, `app/sync_store.blood`, `dev/check_sync.py`.
- Deliverables: `GET /api/sync?after=` one-page read (exact fields/order/page 100; chunk large payload
  if needed), `POST /api/ack` atomic delivery cross-off + delete envelopes, `POST /api/delivered`;
  ack/delivery departure invariants; legacy cursor/sequence seed compatibility.
- Depends: Mls/Auth. Parallel with Live/Push/Pages after Mls.

**Slice 7 — `Push`: FCM, test notices, timers, work dispatch**
- Files: `app/push_*.blood`, `app/push_route.blood`, `app/push_store.blood`, `worker/edge/push.mjs`,
  `dev/check_push.py`.
- Deliverables: `POST /api/devices/current/push`, `/api/push/test` (clamped delay; `push_timers`
  row; alarm/worker dispatch creates Notice/queues FCM; inline zero delay), `/api/notices/claim`
  atomic up to 20; FCM service-account JWT RS256 via WebCrypto/edge or vendored crypto, token
  cache, exact data-only `{"t":"wake"}` body, unregistered conditional clear; work_outbox dispatch
  and retries; no content in push.
- Depends: Auth/Schema. Can start before common. Parallel with Blob/Release/Mls after Auth.

**Slice 8 — `Blob`: photos via vChat address, R2 streaming, quota**
- Files: `app/blob_*.blood`, `app/blob_route.blood`, `app/blob_store.blood`, `worker/edge/r2.mjs`
  (coordinate Release import), `dev/check_blobs.py`.
- Deliverables: `POST /api/blobs` atomic quota/insert 15 MiB/500 MiB rolling day; signed capability
  PUT/GET URLs on vChat host via edge streaming to R2 (300 s expiry, exact size/Content-Type, no
  auth on capability); `GET /api/blobs/<uuid>` 30-day row check; R2 lifecycle `blobs/` 30d;
  orphan cleanup rules (>1 day, unreferenced) helpers; no filesystem route; dev/test local R2.
- Depends: Auth/Schema. Parallel with Device/Push/Release/Mls.

**Slice 9 — `Release`: releases, CI direct R2, download URLs**
- Files: `app/release_*.blood`, `app/release_route.blood`, `app/release_store.blood`,
  `worker/edge/release.mjs`, `dev/check_releases.py`.
- Deliverables: `POST /api/releases` with `X-Release-Key`, CI direct-to-R2 upload (owner decision;
  signed URL or streaming edge; keep metadata/response contract; size/version/platform/filename/
  sha256/key/upsert rules); `Release`/`DownloadLink` rows; download URL generation/redirect
  metadata for `/app`/`/dl`; no orphan delete under day. `/dl/<token>/`, `/dl/<token>/<filename>`,
  `/app/latest.apk`, `/app/latest/<platform>` answer at both API hosts without address redirect;
  Obtainium link shown on new `/app` uses request host; CI upload docs point new host; photos/
  releases URLs use vChat's own API address asked.
- Depends: Core/Schema (auth X-Release-Key; DownloadLink account exists via common/D1? accounts
  common). Can start after Schema; account page uses Pages. Parallel with Blob/Push/Mls.

**Slice 10 — `Pages`: home, `/link`, account pages, static assets via common sign-in/sessions**
- Files: `app/pages_*.blood`, `app/pages_route.blood`, `app/pages_store.blood` (if session helpers),
  `worker/edge/web-static.mjs`, `worker/static/...`, `dev/check_pages.py`.
- Deliverables: `/` home, Antigen sign-in/session routes delegated to common, `/login/`/`/logout/`
  behavior, `/link` GET/POST approve/deny at **both** API hosts using common session +
  `Auth_approve` (same success/error HTML visual equality enough), session/CSRF cookies per host,
  API static assets correct types/cache; old API host GET/HEAD HTML pages redirect to new API host
  keeping path/query (`ADDRESSES.md` §1) while `/link` POST still works at both; new pages link new
  address/request host.
- **Waits for common** sign-in/sessions/CSRF/test tools; can start as soon as common is ready
  (vChat page templates/`/link` logic can be written against the common adapter earlier). Depends
  Auth/Device; parallel with Sync/Live/Push.

**Slice 11 — `AppPage`: `/app` and `/dl` pages**
- Files: `app/apppage_*.blood`, `app/apppage_route.blood`, `dev/check_apppage.py`.
- Deliverables: `/app` (old host GET redirects new host; new page Obtainium link per request host),
  `/app/latest.apk`, `/app/latest/<platform>` (normal 302 file download) and
  `/dl/<token>/`, `/dl/<token>/<filename>` (answer both hosts, no address redirect for existing
  Obtainium) using common session login and Release helpers; visual equality enough.
- Depends: Pages + Release (common sessions). Small; parallel after Pages/Release.

**Slice 12 — `Live`: SSE wiring, typing, presence (common SSE package)**
- Files: `app/live_*.blood`, `app/live_route.blood`, `app/live_store.blood`,
  `worker/edge/events.mjs` thin hook, `dev/check_live.py`.
- Deliverables: `POST /api/typing` atomic membership/3 s SQLite rate + ephemeral broadcast to other
  members' device tags, never stored/pushed; `/api/events` GET using **common SSE bridge** (Worker-
  held stream + hibernating WebSocket to Store; exact frames/headers/heartbeat 300 s; no polling;
  object eviction while stream open test); presence tags/TTL for FCM suppression; wake/delivered
  events from work/outbox hooks; 401/exact JSON on auth failure; client reconnect compatibility.
- **Starts as soon as common SSE package is ready**; depends Mls/Sync/Auth and Store socket hooks.
  Parallel with Push/Ops once common ready.

**Slice 13 — `Ops`: cron prune/work/R2 cleanup, laptop commands, nightly export**
- Files: `app/ops_*.blood`, `app/ops_route.blood`, `app/ops_store.blood`, `worker/edge/cron.mjs`,
  `dev/check_ops.py`, `dev/ops_cli.py` script.
- Deliverables: Cloudflare cron trigger → internal route → one atomic prune operation (30 days;
  counts; no partial); work_outbox dispatch/retry, push_timers alarm handlers; R2 cleanup of
  unreferenced keys >1 day only; nightly logical export via bounded SQL cursors + manifest/checksum
  to backup (outside backup target config); protected laptop command endpoint/CLI for **create
  device, approve login, revoke device, test push** (owner decided laptop commands; no admin pages);
  load route protection/disable marker.
- Depends: Schema/Device/Push/Blob/Release/Sync. Can start after schemas/prune; cron/ops after
  corresponding ops; parallel with Move/Live/Pages if separate files.

**Slice 14 — `Web`: chat.crowdersoup.com and chat.crowder.cloud static SPA on Workers**
- Files: `worker/web-static/` (static asset deployment/config + `tools/build-headers.mjs` using
  existing `web/csp.mjs`), `worker/dev/check_web_static.py`; no Blood app edits.
- Deliverables: serve **two origins** from the same Worker/static deploy (`ADDRESSES.md` §1-4):
  `chat.crowdersoup.com` old origin and `chat.crowder.cloud` new origin; assets/manifest/icons/
  `/healthz` answered at both, `/healthz` 200 text/plain `ok`; CSP/headers per origin with old build
  `connect-src 'self' https://vchat.crowdersoup.com` and new build `'self'
  https://chat-api.crowder.cloud` (no Spaces bucket); old-origin HTML entry runs a **read-only
  device probe** (IndexedDB `vchat` store `vault` key `session` fresh `used` <= 14 days + OPFS
  vChat data; no `clear`/`deleteFiles`/worker boot before deciding): if device present serve old
  app with notice about `chat.crowder.cloud` (stay); otherwise 302/307 to new origin same
  path/query; stale >14-day session treated as no device; no storage copy/handover (risk of one MLS
  device twice; see `ADDRESSES.md` §3). New origin serves new app (new API). Exact headers/CSP/
  HSTS/nosniff/referrer/COOP/CORP/Permissions-Policy/cache rules from `web/nginx.conf`/`web/csp.mjs`
  parameterised per origin, compression/404/path behavior, no localhost in production build.
  Independent; can start immediately in parallel with Core. Tests HTTP headers/body + browser-storage
  probe fixture (fake IndexedDB/OPFS records) without real browser.

**Slice 15 — `Check`: contract, ordering/crash tests, cutover verification**
- Files: `worker/dev/check_all.py`, `worker/dev/check_contract.py`, `worker/dev/check_ordering.py`
  (plus fixtures), `worker/app/check_tests.blood` if needed; no app logic duplication.
- Deliverables: tests A1-A8, B1-B3, C1-C2 first and include A9 cross-group commit/ack gap and
  Worker→object receipt retry after commit for commit/message/claim/login poll; implement and run
  `port/TESTS.md` ordering/crash/concurrency tests on local
  workerd/Miniflare (one at a time, fake FCM/OIDC, local R2, real SQLite object with eviction/
  persistence/fault injection), full HTTP contract checks via `check_contract.py`, per-slice
  checks in order; run existing CLI contract harness; cutover runbook checks. Also test at max-size
  sync/envelopes and storage limit boundaries. Address tests from `ADDRESSES.md`: every route at
  old/new hosts (HTML redirects 302/307 path+query; API/SSE/POST/OPTIONS/downloads/feeds no address
  redirect; both host links from login/start; AAAA/assetlinks both; old-origin device probe
  fresh/stale/no-device/OPFS cases no mutation; old Obtainium link still feeds/downloads; new browser
  CSP/CORS exact; old/new cookies isolated; QR host/open_link matrix).
- Depends: all implemented slices; runs after/with integration; contract harness can be prepared
  once Auth/Device/Mls exist.

### Pointing the existing contract test / vchat-cli at the new server

`vchat-cli` is URL/token driven: `--server URL --token TOKEN` or `VCHAT_SERVER`/`VCHAT_TOKEN`
(`core/crates/vchat-cli/src/main.rs:125-137`; README.md:45-49), and core uses `VCHAT_SERVER` as the
base for every API route (`core/crates/vchat-core/src/api.rs:114-145`). Against the new local Worker:

```sh
cd core && cargo build -p vchat-cli
# mint a test device via the Ops test/operator helper or local D1-free object seed, then:
VCHAT_SERVER=http://localhost:8787 VCHAT_TOKEN='vct_...' core/target/debug/vchat --state /tmp/vchat-aaron whoami
VCHAT_SERVER=http://localhost:8787 VCHAT_TOKEN='vct_...' core/target/debug/vchat --state /tmp/vchat-aaron dm AveryQuinn
```

The existing `server/tests/test_contract.py` itself uses Django `live_server`, ORM token creation,
`settings.PUBLIC_URL` and ORM assertions (`tests/test_contract.py:26-31,74-78,186-203,367-369,
457-459,498-509`), so it cannot just be URL-swapped. Put an adapted harness in
`worker/dev/check_contract.py`: same CLI command sequences/assertions, create devices through the
new Worker's protected test/operator route (or seed the local object), set `VCHAT_SERVER` to the
local Worker URL, and replace ORM assertions with HTTP checks (`/api/sync`, `/api/delivered`) or
local test-route reads. `web/e2e/run.mjs` (later on a larger machine) points `VITE_VCHAT_SERVER`,
CLI `VCHAT_SERVER` and static server at the new origins; replace `manage.py` calls with the Ops
command helper. Never modify the reference Django server/tests for hooks.

### Common-package readiness and parallelism

* **Can start immediately (before `common` lands):** Core scaffold/Store generic dispatch (stubs),
  Schema vChat tables, Auth device bearer API, Device, Mls, Sync, Push, Blob, Release, Web static,
  Ops migration/export tooling, most native tests with fake bindings/local workerd.
* **Starts as soon as `common` is ready:** Core's common adapter wiring; Move account/link load and
  mapping verification (four accounts/two no-email) + common account tables; Pages sign-in/sessions/
  CSRF/links; AppPage session login; Live SSE bridge/presence using common SSE; import verification
  for accounts; contract tests needing web sign-in; email work if used.
* Waves: 0 Core (+ Web in parallel). 1 Schema. 2 Move tooling + Auth. 3 Device, Push, Blob, Release
  (parallel after Schema/Auth); Mls after Device; Common-ready tasks (Pages, Live, account load)
  start once common lands and dependencies allow. 4 Sync, Ops prune/commands, AppPage; 5 Ops full
  cron/export, Check. No slice edits another's prefix/DO service/route chain/worker `.js`; edge
  modules/migrations preassigned; no parallel test workers/browsers/Rust on this laptop.
