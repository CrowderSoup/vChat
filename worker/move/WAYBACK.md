# Going back to the old server

The server is a relay plus bookkeeping, not a holder of MLS keys. Clients hold
their own MLS state and follow the address. A complete move back is therefore
the same operation as a complete move forward in the other direction: move
**all** server state, not a merge of an old snapshot with added rows.

The way back is two explicit commands:

```sh
# 1. Close the new app again: public routes 503 + Retry-After, scheduled jobs
#    off, no alarms/outbox/FCM dispatch.
... worker/move/move.py close --state STATE

# 2. Inspect the complete plan without changing old Postgres or Spaces.
... worker/move/move.py back --dry-run --state STATE   # --missing-ok blobs/ID for each photo it names whose upload never finished

# 3. The real back (old Django must be stopped):
... worker/move/move.py back --state STATE

# To undo a close without going back (explicit, idempotent):
... worker/move/move.py reopen --state STATE
```

`reopen` clears `meta.service_closed` inside the object (`/api/_load/reopen`, in one atomic
object call); while closed, every write goes through one guard at the top of `Store.write` and the
explicit exception list is only load/move/dump/verify/health/close/reopen. Alarms, sockets, push
claiming, media operations and the media PUT guard check the same flag inside the object.

`back` does this in order:

1. Takes a fresh verified export snapshot of the current closed new object
   (`/api/_load/export` → `exports/latest.json` + FORMAT.md pieces) and reads
   every account, device, MLS row, blob/release row and sequence.
2. Saves the old PostgreSQL database with `pg_dump --format=custom` under
   `STATE/backups/old-postgres-*.dump`.
3. Replaces the contents of every vChat-owned old table in one PostgreSQL
   transaction: `devices_device`, `devices_devicelogin`, `mls_waiting`,
   `mls_keypackage`, `mls_group`, `mls_groupmember`, `mls_delivery`,
   `mls_envelope`, `blobs_blob`, `releases_release`, `releases_downloadlink`,
   `push_notice`, and `users_user`. Group epochs, memberships, pending
   envelopes, deliveries, key packages (with spent ones gone), devices/link
   state and release rows are copied exactly; old deleted envelopes are not
   resurrected.
4. Raises every old PostgreSQL sequence from the new object's sequences and
   the inserted maximum ids (`setval`), so new ids continue above everything
   on either side.
5. Copies new blob/release objects from new R2 to Spaces **without deleting
   anything there**. Existing keys are verified byte-for-byte and never
   overwritten or removed; new keys are written and read back with SHA-256.
6. Verifies both ways: old Postgres table counts/canonical SHA-256 digests and
   sequences against the new object state, every object in both buckets with
   SHA-256/size against its row (and both buckets against each other), and
   every Spaces key that existed before the back still present unchanged.
   Any mismatch fails and leaves the old server stopped. Only after this may
   the old Django server be started.

## Accounts created with Antigen after the move

Existing accounts keep their numeric ids and their old allauth Pocket ID
`socialaccount_socialaccount` rows are preserved, so they still sign in on the
old web UI. Accounts created after the move are inserted into `users_user` with
their original ids, so old-server device tokens and all rows/FKs work. They
have no old Pocket ID socialaccount; the old server uses Pocket ID
(`SOCIALACCOUNT_ONLY=True`) and cannot web-sign-in an Antigen-only account
until an operator links it there (or keeps that person on the new app).
`back --dry-run` and `back` list every `added_accounts` entry with id,
username, email and Antigen link, plus `accounts_without_old_pocketid_socialaccount`.

## Rehearsal proof

`worker/move/rehearse.py` runs the real old Django + Postgres + MinIO + real
`vchat-cli` and real local Worker:

- 5 CLI devices chatted before the forward move; a message and photo waited
  at cutover.
- After the forward move, changes included: new group, member added, member
  removed, key update, Antigen account sign-up (`newbie`), a new approved
  device, a revoked device, a post-move photo, a message waiting for an
  offline device, and spent one-time key packages.
- `close` returned public routes to 503; `back --dry-run` changed no old DB
  rows or Spaces keys and listed `newbie`; `back` wrote the dump, replaced the
  tables and sequences in one transaction, copied 1 new blob object, kept all
  302 old Spaces keys, and verified 303 objects both ways.
- Old Django then started. All 5 original devices, the new device and the
  Antigen account's device chatted in both directions on old Django; the
  waiting message arrived exactly once (a second sync saw no duplicate); the
  photo, key update/epoch, membership changes and revoked-device refusal all
  held. There were no client errors.
- A second forward move then verified/finalized and all active devices chatted
  again; the revoked device stayed refused.
