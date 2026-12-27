# vChat cutover (Django/Postgres/Spaces → Blood Worker/SQLite/R2)

Tooling and details: `worker/move/README.md` and `worker/move/WAYBACK.md`.
The new app is **closed** (all public pages/APIs return `503` with
`Retry-After: 60`) until `meta.import_finalized=1` is set by `finalize`.
Move/load commands refuse once finalized; there is no force option.

## Operator setup (before the cutover window)

1. Deploy the Worker with its production secrets set:
   `SIGNING_KEY`, `FCM_SERVICE_ACCOUNT`, `RELEASE_UPLOAD_KEY`, `LOAD_KEY`,
   `CRON_KEY`, `OPS_KEY`, `SENTRY_DSN`, `SENTRY_ENVIRONMENT`,
   `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, plus the R2 binding
   (`FILES`) and the `chat-api.crowder.cloud` / `chat.crowder.cloud` routes.
   Schema migrations run inside the object on first boot (current schema 4:
   `export_snapshots`, `job_state`, `release_uploads`); a failed migration
   stops the object loudly.
2. Check the new Worker is closed and healthy:
   `GET /healthz` → `200 ok`;
   `GET /api/me` → `503` with `Retry-After: 60`;
   `POST /api/_load/status` with `x-load-key: $LOAD_KEY` → `{"finalized":false}`.
3. On the laptop (environment from `worker/move/README.md`, never committed):
   set read-only/export credentials for old Postgres and old Spaces, R2 S3
   credentials, `VCHAT_NEW_SERVER`, `LOAD_KEY` (and `PG_BIN` if `pg_dump` is
   not on PATH). `CRON_KEY` is only for `vchat-ops prune|cleanup|export`.
4. Prepare and review the mapping JSON (`issuer`, `links`, `no_link`). Every
   old account must be covered, including accounts with empty email.
5. Build the real CLI if doing a smoke test: `cd core && cargo build -p vchat-cli`
   (the one-command rehearsal finds/builds this automatically).

## Live phase (old app keeps serving users)

```sh
STATE=/var/tmp/vchat-cutover
uv run --with psycopg --with boto3 python worker/move/move.py export --state "$STATE"
uv run --with psycopg --with boto3 python worker/move/move.py copy --state "$STATE" --phase live
```

- Export is one `REPEATABLE READ READ ONLY` Postgres transaction and fails on
  unexpected missing tables/columns (`push_notice.timer_id` is the only
  expected null-filled gap).
- Live copy copies every old bucket key to new R2, computing and verifying
  SHA-256 on both sides. Both commands are resumable.

## Freeze and final switch (user impact window)

6. **Freeze old writes.** Stop old Django/API/worker writes (and/or put the
   old ingress in maintenance); old Postgres and Spaces must not change during
   steps 7–10. Record the time. Users on the old app are offline during this
   window; phones/CLI keep messages queued in their local outbox and sync
   after the switch. The new API is still closed (503), so nobody can write
   to both sides.
7. Final consistent snapshot:
   `... move.py export --state "$STATE"`
8. Final copy (only changed/new objects):
   `... move.py copy --state "$STATE" --phase final`
9. Load (repeatable batches; resume with the same command if interrupted):
   `... move.py load --state "$STATE" --mapping /secure/reviewed-mapping.json`
10. Verify against **live old DB and both buckets**:
    `... move.py verify --state "$STATE"`
    Any mismatch stops here; fix the source/destination and rerun. Do not
    finalize on failure. (A missing row, missing blob, or changed byte fails.)
11. Open the new app with explicit full verification:
    `... move.py finalize --state "$STATE"`
    This runs the complete verification again itself, calls the object's
    finalize (`/api/_load/verify` with `finalize:true`), and only then sets
    `import_finalized=1`. Check
    `... move.py status --state "$STATE"` → `{"finalized":true}` and
    `GET /api/me` → `401` (not 503).

## Measured rehearsal timings

Local rehearsal (`worker/move/rehearse.py`): 20,000 envelopes, 300 blobs, a
release/notice/waiting row, 5 real `vchat` CLI devices chatting before and
after, Postgres 17 + MinIO + Miniflare Worker + local R2 bridge.

| Step | Measured locally |
|---|---:|
| live export | 0.98 s |
| live copy (300+ objects, SHA-256 verify) | 6.42 s |
| final export (freeze window starts) | 1.08 s |
| final copy (2 changed/new, 300 skipped) | 2.01 s |
| load (including SIGKILL mid-table + resume) | 2.84 s |
| verify (old DB + old/new buckets) | 4.74 s |
| finalize (full verify again + open) | 5.76 s |
| total freeze-window steps 7–11 | ~16.4 s local |
| post-switch mixed changes | 5.54 s |
| close + back dry-run + dump + back transaction + Spaces copy + both-way verify | 12.93 s |
| chat on old Django after back | 8.57 s |
| second forward move + chat | 22.20 s |

Production adds network round trips to Postgres/Spaces/R2; budget several
times these numbers and measure the live copy separately (step 5 is outside
the freeze window).

## User impact

- Before finalize, the old app serves normally; every new public URL/API and
  web host answers `503` with `Retry-After: 60` (health and load routes work).
- During the freeze window, old writes/services are unavailable; clients keep
  queued messages locally and deliver them on first sync after opening.
  Messages waiting at cutover (undelivered envelopes, pending photos, invites)
  are preserved and delivered after finalize.
- After finalize, old device bearer tokens keep working; browser sessions are
  intentionally new (sign in once more through Antigen). Users may need to
  refresh/reopen the new app address; old browser/address behavior follows
  `port/ADDRESSES.md`.

## Aaron / operator manual actions

- Review the account/link mapping (especially empty-email/no-email accounts;
  use explicit `no_link` only when intentionally linking by hand later).
- Put production secrets and R2/Spaces/Postgres credentials only in the
  Worker/secret store and the operator's local environment; none in the repo.
- Approve and perform the freeze (stop old writes) and run steps 6–11 from the
  laptop; watch `move.py verify` output before approving `finalize`.
- After opening: do a real device smoke test (send/sync/photo, or existing
  devices' first sync), check `vchat-ops jobs`/GlitchTip for scheduled jobs,
  confirm nightly export/cleanup work, and monitor both addresses.

## Go-back point

- **Load a newer export after a load was started:** `... move.py reset --state "$STATE"`, then `export`,
  `copy --phase final` and `load` again. The object is emptied and stays closed. Refused for good once
  the move is finalized, also after `close`; there is no force option.
- **Undo a close without going back:** `... move.py reopen --state "$STATE"` clears the closed
  flag inside the object (idempotent). While closed, the object refuses every write except the
  explicit load/move/dump/verify/health/close/reopen operations; alarms, sockets, push claiming
  and media check the same flag inside the object. `test.mjs` covers held saves, upload finish,
  token/sign-in writes, push claim, media PUT/blob/release, scheduled alarm, 20-writer close under
  load and retries; `move/rehearse.py` covers close, back and reopen with the state.
- **Before finalize:** abort the move. The new app is still closed; unfreeze
  the old app and continue on old Postgres/Spaces (the move only read them).
- **After finalize:** the complete way back is built and rehearsed:
  1. `... move.py close --state "$STATE"` — public routes 503 with
     `Retry-After`, scheduled jobs and alarms/outbox/FCM push stop.
  2. Stop old Django (it must stay stopped through the back).
  3. `... move.py back --dry-run --state "$STATE"` — shows the complete plan
     and lists accounts signed up with Antigen after the move.
  4. `... move.py back --state "$STATE"` — saves `pg_dump` of old Postgres,
     replaces contents of every vChat table in one transaction, raises old
     sequences, copies new blob/release objects to Spaces without deleting
     anything there, verifies old Postgres/both buckets both ways, and only on
     success reports that old Django may start.
  5. Start old Django and smoke-test CLI/device sync. Accounts created after
     the move have restored `users_user` rows/device tokens but no old Pocket
     ID socialaccount; `back` lists them (old web login uses Pocket ID and
     cannot admit Antigen-only accounts without a manual old-server link).
- The rehearsal (`worker/move/rehearse.py`) proves 5 real devices plus a new
  device and a post-move Antigen device chat both ways on old Django after
  back, with new group, add/remove member, key update/epoch, photo, waiting
  message exactly once, spent key package, and revoked-device refusal all
  preserved; then a second forward move verifies/finalizes and they chat
  again. Full detail: `worker/move/WAYBACK.md`.
