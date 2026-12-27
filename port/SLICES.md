# vChat Blood build plan (slices)

This is a plan for the Workers port in `worker/` (not built in this phase). Each slice is independently
buildable and testable, and lists the files it owns so slices marked parallel do not edit the same
files. Paths are proposals; keep server contract behavior in `port/CONTRACT.md` and storage/schema in
`port/DATA.md` as the acceptance reference.

## Baseline: the existing Django server test suite

Run once on this laptop, following `.forgejo/workflows/server.yml:41-49` (the workflow uses
`postgres:18`; only `postgres:16-alpine` was cached locally, so the throwaway container used that
minor-version difference; no production connection, made-up data only).

```sh
# unique throwaway Postgres (workflow uses postgres:18; cached image was 16-alpine):
docker run -d --name vchat-port-test-$$ -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=vchat \
  -p 127.0.0.1:55539:5432 postgres:16-alpine
# wait for pg_isready, then from vChat-blood/server:
cd server
uv sync --locked
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55539/vchat \
  uv run python manage.py makemigrations --check --dry-run
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55539/vchat \
  uv run pytest -q -p no:xdist
# afterwards:
docker rm -f vchat-port-test-...   # removed; no container left behind
```

Result (verified): `makemigrations --check --dry-run` -> **No changes detected**;
`pytest -q` -> **83 passed, 23 skipped in 5.16s**. The 23 skips are `tests/test_contract.py` because
`VCHAT_CLI` was unset (no Rust build was run, per laptop memory constraints; no parallel workers, no
browsers). `uv` created `server/.venv/`, which is gitignored and was not committed. To run the full
contract later on a larger machine:

```sh
cd core && cargo build -p vchat-cli
cd ../server && VCHAT_CLI=$PWD/../core/target/debug/vchat uv run pytest tests/test_contract.py
```

The contract tests also run with `DATABASE_URL` set to Postgres. The reference server and all tests
remain untouched on branch `blood`; only `port/` is committed.

## Shared interface freeze (before parallel work)

Slice 0 lands a tiny shared contract that later slices import without edits:

* `worker/src/types.ts` — request/response types, auth context, error helper JSON shapes, headers.
* `worker/src/router.ts` — route registry mapping method/path to handlers; modules register in
  separate route files from slice 1 onward (only slice 0 edits `router.ts`; later slices add modules
  listed in a fixed `worker/src/routes/index.ts` that slice 0 creates with all module filenames).
* `worker/src/db.ts` — D1 helper conventions, timestamp/UUID formatting, token hash (SHA-256),
  D1 batch helpers.
* `worker/src/durable/ids.ts` — deterministic DO id naming (`group:<base64>`, `device:<uuid>`).
* `worker/wrangler.toml` — bindings names (`DB`, `BLOBS`, `GROUP_DO`, `DEVICE_DO`, optional `PUSH_DO`
  / `QUEUE`), migrations dir, cron placeholder; `worker/migrations/0001_init.sql`.
* `worker/src/routes/index.ts` — imports each slice's route module; each slice edits only its own
  module file (slice 0 creates empty stubs? Better: create files with placeholder exports in slice 0
  so no later edit to `index.ts` is needed; each slice replaces its stub file only).
* Test harness: `worker/test/helpers.ts` (auth lib, test DB reset, test DO helpers) and
  `worker/test/contract/` directory scaffold; separate files per suite.

Rule for parallel waves: no two slices edit the same file; every slice edits only its route module,
its DO module, its tests, and its own migration file (migrations numbered in advance in slice 0
stubs? or assign migration filenames to slices in order to avoid conflicts). Tests do not edit
`port/` docs.

## Slice 0 — scaffold, health, static web origin, CI

**Deliverables:** Worker skeleton with `fetch` router, request ID/logging (no secrets), D1/R2/DO
bindings declared, `GET /healthz` returning 200 `text/plain` body `ok` with no DB access (match
`server/config/asgi.py:26-29` for API host), CORS middleware port of `config/cors.py` with exact
`Origin` check/headers on `/api/` and `/_local_blobs/`, security headers/error JSON helper, static
assets worker for `chat.crowdersoup.com` serving `app/ui/build-web` with generated `_headers`
(CSP/security/cache policy from `web/nginx.conf`/`web/csp.mjs`), `/healthz` on web origin, gzip/asset
routing and 404 behavior. CI script `scripts/build-web-csp.mjs` runs at build/deploy time to compute
the CSP hash and write `_headers`.

**Files:** `worker/wrangler.toml`, `worker/src/index.ts`, `router.ts`, `types.ts`, `db.ts`,
`durable/ids.ts`, `cors.ts`, `routes/web-static.ts` (or `web/worker/` separate worker config; if
separate, both configs land in slice 0), `migrations/0001_init.sql` (D1 tables from DATA §2 minus
per-slice optional tables if needed; safer to land all D1 schema here), `_headers` generator,
`worker/test/health.test.ts`, `web-static.test.ts`.

**Tests:** health endpoints on both origins; CORS matrix from `tests/test_web.py`; static headers
match nginx/csp.mjs; 404 behavior; no auth/DB yet; deploy dry-run (`wrangler deploy --dry-run`).

**Parallel:** none (foundation); slice 0 must finish before wave 1. Static web worker can alternatively
be a separate parallel worker config after slice 0 if split into `web-worker/`, owned by one slice.

## Slice 1 — device sign-in, accounts/web tables, D1 auth

**Deliverables:** D1 users/devices/devicelogin queries, token auth `device_from_request` equivalent
(`401` JSON, idle revoke, last_seen throttle), `POST /api/login/start` (D1 insert + pending count),
`POST /api/login/poll` (D1 batch consume+create device, one-time token), `GET /api/me`,
`POST /api/devices/current/sign-out`, `GET/POST /link` (session placeholder? link needs Pocket ID
session; can implement with session cookie/D1 session table and CSRF parity as part of this slice if
sessions retained; or stub `/login`/allauth in slice 6), `POST /logout/`, `GET /login/`,
`GET /accounts/login/` redirect, `/app`? Release pages belong slice 5; split `/link` into slice 1
because it's needed for sign-in tests. Password hashing not needed for device login; admin/allauth in
slice 6.

**Files:** `worker/src/routes/devices.ts`, `worker/src/routes/accounts.ts`, `worker/src/auth.ts`,
`worker/src/session.ts` (only if sessions here; coordinate with slice 6 to avoid file conflict — give
Session/CSRF helper to slice 6 and have slice 1 depend on it? Better: slice 1 implements device-only
API + `/link` logic but slice 6 owns HTML templates/session; split: slice 1 owns `api/devices.ts` and
`/api/*`, slice 6 owns `/link` page/session. However `/link` modifies DeviceLogin via D1; slice 6 can
call shared helper in `devices-logic.ts` owned by slice 1. To keep slices separately testable, include
a system operator/test endpoint or D1 seeding for approval in slice 1 tests; slice 6 integrates actual
session UI.)
`api/devices.ts`, `device-logic.ts`, `worker/test/login.test.ts`.

**Tests:** port `tests/test_device_login.py` non-HTML tests (login start/poll/deny/expiry/token hash/
one-time/me/signout/session-not-enough/bad requests/unambiguous codes), CORS errors on `/api/*`,
expired login cleanup, idle browser behavior (`tests/test_web.py` API parts) once auth supports it.

**Parallel wave 1:** can run with Slice 2b (D1 release metadata/static web? see below) and Slice 6
(web pages/allauth/admin) if files disjoint; Slice 1 must precede MLS/blobs/push API tests.

## Slice 2 — DeviceDO foundations, user/device endpoints, keys and key packages

**Deliverables:** DeviceDO class with SQLite schema from DATA §3 (key_packages, envelope/notices
tables created now; methods stubbed for later), `POST /api/devices/current/mls` (atomic set-once),
`GET/POST /api/keypackages` (upload cap/last-resort/first flag/waiting wake outbox), `POST
/api/keypackages/claim` (per-device DO atomic pop/fallback), `GET /api/users/<handle>` (devices,
signature keys, own extras, idle revoke side effect), `POST /api/devices/<id>/approve` (fix BUGS 4),
`POST /api/devices/<id>/revoke`, `POST /api/users/<handle>/wait`; deterministic DO id helper; wake
hook interface to DeviceDO (FCM/SSE later, can record pending wake in tests). Include BUGS fixes
(claim type validation, atomic register/key packages) and exact JSON/error shapes.

**Files:** `worker/src/routes/mls-keys.ts` (or split `users-devices.ts`/`keypackages.ts`),
`worker/src/durable/device.ts`, `worker/src/device-logic.ts`, `worker/test/keys.test.ts`,
`worker/test/users.test.ts`, `worker/migrations/0002_waiting_indexes.sql` only if not in 0001.

**Depends:** Slice 0 + D1 auth from Slice 1 (token lookup helper). **Parallel:** after Slice 1, this
can run alongside Slice 5 (blobs/releases) and Slice 6 (web pages) and Slice 7 (static web) because
files disjoint; cannot share `device.ts` with Slice 4 (live/notices) and Slice 3 (envelope inbox) —
either sequence those or split `device.ts` into `device-do.ts` skeleton in Slice 2 with separate method
modules included in one class owned by Slice 2; subsequent DO slices edit separate files
`durable/device-envelopes.ts`, `durable/device-live.ts`, `durable/device-push.ts` imported by
`device.ts` (skeleton methods emit 501 until slices land). Assign only those separate files to avoid
conflicts.

**Tests:** port `tests/test_mls.py` key/user/device tests (signature key once/race, key packages
need key, claim one-time then last-resort, own device exclusion, cap 200, revoke/approve, waiting,
idle browser test), plus BUGS repros now expecting 400/404.

## Slice 3 — GroupDO, MLS delivery, sync/ack/delivered

**Deliverables:** GroupDO with schema from DATA §3, transactional create/commit/message/leave,
epoch conflict 409 exact body, membership changes, delivery record/cross-off/departed, durable
outbox/fanout to DeviceDO inbox (idempotent envelope keys), `POST /api/groups`, `POST
/api/groups/commit`, `POST /api/groups/messages`, `POST /api/groups/leave` (fix BUGS 3 validation),
`GET /api/sync` (100/page, exact fields, id > after), `POST /api/ack` (DeviceDO delete + durable
delivery ack flush), `POST /api/delivered`, DeviceDO envelope storage + `envelopes` ordering/seed from
legacy max; GroupDO<->DeviceDO RPC/outbox retries; register routes. No typing/SSE/push yet (wake
callbacks can be no-op/pending outbox).

**Files:** `worker/src/routes/groups.ts`, `sync.ts`, `worker/src/durable/group.ts`,
`worker/src/durable/device-envelopes.ts`, `worker/src/group-logic.ts`, `worker/test/groups.test.ts`,
`worker/test/delivery.test.ts`, `worker/test/sync-ack.test.ts`, optional `migrations/0002_delivery_indexes.sql`.

**Depends:** Slice 2 DeviceDO interface + Slice 1 auth. **Parallel:** can run in parallel with Slice
5 (blobs/releases), Slice 6 (web pages/allauth/admin), Slice 7 (static web) if disjoint files; not
with Slice 4 edits to GroupDO/DeviceDO live methods unless interfaces frozen and separate files
(`group-live.ts` / `device-live.ts` owned by Slice 4).

**Tests:** port `tests/test_mls.py` group/ordering/delivery tests (stale commit/epoch, messages require
current epoch, outsiders, unique groups, remove, pagination/ack, prune, delivered marks, someone
leaving, signing out/removing counts, resend, etc.) plus concurrency tests with real DO (two commits,
message during commit, ack race) and migration ID/cursor compatibility test. Core contract DM tests
(Slice 8) gate this slice.

## Slice 4 — live SSE via hibernatable DO, typing, push/FCM and delayed notices

**Deliverables:** DeviceDO hibernatable WebSocket subscriber + Worker `/api/events` SSE bridge
(exact frames, heartbeat 25s, 300s close, 401, content-type/cache headers, CORS), multi-listener
support, presence detection for FCM suppression; `POST /api/typing` with GroupDO membership/rate
limit and ephemeral fanout; `POST /api/devices/current/push`, `POST /api/push/test` (DeviceDO alarm
timer), `POST /api/notices/claim` (atomic claim), FCM sender implementing service-account JWT RS256
via WebCrypto, token cache, exact payload, unregistered clearing, error handling; wake hook from
Slice 3/2 now routes through DeviceDO (SSE or FCM). Include exact tests for FCM body/JWT mock.

**Files:** `worker/src/routes/live.ts`, `push.ts`, `worker/src/durable/device-live.ts`,
`worker/src/durable/device-push.ts`, `worker/src/durable/group-live.ts`,
`worker/src/push-jwt.ts`, `worker/src/fcm.ts`, `worker/test/events.test.ts`, `worker/test/typing.test.ts`,
`worker/test/push.test.ts`, `worker/test/fcm.test.ts`, optional `migrations/0003_push.sql` (notices in DO).

**Depends:** Slice 2/3 interfaces. **Parallel:** can run concurrently with Slice 5 and Slice 6/7 if
file ownership is kept; coordinate edits to `device.ts`/`group.ts` via separate imported modules
frozen in Slice 0. Needs Slices 2/3 landed for full wake tests, but can build SSE/typing/push unit
tests with stubs earlier only on a branch after interface freeze.

**Tests:** port `test_live_hub_wakes_open_streams`, `test_typing_*`, `test_sse_frames`, `test_push.py`
(except real timers; use DO alarm test hook + fake FCM), `test_new_envelopes_wake_the_recipient` with
mock DO; test 401 stream; FCM JWT signing mocked; no idle DO duration assertion (manual/plan check).

## Slice 5 — blobs and releases on R2, download pages

**Deliverables:** R2 adapter, shared signed URL issuer/Worker routes (or R2 S3 presign), `POST
/api/blobs` with atomic quota, `GET /api/blobs/<uuid>` (30-day check), object PUT/GET behavior exact
(300s expiry, size/content-type, no auth on signed URL), `POST /api/releases` streaming multipart
upload with X-Release-Key, sha256, filename/key rules, `Release` D1 upsert, `GET /app`, `GET
/app/latest.apk`, `GET /app/latest/<platform>`, `GET /dl/<token>/`, `GET /dl/<token>/<filename>`, HTML
templates for `/app` (exact content/links/filenames); prune D1 Blob metadata via cron; R2 lifecycle
config. Fix `/_local_blobs` only if dev mode kept (use safe R2/local binding). Note `/app` needs
session/CSRF from Slice 6; can implement route module with shared session interface and test via seeded
session/admin, or coordinate with Slice 6.

**Files:** `worker/src/routes/blobs.ts`, `releases.ts`, `worker/src/storage-r2.ts`,
`worker/src/upload.ts` (streaming multipart), `worker/src/templates/app.ts`,
`worker/test/blobs.test.ts`, `worker/test/releases.test.ts`, `worker/test/downloads.test.ts`,
optional `worker/migrations/0002_release_indexes.sql`.

**Depends:** Slice 1 auth/session interface for `/app`; can run in parallel with Slices 2/3/4/6/7
after Slice 0/1 because separate files. **Tests:** port `tests/test_blobs.py` and
`tests/test_releases.py` (including 15MiB/500MiB limits using smaller test overrides or R2 mock,
30-day expiry, expired/unknown, needs device, publish/auth/platform/desktop/Obtainium redirects/case
sensitivity); test R2 object bytes and path traversal absence; test quota concurrency (single SQL/DO).

## Slice 6 — server-rendered pages, sessions, Pocket ID allauth, admin

**Deliverables:** exact HTML/CSS/static for `/`, `/login/`, `/logout/`, `/link`, `/app` (from slice
5 integration), allauth OIDC login/callback/logout/legacy redirects/error/cancel/inactive pages,
Pocket ID discovery/PKCE/token/userinfo/id_token validation, adapter user creation/update preserving
ids/username rules, session cookie/CSRF cookie parity, `django_session` D1 backend, password hash
verification if admin retained, Django admin replacement or explicit decision route set; 65 admin
patterns parity per CONTRACT §6 (if owner chooses full admin, implement D1-backed admin routes/forms/
actions; otherwise document approved divergence). Internet access from Worker to Pocket ID and
session/CSRF signing with SECRET_KEY. Static `/static/...` assets copy (vChat logo/css/fonts/tokens)
served with correct content types/cache headers from API origin.

**Files:** `worker/src/routes/accounts-web.ts`, `allauth.ts`, `admin.ts`, `worker/src/session.ts`,
`worker/src/csrf.ts`, `worker/src/oauth.ts`, `worker/src/templates/*`, `worker/static/...`,
`worker/test/web-pages.test.ts`, `worker/test/oauth.test.ts` (mock OIDC), `worker/test/admin.test.ts`.

**Depends:** Slice 1 device login helpers for `/link`; slice 5 `/app` HTML; can run in parallel with
Slices 2/3/4/5/7 only if file ownership respected; likely last big wave after Slices 1/5 route stubs.
No live Pocket ID calls in tests; fake OIDC endpoints/signed tokens with made-up data only.

## Slice 7 — migration/backfill tooling and ops

**Deliverables:** scripts to export Postgres (read-only snapshot/copy, never production creds in
repo) to D1 SQL/DO bulk load per DATA §5 (preserve ids/tokens/key packages/envelopes/cursors/
deliveries/waiting/download tokens/sessions if chosen), copy Spaces objects to R2 with checksum/size
verification, seed DO sequences above legacy max envelope id, verification/report script (counts,
checksums, token hash sample, no plaintext logging), rollback plan; operator replacement for
`create_device`/`approve_device_login`/`send_test_push`/`prune_envelopes` (Cloudflare Access Worker
admin API or `wrangler` script); Cron Trigger wiring.

**Files:** `worker/scripts/export-postgres.py` (or SQL), `worker/scripts/copy-r2.mjs`,
`worker/scripts/verify-migration.mjs`, `worker/src/routes/ops.ts` (protected), `worker/wrangler.toml`
cron trigger (coordinate with slice 0 owner), `worker/test/migration.test.ts`.

**Depends:** schemas finalized (could start after slices 0/2/3/5 schemas). **Parallel:** independent
of slice 6 and slice 4 implementation details; coordinate wrangler/cron edits with slice 0/5. Test
with synthetic Postgres fixture containing edge cases (last-resort only, partial deliveries, old
envelope cursor, pending waits, revoked device, expired logins).

## Slice 8 — contract/e2e verification and cutover

**Deliverables:** run existing `vchat-cli` against new Worker contract; browser app e2e against new
server/static assets (when a larger machine available); load/race tests for group concurrency, SSE
idle/disconnect, FCM mocked; cutover runbook (freeze old writes, copy DB/R2, verify, switch DNS/
worker routes, smoke test, rollback).

**Files:** `worker/test/contract/` (adapt/copy of `server/tests/test_contract.py` behavior; do not
modify reference server), `port/CUTOVER.md` maybe later (not this phase), CI workflows for worker
(separate files; owner approval before deploy).

### Pointing the existing contract test / vchat-cli at a new server

`vchat-cli` is already URL/token driven: it accepts `--server URL --token TOKEN` or env
`VCHAT_SERVER`/`VCHAT_TOKEN` (`core/crates/vchat-cli/src/main.rs:125-137`; README.md:45-49).
The core `Api` uses `VCHAT_SERVER` base for every route (`core/crates/vchat-core/src/api.rs:114-145`).
To smoke-test a new Worker with unchanged CLI:

```sh
cd core && cargo build -p vchat-cli
cd ..
# create/mint a device token through the new server's operator/test command, then:
VCHAT_SERVER=https://vchat-new.example VCHAT_TOKEN='vct_...' \
  core/target/debug/vchat --state /tmp/vchat-aaron whoami
VCHAT_SERVER=... VCHAT_TOKEN=... core/target/debug/vchat --state /tmp/vchat-aaron dm AveryQuinn
```

The existing `server/tests/test_contract.py` itself is **not** purely URL-driven: it starts Django's
`live_server`, creates its `Device` rows and tokens via Django ORM (`tests/test_contract.py:26-31`),
sets `settings.PUBLIC_URL` for local blob URLs (`line 188`), and asserts `Envelope.objects`,
`Delivery.objects`, `Group.objects`, `GroupMember.objects` (lines 74-78, 367-369, 457-459, 498-509).
Pointing that pytest file at a remote Worker requires either:
1. a **thin adapter/harness** (recommended, in `worker/test/contract/`): keep the same CLI command
   sequences and assertions, but replace `Device_` token minting with a call to a test-only/new-server
   admin endpoint (or `wrangler d1 execute`/DO seed for local test) and replace ORM assertions with
   HTTP/API or a debug endpoint; set `self.server = VCHAT_SERVER` and spawn the CLI with
   `VCHAT_SERVER`/`VCHAT_TOKEN` exactly as `Device_.run` does (`lines 33-43`); or
2. temporarily monkeypatch `live_server` / `Device_` and run against a Worker staging with a test-only
   route that creates devices and reports envelope/group counts; this requires exposing test hooks
   (disable in production) and is bigger than (1). Do not change the reference Django server to add
   test hooks; copy the test behaviors into the Worker harness. `web/e2e/run.mjs` similarly uses
   `manage.py create_device`, CLI, `approve_device_login` and local nginx `http.createServer`; for
   staging, point `VITE_VCHAT_SERVER` and the CLI at the new Worker/static origin and replace those
   manage calls with the new operator/test token flow.

## Parallelism summary

* Wave 0: Slice 0 only.
* Wave 1 (after 0): Slice 1 (auth API); Slice 6 can start HTML/templates/static/allauth in parallel
  from slice 0 plus a session helper interface, but `/link` integration waits for Slice 1's helper;
  Slice 7 export scripts can start once DATA schemas are agreed.
* Wave 2 (after 1): Slices 2 (DeviceDO keys/users), 5 (blobs/releases), 6 (web/admin) can run in
  parallel with disjoint files. Slice 3 (groups/sync) needs Slice 2 DO interface; can start against
  frozen `device-envelopes.ts` interface while Slice 2 finishes keys, or start right after.
* Wave 3: Slice 3 and Slice 5 and Slice 6 can run in parallel; Slice 4 (live/typing/push) can run in
  parallel only in its own DO modules (`device-live.ts`, `device-push.ts`, `group-live.ts`) and
  route files, integrating after Slices 2/3 merge. Slice 7 migration can run parallel after schemas.
* Wave 4: Slice 8 contract/e2e/cutover, after 1–7; only one writer on wrangler/route index.
* Conflict guards: split `device.ts` and `group.ts` into a small shell owned by Slices 2/3 plus
  per-feature modules owned by Slices 4/5/6/7; never edit another slice's test files; migrations have
  preassigned filenames. Every slice must keep any subset of routes already implemented working and
  include tests that run solo (`wrangler dev`/Vitest + Miniflare or equivalent; no parallel test
  workers on this laptop).
