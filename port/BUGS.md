# vChat bugs

Only issues in the existing Django server (`server/`) and the web/static serving that the port must fix
or consciously preserve. `server/` was not changed. "Verified" means reproduced with a throwaway
Python/Django test client script against `config.test_settings` (SQLite) or an HTTP request; those
scripts were not committed. "Read-only" means established by reading the code and, where stated,
requires concurrency to show.

## 1. `/_local_blobs/<path:key>` can read/write arbitrary files (path escape)

* **Where**: `server/config/urls.py:17-39` (`local_blob`); route match `config/urls.py:42` uses
  Django's `<path:key>` converter.
* **What happens**: guard is `if storage.configured() or ".." in key: raise Http404`
  (`config/urls.py:27`). It does not reject a key beginning with `/`. `Path(settings.BLOB_LOCAL_DIR) /
  key` (`config/urls.py:29`) returns the absolute `key` when `key` starts with `/`. A GET of
  `/_local_blobs//etc/hostname` returned `200 application/octet-stream` with the file contents
  (`monster\n` in the reproduction); PUT writes the request body to that absolute path
  (`config/urls.py:30-33`). Any HTTP method other than PUT also returns file contents if it exists
  (`config/urls.py:34-36`); no auth.
* **Reachability**: this route is **not reachable when the bucket is configured**, which is how the
  deploy config runs: `server/config/deploy.yml:55-56` sets `BLOB_BUCKET: crowdersoup-vchat` and a
  non-empty `BLOB_ACCESS_KEY_ID` secret is required (`deploy.yml:68`), so `storage.configured()` is
  true (`server/apps/blobs/storage.py:35-36`) and line 27 raises 404 before reading `key`. It is
  reachable only when the bucket settings are absent/empty: local development, tests, or a
  misconfigured deploy (and it is used by local presigned URLs in storage.py when unconfigured).
* **How shown (verified)**: pytest/Django test script with `DJANGO_SETTINGS_MODULE=config.test_settings`,
  `Client(raise_request_exception=False)`, `call_command('migrate')`, then
  `client.get('/_local_blobs//etc/hostname')`; response 200 and body of `/etc/hostname`.
  `/_local_blobs/../../etc/hostname` was 404 only because it contains `..`.
* **Right behaviour**: treat the key as path segments relative to `BLOB_LOCAL_DIR`, resolve it
  (reject absolute paths, symlink escape, `..` after normalising; verify `resolved.is_relative_to(base.resolve())`),
  restrict methods (`PUT` and `GET`/`HEAD` only; return 405 otherwise), and make it unavailable when
  storage is configured. In Workers dev/tests, use an R2 binding or a signed test-only route; never
  serve the filesystem.

## 2. `POST /api/keypackages/claim` returns 500 for a non-string `handle`

* **Where**: `server/apps/mls/views.py:262` calls `_user(_json(request).get("handle"))`;
  `_user` at `views.py:202-204` does `(handle or "").strip()`.
* **What happens**: JSON `{"handle": 123}` (or array/object/true) raises `AttributeError: 'int' object
  has no attribute 'strip'`, returns Django HTML 500 instead of a JSON 400. The authenticated `api`
  wrapper only catches `BadRequest`; no type validation occurs. Missing `handle` becomes `""` and
  returns 404 `{"error":"not found"}` (probably acceptable but inconsistent).
* **How shown (verified)**: Django test client authenticated as a device with `keypackages` and
  `POST /api/keypackages/claim` body `{"handle":123}`: status 500, HTML body (stack trace in server log).
* **Right behaviour**: validate `handle` as a string in the request schema; missing/empty/invalid type
  -> 400 `{"error":"handle is required"}` (or at least 400, not 500). `_user` should not assume string.
  Also make sure JSON body parse errors produce 400 as `api` already does.

## 3. `POST /api/groups/leave` accepts malformed/missing `group_id` as 200 `{"status":"left"}`

* **Where**: `server/apps/mls/views.py:363-377`; unlike every other group route it does
  `group_id = _json(request).get("group_id")` and passes it straight to `_locked_group`, never calling
  `_group_id()` (defined at `views.py:331-333`).
* **What happens**: `{}` / `{"group_id": 123}` / `{"group_id": ["x"]}` all returned 200
  `{"status": "left"}` (verified on SQLite/Python 3.13/Django 6), instead of 400 for bad input (cf.
  `typing`/`create_group`/`message`/`commit` which validate base64). On a database/case where a
  non-string is rejected by Django field coercion, this can also become a 500. A valid non-member
  group id returning 200 left is intentional idempotence; malformed body is not.
* **How shown (verified)**: authenticated device POST `/api/groups/leave` with bodies `{}`,
  `{"group_id":123}`, `{"group_id":["x"]}` -> all status 200 `{"status": "left"}`.
* **Right behaviour**: `group_id = _group_id(_json(request).get("group_id"))` so missing/invalid
  base64/oversize yields 400 `{"error": ...}` via the `api` wrapper; keep idempotent 200 for a valid
  group id the device is not in (including deleted group). Ensure response body on error matches
  other MLS endpoints.

## 4. Approving a revoked sibling returns 200 "approved" and wakes it without approving anything

* **Where**: `server/apps/mls/views.py:299-312` (`approve_sibling`), especially lines 304-310.
* **What happens**: the conditional `UPDATE` filters `revoked_at__isnull=True AND approved_at__isnull=True`;
  if no row updated, the fallback check is only
  `Device.objects.filter(pk=device_id, user=request.user).exclude(pk=request.device.pk).exists()`
  (no `revoked_at` / status condition). For a revoked sibling this returns 200
  `{"status":"approved"}` and calls `_wake([device_id])` even though `approved_at` stays NULL. It also
  wakes an already-revoked device's open stream if any. Verified: created device, revoked it, called
  approve as another active device of same user -> 200 approved; `approved_at` stayed `None`,
  `revoked_at` remained set.
* **How shown (verified)**: Django test client: `sib=Device.objects.create(...); sib.revoke()`;
  `POST /api/devices/{sib.id}/approve` with active sibling token -> 200 `{"status":"approved"}`;
  refresh `sib.approved_at` is `None`; wake was scheduled.
* **Right behaviour**: if the target is revoked, return 404 `{"error":"not found"}` (or at minimum do
  not report approved/wake it); only wake when a row actually changed to approved (or is already
  approved and active, preserving idempotent repeat test `test_approving_a_sibling_marks_it`).
  Define repeat on active approved -> 200 approved (existing test expects that) and never wake revoked.

## 5. Concurrent `register_key` can overwrite a device's signature key (read-only; race)

* **Where**: `server/apps/mls/views.py:148-153`.
* **What happens**: code reads `device.signature_key`, if unset calls
  `Device.objects.filter(pk=device.pk).update(signature_key=key)`. Two concurrent authenticated
  requests from the same token with different valid keys both see NULL and both return 200; the last
  update wins. The contract comment and error text say the key is set once ("a new key is a new
  device", line 143-144; 409 line 150); clients verify all key packages against this key
  (`core/crates/vchat-core/src/client.rs:501-520`), so a silent change can make future key packages
  fail verification or break trust. Also two requests could be sent maliciously if token leaked, but
  the main issue is violating set-once under concurrency.
* **How to show (read-only; not reproduced)**: run two concurrent `POST /api/devices/current/mls`
  requests with different 65-byte `signature_key`s against Postgres (or SQLite WAL with delay in the
  read/update window); both can return 200; DB ends with one key and no 409. A deterministic test can
  patch/pause between read and update; production Postgres without pause has a narrow race.
* **Right behaviour**: single atomic SQL `UPDATE devices_device SET signature_key=? WHERE id=? AND
  signature_key IS NULL`; if 0 rows changed, read current: equal -> 200, different -> 409
  `{"error":"this device already has a different key"}`. This fits D1 single SQL directly.

## 6. Concurrent key-package uploads can exceed the 200-package cap and double-detect "first" (read-only; race)

* **Where**: `server/apps/mls/views.py:180-196`.
* **What happens**: `first = not KeyPackage.objects.filter(device=device).exists()` is outside the
  transaction, and inside the atomic block `room = max(MAX_STORED - _available(device), 0)` counts
  without locking the device row. Two concurrent uploads from the same device can both compute the
  same room and each `bulk_create` `raw[:room]`, storing up to 400 one-time packages (cap 200), and
  both can see `first=True` and run the wake/delete-waiters block (duplicate wakes; `waiters.delete()`
  idempotent but wake may fire twice). Not a plaintext leak, but cap/stock accounting and first-install
  notification semantics are wrong; same lack of lock means a claim concurrent with upload can see
  inconsistent available count.
* **How to show (read-only; not reproduced)**: two simultaneous authenticated `POST /api/keypackages`
  with 200 packages each for a new device on Postgres; inspect `KeyPackage.objects.count()` > 200, or
  capture two first-upload wakes. Test with a slow/concurrent harness; SQLite tests don't exercise it.
* **Right behaviour**: DeviceDO (or row lock) around count + insert + first flag and last-resort
  replacement; enforce cap 200 one-time and exactly one last-resort; first-upload flag set atomically
  only for the first package-bearing upload; wake/delete waiters once after commit.

## 7. `Blob` daily quota check is a read-then-insert race (read-only; race)

* **Where**: `server/apps/blobs/views.py:32-37`.
* **What happens**: `used = sum(Blob.objects.filter(uploader=..., created_at__gte=since)
  .values_list("size", flat=True))` then `Blob.objects.create(...)` without a lock/conditional insert.
  Concurrent `POST /api/blobs` requests can all pass the check and reserve more than `DAILY_BYTES`
  (500 MiB) in a day. Same pattern for `login_start` pending-count race (50 cap; lines 63-65) and
  `MAX_PENDING` not locking, though lower impact.
* **How to show (read-only; not reproduced)**: issue many concurrent `/api/blobs` requests near the
  quota boundary on Postgres; total reserved sizes exceed 500 MiB. SQLite test client sequential tests
  cannot show it.
* **Right behaviour**: single conditional INSERT in D1 (`INSERT ... SELECT ... WHERE (SELECT
  COALESCE(SUM(size),0) ...)+? <= ? RETURNING id`) or DeviceDO quota transaction; count/return 429
  when no row inserted. Keep 500 MiB rolling 24 h and per-device uploader scope (`uploader_id` may be
  null after device deletion; original filter excludes null rows).

## 8. `prune_envelopes` has no scheduler in this repository (operational gap)

* **Where**: command exists at `server/apps/mls/management/commands/prune_envelopes.py:8-25` and is
  documented in README.md:30-33; `server/Dockerfile:27` runs only `migrate` then uvicorn; no cron
  entry is in `server/config/deploy.yml` or any code under `server/`/`.forgejo/`. A repo-wide grep
  for `prune_envelopes` finds only README, command, and tests.
* **What happens (read-only; not production-verified)**: unless an external host cron/Terraform
  scheduler not present in this repo runs `manage.py prune_envelopes`, the promised "anything left
  after 30 days goes" (README.md:30-32) never happens: envelopes/deliveries and Blob DB records
  accumulate indefinitely; Blob objects still expire via Spaces lifecycle but their DB rows and old
  envelopes/deliveries do not. This is not a request-handler bug, but the port needs a definitely
  scheduled Worker cron trigger.
* **Right behaviour**: the port schedules a Worker Cron Trigger at 30 days (decided: pruning becomes a
  cron trigger; see HARD-PARTS §3 and SLICES); if an external job exists today, retire it at cutover.

## 9. `GET /api/sync` + `POST /api/ack` can skip an uncommitted lower-id envelope forever across groups

* **Where**: `server/apps/mls/views.py:351-356` (`_locked_group` locks only one group row),
  `server/apps/mls/views.py:412-420,462-474` (envelopes inserted under that lock, ids from the
  global sequence `mls_envelope.id`, `server/apps/mls/models.py:46-67`), `server/apps/mls/views.py:490-494`
  (`sync` returns `id > after` ordered by id), `server/apps/mls/views.py:521-524` (`ack` deletes
  `id <= up_to`). A device has **one** cursor for all groups (`core/crates/vchat-core/src/client.rs:1615-1635`).
* **What happens**: two groups commit/message under different row locks at the same time.
  Transaction A (group A) inserts an envelope and gets sequence id **10** but has not committed;
  transaction B (group B) inserts an envelope and gets id **11** and commits. A device syncing in
  between sees only envelope 11 (10 is uncommitted and invisible). `sync` returns 11, the device
  advances its one cursor to 11 and calls `ack {up_to: 11}`. A's envelope 10 is still invisible to
  that `ack` (`id <= 11` misses it); later A commits, so envelope 10 exists with id 10. Every future
  `GET /api/sync?after=11` filters `id__gt 11` and skips 10 forever; the next ack (`up_to >= 11`)
  deletes 10 without ever delivering it. If 10 was a **commit** for group A, the device never sees
  it, stays at the old epoch, and group A is broken for that device (later messages fail to
  decrypt/epoch mismatch). Today's per-group row lock does **not** protect global id/cursor order.
* **How shown (reproduction with two overlapping Postgres transactions, read-only until run)**:
  against Postgres with the migrated schema, open two connections with autocommit off (or two
  threads): create groups A and B with recipient devices for one device D. Txn A: `BEGIN; SELECT ...
  FROM mls_group WHERE id=A FOR UPDATE; INSERT INTO mls_envelope (...group A, recipient D...) RETURNING id`
  (call it `idA`). Txn B (different group, no lock conflict): `BEGIN; INSERT INTO mls_envelope
  (...group B, recipient D...) RETURNING id` -> `idB = idA + 1`; `COMMIT`. While A is uncommitted,
  run the real API as D: `GET /api/sync?after=0` returns only envelope `idB`; call `POST /api/ack
  {"up_to": idB}` (deletes nothing of A; records cursor `idB` locally in vchat-cli/device).
  Now `COMMIT` txn A. `GET /api/sync?after=idB` returns `[]` although envelope `idA` exists;
  `POST /api/ack {"up_to": idB}` deletes `idA` and returns `deleted: 1`; `SELECT id FROM mls_envelope`
  is empty. A commit envelope for A was lost without any error to D. (The same happens with
  `POST /api/groups/commit` and `/messages` in place of raw inserts; a real client's LOCAL cursor
  advances on sync before ack.)
* **Right behaviour**: no envelope with an id lower than another device has already seen may become
  visible after the higher id was returned/acknowledged. The one SQLite Durable Object serializes
  all group operations and allocates `mls_envelope.id` inside the same transaction as the writes, so
  a lower id cannot be allocated-but-uncommitted while a higher id commits; the port must also keep
  `ack`/sync serialized through that object. Test in `TESTS.md` (A9: cross-group interleaving with
  concurrent writes + sync/ack barrier must never skip an id; compare old Django gap in BUGS 9).
