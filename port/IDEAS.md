# vChat improvement ideas

Do not build any of these without Aaron's approval. None is required for parity.

1. **Idempotent message retries** — `POST /api/groups/messages` currently creates duplicate envelopes
   for a retried `message_id` (`server/apps/mls/views.py:461-474`; client regenerates ciphertext each
   attempt with the same message id, `core/crates/vchat-core/src/client.rs:1463-1479`). Remember the
   first envelope per `(group, message_id, sender)` or dedupe by message id in GroupDO; would need
   care for older clients and multi-device sender copies.
2. **Server-side cleanup/visibility for revoked devices** — a revoked device keeps its GroupMember
   rows and keeps receiving new (ciphertext) envelopes until another client commits removal
   (`devices/models.py:104-109`, `mls/views.py:411-416,460,574`); if it was the last device in a
   group, the group is never deleted. Batch server-side cleanup or at least stop enqueueing for
   revoked members (needs protocol thought because MLS membership/epoch is client-driven).
3. **Close/signal existing SSE streams on revoke** — revoking a device currently leaves an already-open
   `/api/events` stream subscribed up to 300 s (`mls/views.py:610-621`; no live close API). DeviceDO
   can close its WebSockets on revoke; would be a behavior improvement, not a response contract
   change.
4. **Atomic quota and rate limits** — fix the read-then-insert races for blob daily quota, pending
   device logins, and key-package cap (BUGS 6/7), and add per-IP/Cloudflare rate limits to login and
   push-test endpoints (currently only pending-login count + typing/in-process rate limits).
5. **Housekeeping cron beyond envelopes** — claim/delete expired DeviceLogin rows, claimed
   `push_notice` rows, expired/old `django_session` rows, old `django_admin_log`, old
   `account_emailconfirmation`s; add indexes on `push_notice(device_id, claimed_at)` and
   `blobs_blob(uploader_id, created_at)` (in DATA schema already proposed).
6. **Operator path for management commands** — replace `create_device`, `approve_device_login`,
   `send_test_push`, `prune_envelopes` with a Cloudflare-Access-protected Worker admin endpoint or a
   `wrangler` CLI wrapper, with audit logging and no plaintext token logging. Keep output shapes so
   `scripts/prod-manage.sh` and test docs can adapt.
7. **Streaming/queued FCM sender** — cache Google OAuth tokens in a shared DO/KV, queue FCM sends,
   dedupe collapse keys, and retry unregistered cleanup idempotently; current per-call token refresh
   and background threads are fragile at scale (`apps/push/fcm.py`).
8. **Observability in Workers** — structured request logs with request id and route name, redaction
   tests for tokens/key packages/photo URLs; Sentry Workers SDK / Logpush / Tail Workers instead of
   Python GlitchTip/Pyroscope integrations; keep `max_request_body_size: never` semantics.
9. **Stronger input schemas/central validation** — one JSON request validator for all API routes
   (fix BUGS 2/3 classes; reject unknown/malformed before DB); consistent 400 vs 404 semantics and
   JSON bodies for malformed UUID path converters where clients only see HTTP errors (core treats all
   non-2xx as Server with body).
10. **Health/readiness split** — keep `/healthz` cheap (no DB) as now; add a separate optional readiness
    probe for D1/R2/DO if operators need it, without changing `/healthz`.
11. **Direct-to-R2 uploads for large releases** — if Workers request body limits conflict with 200 MiB
    APKs, presign a PUT in `POST /api/releases` (or a second endpoint) and update CI workflow; keep
    existing multipart endpoint for compatibility until owner decides.
12. **CSP build manifest check** — generate `_headers` / CSP at build time and add a test that the
    deployed headers match `web/csp.mjs` and static asset gzip/immutability rules; avoids silent
    browser-app breakage on Workers static assets.
13. **Rate-limit `typing` across DO restarts** — if strict 3 s per device/group matters, persist
    `typing_rate` in DO SQLite (proposed) rather than memory; typing remains content-free.
14. **Admin UX replacement** — if keeping admin routes, a small Workers admin UI or Cloudflare Access
    pages for users/devices/revoke/groups/releases; do not run Django admin in a Worker.
