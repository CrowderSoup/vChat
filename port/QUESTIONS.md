# Questions for Aaron / owner decisions

1. **Django admin and staff accounts — keep all 65 `/admin/*` routes?** CONTRACT has to cover all 119
   resolver routes, and `RULES.md` says identical URLs/pages. Porting Django admin model CRUD,
   filters, actions (`DeviceAdmin.revoke`), admin log, permissions, PBKDF2 password login and CSRF
   sessions to Workers is a large, separate surface; alternatively admins could use Cloudflare Access
   + a small replacement UI, or admin could stay on an internal Django host. Which is acceptable at
   cutover? Related: keep `users_user.password` hashes and verify PBKDF2 in Workers, or make staff
   Pocket ID-only? Are existing Django sessions expected to survive (`SECRET_KEY` preserved and
   `django_session` migrated) or is one re-login acceptable?
2. **How should operators run server commands after the port?** README/test phones rely on
   `manage.py create_device`, `approve_device_login`, `send_test_push`, `prune_envelopes` and
   `scripts/prod-manage.sh`. Should the Worker expose a Cloudflare-Access-protected admin API/CLI
   with a new secret, or use `wrangler d1 execute`/DO scripts? Where should docs/scripts live?
3. **Is `prune_envelopes` scheduled somewhere outside this repo?** I found no cron/Kamal schedule in
   `vChat` (BUGS 8). If an external host cron/Terraform job runs it, the port should replace it with a
   Worker Cron Trigger; confirm the intended 30-day deletion (plan decision 9) and schedule.
4. **Cloudflare plan/limits for Durable Objects, R2 and SSE:** Confirm Workers plan/account, whether
   Durable Object SQLite + WebSocket hibernation is available/enabled, R2 bucket name/custom domain
   and storage class, and acceptable costs. In particular: does the plan accept `POST /api/releases`
   multipart bodies up to `RELEASE_MAX_BYTES = 200 MiB` (common Workers request body limits are
   lower; streaming parsing still hits request limit), and is the 300 s SSE stream + 25 s heartbeat
   within chosen plan limits? If not, is changing CI upload to direct-to-R2 allowed while keeping
   phone/desktop clients unchanged?
5. **R2 URL/CSP choice:** Do we use Worker-signed capability URLs on `https://vchat.crowdersoup.com`
   (no browser CSP change) or R2 S3 presigned URLs on a new R2 endpoint/custom domain (requires
   editing `web/csp.mjs` `connect-src` and R2 CORS, and redeploying browser assets)? Should the old
   Spaces bucket/objects remain readable during cutover, and what is the migration/verification
   procedure for existing blobs and release APKs?
6. **Revoked devices and group membership semantics:** Today the server keeps `GroupMember` rows and
   envelopes for a revoked/signed-out device; clients are expected to remove it with an MLS commit on
   their next sync. If it was the only device in a group, that group stays forever and every message
   keeps creating envelopes to the revoked device. Should the port preserve this exactly (recommended
   for old clients) or add server-side cleanup/pausing (changes observable behaviour/MLS assumptions)?
7. **Identity migration/cutover constraints:** Can we assume `vchat.crowdersoup.com` and
   `chat.crowdersoup.com` hostnames/DNS stay, same `SECRET_KEY` if sessions are preserved, same
   Pocket ID issuer/client id/secret and `PUBLIC_URL`? Preserve all user numeric ids, usernames,
   device UUIDs, token hashes, device signature keys, group ids, envelope ids/order, download link
   tokens and release blob keys? Any planned account/session resets or downtime window? Should
   `django_session`/admin/allauth DB rows migrate or be dropped?
8. **Allauth routes exactness:** Do we need byte-level parity for allauth pages (`/accounts/login/` is
   shadowed by our 302, `/accounts/logout/`, `/accounts/3rdparty/*`, OIDC login/callback/logout),
   including the currently-useless backchannel logout returning 400 because `allauth.usersessions`
   isn't installed? Or may the port keep only the web flow `/login/` → Pocket ID → `/link` and the
   listed redirects with equivalent behavior? Should `/accounts/3rdparty/...` remain or redirect?
9. **Reusing existing Tailwind/static HTML:** `server/templates` and `server/static/vendor/vsuite-theme`
   are copied from vSuite tokens (`CLAUDE.md` says don't edit copies). Are the Worker-rendered pages
   (`home`, `login`, `link`, `link_done`, `app`, allauth error/cancel) allowed to be generated from a
   build step that preserves exact HTML/CSS, or should we keep a small static template copy? Confirm
   static file hashed filenames from WhiteNoise don't need old URLs (templates generate via
   `{% static %}`) or whether cached links must remain.
10. **Test/contract harness & operator feedback:** Existing `server/tests/test_contract.py` uses
    Django `live_server` + ORM to mint tokens and assert DB state (`Envelope`, `Delivery`, `Group`);
    a Workers server can't run that file unmodified. May we add a test-only Worker endpoint/token
    seeder (disabled in production) plus an external contract runner using `VCHAT_SERVER`/`VCHAT_TOKEN`
    and `vchat-cli`, and replace management-command tests with Workers integration tests? Also confirm
    running full Rust/Playwright e2e against staging later on a larger machine (this laptop is short
    of memory; no parallel workers/Rust/browsers here).
11. **Typing rate limit / observability:** Is it acceptable that typing rate limiting resets on DO
    eviction (best effort, same as server restart) and that GlitchTip/Pyroscope may be replaced or
    dropped? Any requirement to keep Python Sentry DSN/Pyroscope endpoints?
12. **Local blob route and dev mode:** Should the new worker keep a `/_local_blobs`-like dev-only route
    for tests and local R2 emulation (without the real bug), or use MinIO/R2 local bindings only?
13. **Release retention/overwrite:** Old desktop/Android artifacts under `releases/` have no lifecycle
    changes documented; should all old releases be copied to R2 forever, or only current/latest per
    platform? Same for claimed notices/admin logs/social tokens: confirm dropping as listed in
    DATA.md "may be dropped".
14. **FCM secrets and project:** Confirm Firebase project `vchat-crowder-cloud` service account will
    be provided as a Workers secret (raw JSON or base64) and that sending FCM from Cloudflare egress
    is permitted; any change to wake payload/collapse semantics needs explicit approval.
