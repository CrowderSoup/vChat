# Questions for Aaron / owner decisions

1. **Admin routes and staff sign-in.** Keep all 65 `/admin/*` resolver routes with equivalent model
   CRUD, `DeviceAdmin.revoke`, admin log/permissions, and Django password-hash login, or replace
   admin with a small Pocket-ID/Cloudflare-Access-protected page (revoke devices, inspect groups,
   releases)? If replacing, which admin operations do you actually use? Related: can a cutover drop
   `django_admin_log`, auth permissions/groups and PBKDF2 staff verification, or must they migrate?
2. **Operator commands after the port.** `create_device`, `approve_device_login` and `send_test_push`
   (plus `scripts/prod-manage.sh`) need a replacement. Do you want a Cloudflare-Access-protected
   Worker admin endpoint with a CLI script, or `wrangler`/DO scripts run from your laptop? Who is
   allowed to call it? (Pruning is decided: cron trigger at 30 days.)
3. **Cloudflare account/plan and R2/DO setup.** Confirm the Workers plan supports Durable Objects
   with SQLite storage and WebSocket hibernation, the R2 bucket name (and whether any custom R2
   domain is wanted), and that a 300 s SSE stream with 25 s heartbeats is acceptable.
4. **R2 URL strategy and browser CSP.** Photo PUT/GET and release downloads can use Worker-signed
   URLs on `https://vchat.crowdersoup.com` (keeps the existing browser CSP connect-src; no new origin)
   or R2 S3 presigned URLs on a new R2 endpoint/custom domain (requires updating `web/csp.mjs` and
   bucket CORS). Which do you prefer? If R2 origin, what hostname?
5. **Revoked devices and group cleanup.** Preserve today's behaviour exactly (a revoked device stays
   in `GroupMember` and group envelopes until another client commits its removal; if it was the
   group's only device, the group stays), or have the server proactively clean membership/envelopes/
   groups? Proactive cleanup changes observable client/MLS assumptions, so it needs your call.
6. **Cutover sessions and disposable rows.** Must existing browser/admin `django_session` cookies and
   Pocket ID `socialaccount_socialaccount` mappings survive the cutover, or is one re-login
   acceptable? May we drop claimed `push_notice` rows, `account_emailconfirmation`,
   `socialaccount_socialtoken`, old `django_admin_log` and expired `DeviceLogin`/session rows?
7. **Allauth route parity.** Your visual-equality decision covers page appearance; which routes must
   remain beyond `/login/` -> Pocket ID -> callback and the `/link` flow? Specifically, keep
   `/accounts/logout/`, `/accounts/3rdparty/*`, provider login/logout and the legacy 301s? Note
   `/accounts/oidc/<provider>/logout/backchannel/` currently always returns 400 because
   `allauth.usersessions` is not installed; keep that or implement real backchannel logout?
8. **Observability.** Keep GlitchTip error/trace reporting and Pyroscope profiling through Cloudflare
   equivalents (Sentry Workers/logpush/Tail Workers or similar), or is Cloudflare logs/analytics
   enough? Any retention requirement for request logs (still never logging tokens, key packages,
   plaintext or signed photo URLs)?
