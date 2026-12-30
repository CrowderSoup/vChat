# vChat Blood: the hard parts with one SQLite Durable Object

Decided storage (`vSuite-blood/RULES.md` "Storage"): **one SQLite-backed Durable Object per server**,
holding every vChat relational table (and the shared `common` package tables), with bytes in R2.
No D1, no per-group or per-device objects, no outbox between objects. The object is a single
serialized SQLite writer, so one `@artery.atomic` operation can read/check/write all related rows and
global `id` allocation in one transaction. Cross-store work (R2 bytes, FCM, live sockets, cron) is
outside that transaction and is described below.

Cloudflare/Artery limits to design for (`spike-object/RESULT.md`): 10 GB per object; ~1,000 req/s
soft limit per object; `@artery.atomic` cannot wait on R2, fetch, alarms or another object; 100
bound parameters per SQL statement; 50-byte `LIKE`/`GLOB` patterns; 100 KB SQL statement, 8 MB
string/BLOB/row; 30 s CPU/request default; no SQL import into an object (protected, repeatable load
route); nightly logical export required because PITR/export does not include R2 and export cannot be
imported.

## 0. Storage and how it maps onto Artery

* Package `worker/app/*.blood` (namespace `vchat`) declares one `@derive(artery.DurableObject)
  @artery.binding("STORE") pub service Store` (binding/class naming to be finalised with the common
  package). All route SQL work is a typed `Store` operation marked `@artery.atomic`:
  reads/checks/writes/change rows together, no external calls inside.
* **Request ids and stored receipts (server-internal retry, RULES Storage):** the Worker generates
  a random request id for every request that writes and passes it to the atomic operation. In the
  same transaction the operation stores `receipts(id, answer, created_at)` with its writes; if it
  sees the same id again it returns the stored answer without redoing the work. The Worker retries
  the same id a few times when the object call fails (a deploy/restart/overload can fail after the
  work was kept); receipts older than one day are pruned. This protects only Worker→object call
  loss. A client repeating a request gets a new request id and today's client-visible behavior
  (B1/B2/B3, BUGS 9 gap). Test by failing after the object committed for commit, message, claim and
  login poll (do not auto-retry non-idempotent client calls differently; Worker retry uses the same
  id).
* One object name, e.g. `Store.named("global")`/fixed id. TheWorker's `Store` stub calls are the
  only writer; `@artery.atomic` transactions are single-threaded SQLite transactions that commit or
  roll back whole (including SQL, KV, and `sqlite_sequence` updates; a caught SQL error rolls back
  that statement).
* `init` creates tables with `CREATE TABLE IF NOT EXISTS`; `meta` holds boot/schema/import markers.
  SQLite `AUTOINCREMENT` on every exposed id keeps ids unique across restarts. We seed each table's
  `sqlite_sequence` above the maximum migrated Postgres id, especially **global** `mls_envelope.id`:
  existing clients store one `cursor = last envelope id` per device and send `after=<cursor>`, so
  envelopes must remain globally ordered and never reuse/allocate a lower id (`DATA.md` §5).
* An `@artery.atomic` operation cannot call other objects/R2/fetch/alarm; never put an `await`-ing
  binding call inside it. Work for the outside (FCM push, wakes, cleanup, email) is a row written in
  the same transaction (`work_outbox`, plus `device_events`/`notices` where relevant) and sent after
  commit by a non-atomic object operation/Worker `waitUntil`/alarm/cron. If the process stops after
  commit before dispatch, the row remains and the alarm/cron retry repairs it; duplicate wake/push is
  harmless.
* Reads for one page are one object call: `sync`, `users`, group state, deliveries. HTML, Markdown
  and image bytes are made/served in the Worker/R2, not in the object. Large sync pages are bounded
  by SQLite row/string limits (see §3, TESTS); a 100-envelope page of maximum 256 KB ciphertexts is
  ~35 MB of base64 and cannot be returned as one Artery JSON string; chunk the SQL read in bounded
  calls while keeping page semantics, or document the practical limit (test max-size data).

## 1. Message ordering, epochs, and exact atomic operations

**Ordering guarantee.** One object + SQLite serializes every accepted operation globally (stronger
than Postgres per-group locking). Global `mls_envelope.id` is assigned by `INTEGER PRIMARY KEY
AUTOINCREMENT` in the transaction's insertion order, so all devices see the same global total order
as today's Postgres `bigserial`, and all envelopes for one group are ordered exactly as their
operations were accepted. Epoch checks, membership changes and envelope inserts happen in the same
atomic operation. A second commit at an old epoch never inserts envelopes or advances sequence
numbers.

**Comparison with today's Django (`server/apps/mls/views.py`):** today's group row
`select_for_update` (`_locked_group`, lines 351-356) serializes commit/message/leave per group and
checks epoch in the same transaction, and envelopes get global Postgres sequence ids
(`views.py:412-420,462-474,490-494`). **Today has a real ordering gap across groups (BUGS 9): a
device has one cursor for all groups; two groups insert under different row locks, so a lower
uncommitted envelope id (10) can become visible after a higher committed id (11). A device syncs
11, advances cursor to 11, acks up_to=11, and 10 is never delivered (and later deleted); if 10 was
a commit that group is broken for the device.** The one-object design removes this by serializing
all writes and allocating ids in the same SQLite transaction as the writes; test A9 in TESTS.md.
Other gaps: (1) a commit response lost after commit is worse than "stuck until repair": on any
error other than 409, `vchat-core` clears its pending commit (`client.rs` `add_to_group` 604-634,
`remove_members` 906-953, `update_keys` 1505-1535, `new_group` 582-584), so the device can never
follow that group again; the sender is excluded from commit envelopes (`views.py:412-416`) and has
no epoch API. A client fix (keep pending commit, resend identical bytes, server answers 200 to the
identical commit from the same sender) is in IDEAS item 15 and needs approval. (2) A message
response lost after commit and retried with the same `message_id` is accepted again
(`views.py:461-474`): a second envelope family is inserted (Delivery reused by unique
`(group, message_id)`), so recipients process duplicate MLS data. (3) `Device.revoke` saves then
updates waiting in a separate transaction (`devices/models.py:104-109`,
`mls/delivery.py:115-119`), racing concurrent messages. The port makes revoke one atomic
transaction and removes cross-store read/commit races, while client-visible repeats stay as today
(new request id per client request).

### `POST /api/groups/messages` — one `@artery.atomic` operation

**Reads/checks:** authenticate device (token hash, revoked/idle/user active; update `last_seen_at`
at most every 5 minutes and revoke idle browsers + their departures in the same transaction when
needed); validate JSON/base64 length (`data` 1..256 KiB, `group_id` raw 1..64 bytes, `message_id`
regex `[A-Za-z0-9-]{1,64}` fullmatch, `epoch` non-negative int). Read group epoch; read sender's
`group_member`; read recipients (all device rows whose group_member references the group, excluding
sender; preserve today's inclusion of revoked devices in envelope fanout). If group missing/not
member -> answer 404 `{"error":"not found"}` with **no writes** (and no id consumed). If epoch !=
group.epoch -> answer 409 `{"error":"stale epoch","epoch":<current>}` with no writes/ids.

**Writes (same transaction):** if `message_id` present, insert-or-ignore `mls_delivery(group_id,
message_id, sender_id, waiting=JSON array of sorted distinct active other user ids, reached=0,
delivered_at=NULL, created_at)` using unique `(group_id,message_id)`; waiting excludes sender's user
and revoked devices, matching `delivery.record`. Insert one `mls_envelope` per recipient with
`group_id, kind='application', epoch, sender, data, delivery_id` (delivery id only when recipient's
user != sender's user, matching `views.py:470-471`), `created_at`; SQLite assigns each global `id`
in insertion order. Insert `work_outbox` wake row(s) for recipient devices (for live wake / FCM
dispatch after commit); no external calls. Answer 200 `{"status":"sent"}`.

**What the client sees if it repeats after losing the answer:** the token is still valid; if same
epoch/membership, it is accepted **again** and creates another set of envelopes (same Delivery record
because of unique `(group,message_id)`; today's behavior/gap). If a concurrent commit moved the
epoch, it gets 409 `{"error":"stale epoch","epoch":N+1}` and must sync/retry. If the device was
revoked/not member -> 401/404. No lost commit of the first message because envelopes/outbox were
committed atomically; its first answer may be duplicated in effect as above, which is the documented
old behavior.

### `POST /api/groups/commit` — one `@artery.atomic` operation

**Reads/checks:** authenticate caller; validate JSON/limits (`commit`, and `welcome` if `add_devices`
truthy: base64 1..256 KiB; `add_devices`/`remove_devices` lists; `epoch` non-negative int). Read group
epoch and sender membership (404 if missing/not member); epoch mismatch -> 409 `{"error":"stale
epoch","epoch":<current>}` no writes. Resolve added device ids from `devices_device` with
`revoked_at IS NULL`; invalid/unknown/duplicate mismatch -> 400 `"add_devices are device ids"` /
`"unknown device in add_devices"` no writes; invalid remove UUID -> 400 `"remove_devices are device
ids"` no writes (validate before any write).

**Writes (same transaction):** existing members = device rows with `group_member` in group: insert
`mls_envelope` kind `commit`, epoch **old**, sender, data for each existing member except sender;
insert `mls_envelope` kind `welcome`, epoch **old+1**, sender, welcome data for each added device;
insert memberships for added (`INSERT OR IGNORE`); delete memberships for removed ids (excluding
sender); for each removed user run departure update in this group's undelivered deliveries (remove
user from JSON `waiting` where they have no remaining active member device; preserve `reached` and
`delivered_at` rules); update `mls_group SET epoch=1+epoch WHERE id=? AND epoch=?` (must affect 1
row); insert `work_outbox` wake rows for members except sender + added devices. Answer 200
`{"epoch": old+1}`.

**Repeats/lost answer:** exactly one commit can be accepted at epoch N (single transaction/SQLite
serialization; second concurrent commit reads N+1 -> 409 with no writes and no ids consumed). If the
**Worker→object** call fails after commit, the Worker retries the same request id and gets the stored
200 from `receipts`; no second commit. If the **client** loses the HTTP 200 and repeats with a new
request id, it gets 409 `{"error":"stale epoch","epoch":N+1}`; today's client on a non-409 error
clears its pending commit and cannot follow the group again (BUGS/IDEAS 15). The port's internal
receipt protection does not change that client-visible repeat until the client fix is approved.
Recovery for *recipients* is complete: their commit/welcome envelopes are committed in the same
transaction and seen on sync; failed/trapped operations roll back epoch, memberships, envelopes,
deliveries, work and sequence ids.

### `POST /api/groups/leave` — one `@artery.atomic` operation

**Reads/checks:** authenticate device; validate `group_id` with the base64 validator (fix BUGS 3) ->
400 on malformed; read group + membership. If group missing or caller not member -> answer 200
`{"status":"left"}` with no writes (idempotent).

**Writes (same transaction):** delete caller's `group_member`; delete all `mls_envelope` rows for
that group and recipient=caller; run departure update for caller's user across this group's
undelivered deliveries (`waiting` removed if no active member device remains; `reached/delivered_at`
rules); if no `group_member` remains, delete the `mls_group` row and its remaining group rows
(cascade group envelopes/deliveries/members) just like `views.py:375-376`; no new envelope is created
for the caller. Answer 200 `{"status":"left"}`.

**Repeats/lost answer:** retry after lost response returns 200 `{"status":"left"}`; membership and
envelopes are already gone (second leave no-op). A concurrent commit/message serialized before leave
may add an envelope that leave deletes if it is for this device; if after leave, commit/message sees
no member (404 / no recipient) and cannot re-add envelope to the left device. A failed/trapped leave
rolls back all deletions.

### `POST /api/devices/current/sign-out` and `POST /api/devices/<uuid>/revoke` — one `@artery.atomic` operation

(Also idle browser revoke triggered during auth or `/api/users`; fold it into the same atomic auth
operation.)

**Reads/checks:** authenticate caller (for sign-out the token's device; for sibling revoke, caller
device and target device of same user excluding caller, else 404). For idle revoke, read devices and
idle thresholds.

**Writes (same transaction):** set `revoked_at=now`, `fcm_token=''` on the target device (if not
already revoked; `device.revoke` semantics); find all groups the target is a member of; for each
group where target's user has no remaining active member device, update that group's undelivered
`mls_delivery` rows removing the user from waiting per `delivery.departed`; **do not delete
`group_member` rows or existing envelopes** (owner decision: revoked devices behave exactly as
today; they stay members until a client commit removes them; future messages still enqueue envelopes
for revoked devices' membership rows as reference `views.py:411-416,460`). Insert any work/event rows
needed for presence/FCM cleanup (non-atomic after). Answer `{"status":"signed_out"}` for sign-out or
`{"status":"revoked"}` for sibling.

**Repeats/lost answer:** sign-out retry with the now-revoked token gets **401** `{"error":
"unauthorized"}` (client treats as signed out); sibling revoke retry with the still-active caller
token returns 200 `{"status":"revoked"}` (device already revoked, no second change); idle auth
retry cannot authenticate (401). The revocation/departures are atomic: no state where token is
revoked but waiting lists were not updated (fixing today's separate-signal gap). No delete of
memberships/envelopes, matching today.

### `POST /api/keypackages/claim` — one `@artery.atomic` operation

**Reads/checks:** authenticate caller; validate `handle` as string (fix BUGS 2) -> 400 if invalid;
look up active user by case-insensitive username; unknown -> 404 `{"error":"not found"}`; read active
ready devices (`revoked_at IS NULL AND signature_key IS NOT NULL`) ordered `created_at`, excluding
caller's device. If none ready or no package available for any -> 404 `{"error":"not found"}`; no
writes on that outcome (first/only package deleted only when claimed). For each target device read
lowest-id `last_resort=0` key package; if absent read `last_resort=1` package.

**Writes (same transaction):** for each target device with a one-time package, delete that exact
`mls_keypackage` row (by id) and include its bytes in the result; if using last-resort, leave it in
place and include its bytes (reusable); if neither, skip that device. (All target devices' claims in
the request are one transaction, so no partial state from failure/trap.) Answer 200
`{"key_packages":[{"device_id":..., "key_package": base64},...]}` in device `created_at` order (see
`views.py:256-282`).

**Repeats/lost answer:** one-time packages returned were deleted in the committed transaction; if
the response is lost, a retry claims the **next** one-time package (or last-resort/none), never the
same one-time package (I3). If the transaction failed/trapped/rolled back, nothing was deleted and a
retry can return the package. A one-time package can be lost if the response is lost after commit
(today's behavior; no one-time package ever handed out twice). Upload (`POST /api/keypackages`) is
also one atomic operation: validate signature key, insert up to remaining 200 cap, replace
last-resort atomically, detect first package-bearing upload + insert work row for waiter wakes;
separate post-commit step wakes/deletes `mls_waiting`? Keep `mls_waiting` deletion inside the same
object atomic upload (all tables in one object!) and only external wake work outside; if stop after
commit, work row retried; if stop before commit, no packages/waiters changed. `register_key` is one
conditional D1-like SQL update inside the object (set-once; compare existing -> 200/409).

### `POST /api/prune` (cron 30 days) — one `@artery.atomic` operation

**Reads/checks:** called only by the scheduled Worker with internal auth; compute `cutoff = now -
30 days`; read no caller user. Everything pruned is older than cutoff; pending work rows/outbox are
never pruned before delivered.

**Writes (same transaction):** delete `mls_envelope` rows `created_at < cutoff`; delete
`mls_delivery` rows `created_at < cutoff` (and clear envelope delivery references via FK SET NULL if
any remain—normally none); delete `blobs_blob` rows `created_at < cutoff`; delete `push_notice` rows
claimed older than cutoff (or old claimed/expired device logins per policy); optionally clear expired
`devices_devicelogin` rows (the app deletes older than 1 day at login start; can include). Answer
counts `{deleted_envelopes, deleted_deliveries, deleted_blobs, ...}`. **R2 objects are not deleted
inside the transaction**: R2 lifecycle deletes `blobs/` after 30 days; a separate cleanup job (alarm
or cron) lists R2 keys not named by any `blobs_blob`/`releases_release` row and older than one day
and deletes them (never anything younger than a day—RULES); release objects are never pruned.

**Repeats/lost answer:** prune is idempotent; retry deletes whatever still matches cutoff and
returns new smaller counts; a failed/trapped transaction rolls back all deletes; stopping after
commit leaves only R2 cleanup for the outside job. Deleting a Blob/Release row after R2 bytes exist
is safe; deleting before R2 bytes would be a bug (bytes written first, cleanup after). If cron's
answer is lost, next cron retries; no client-visible state affected beyond later removal.

## 2. What still happens outside the transaction

Everything below is not in the object's SQLite transaction; each has a durable marker written in the
same atomic operation wherever it matters, and a retry path.

| Outside work | Marker written atomically | What is left if it stops mid-way | Repair |
|---|---|---|---|
| Envelope wakes / FCM push (message, commit, add/approve, key upload) | `work_outbox` row(s) with recipient device id(s), kind `wake`/`delivered`/`new_device`, created_at, attempts, done_at=NULL | Object rows committed; no socket frame or FCM sent yet | After commit Worker calls non-atomic `Store.dispatch_work` (`ctx.waitUntil` + object alarm; fallback cron every minute). Dispatch checks live presence: if WebSocket/SSE subscriber for device exists, send wake frame over hibernated socket (`broadcast_tagged`/broadcast); otherwise fetch FCM v1 with data-only `{"t":"wake"}`; mark done. Failure leaves row for retry; duplicate push/wake harmless (client syncs; FCM collapsed). If Work row itself rolled back, no envelope/commit exists either. |
| Live wake stream | Presence/socket tags + `work_outbox` wake rows | If Worker/SSE disconnected or broadcast lost: no live frame; envelopes are already in `mls_envelope` | Existing clients reconnect SSE and sync; reconnect initial `wake` gets missed envelopes; Work job stays until dispatch/expiry; presence has TTL so FCM fallback eventually sends | 
| `delivered` SSE events | `mls_delivery.delivered_at` committed; ephemeral `work_outbox`/socket event optional | If sender's open stream misses event, `delivered_at` still set | Sender learns on next sync via `POST /api/delivered`; wake job can be retried; no message loss |
| Typing notices | None (ephemeral, never stored); rate row/table optional | Nothing; a lost typing event means no dots | Next typing request after 3 s sends again; no repair needed |
| FCM token registration | `devices_device.fcm_token`/`updated_at` committed in atomic op that clears old owner | If dispatch not involved, no outside; if unregistered response later clears token conditional | FCM send returns unregistered: conditionally clear token in a separate atomic update; next token registration replaces |
| Photo R2 bytes | `blobs_blob` row written **after** R2 PUT? Contract: phone `create` pre-inserts row and gives URL, then phone PUTs to R2; or Worker signed route streams PUT then writes/confirms blob. Decide order: row `blob` exists before bytes (quota), upload marker; bytes in R2 | If phone PUT fails/no bytes: row exists with no object (today's behavior); if Worker/R2 put succeeds then object row/deletion fails: orphan R2 object; if row deleted before R2 cleanup: orphan bytes | Row without object: GET returns URL -> client gets 404/“photo is gone” (same as today), 30-day prune removes row. Orphan R2 object: cleanup job deletes keys not referenced by any blob/release row and older than 1 day (RULES); R2 lifecycle deletes `blobs/` at 30 days; never delete young objects. No DB transaction spans R2. |
| Release bytes | `releases_release` row upsert after R2 bytes written (R2 first); CI direct-to-R2 upload signed by Worker | R2 object uploaded but row upsert not done/failed: orphan object; if row points to old/new blob and upload interrupted, old row remains; no partial row | Retry upload (same key/upsert idempotent); cleanup removes unreferenced release objects older than a day? Releases are retained, so cleanup only orphan unreferenced keys generated by failed upsert—use upload key with intent row or mark pending and clean old orphan after day; never delete referenced release. |
| Cron pruning / R2 cleanup / nightly export | Prune is atomic DB op; export reads via bounded cursors and writes R2 first/own file | If cron stops after DB prune before R2 cleanup: rows gone, bytes remain until cleanup/lifecycle. If export stops mid-write: partial export file must be replaced atomically (temp key then rename/marker) | Next cron retries; export writes a complete manifest/checksum marker; old export retained; R2 lifecycle handles blobs; cleanup never deletes <1 day or referenced keys. |
| Shared `common` sign-in/email/sessions | Common package tables in the same object; outbound email work row if any | Email not sent yet; session row committed | Common package's retry/alarm path; vChat uses common's email/session hooks, does not duplicate |
| Alarm scheduling | Operations cannot set alarms inside `@artery.atomic` (waiting); Worker schedules after response or periodic cron | If Worker crashes after commit before setting alarm, work row pending | Periodic cron trigger every minute scans `work_outbox undone` and calls dispatch/prune; also object access soon dispatches; client reconnect syncs. |
| Live SSE connection itself | Worker-held ReadableStream + hibernating WebSocket to Store; no row per stream needed except optional presence table with TTL | Worker/stream dies: object may keep stale socket until `on_close`/TTL; client reconnects | Reconnect resubscribes; client syncs on reconnect; presence TTL makes FCM fallback work; SSE must be proven with object evicted while stream open (`spike-object/RESULT.md` only proved polling + eviction, not WS bridge). |

## 3. Live event stream (`apps/mls/live.py` → common SSE package + one object)

Today (`server/apps/mls/live.py`, `views.py:582-621`) is in-process one-uvicorn-worker: `Listener`s
per device with `asyncio.Event`, wake coalescing, per-listener queue max 100, `typing`/`delivered`
ephemeral, heartbeat `: ping` every 25 s, stream closes after 300 s, initial `event: wake\ndata: {}`.
Existing clients unchanged: Tauri/browser reconnect and parse same SSE frames; events schema exact
`group_id`, `ids`, `handle` with compact JSON; Tauri parses bytes; browser worker SSE parser.

With one object and shared `common` SSE (do not rebuild in vChat):

* Worker authenticates `GET /api/events` via common/vChat session/token helper, then holds the SSE
  `ReadableStream` in `worker.js` (Artery cannot stream responses) and a **hibernating WebSocket**
  from Worker to the `Store` object (Artery supports `ctx.acceptWebSocket`, `on_connect/message/
  close`, `broadcast_tagged`; object may be evicted while socket stays open). No polling the object
  (RULES; spike only proved polling; tests must prove eviction while open).
* Each SSE connection WebSocket is tagged with the device id (or a socket-id ↔ device row in
  object; common SSE helper should own the socket/presence tables). Object atomic operations write
  `work_outbox` rows and/or after-commit dispatch broadcasts `wake`/`delivered`/`typing` frames to
  tagged sockets; Worker translates WebSocket frames to SSE frames and emits 25 s `: ping` itself,
  closes at 300 s. If no live socket for a device, wake work sends FCM; presence TTL (updated by
  Worker heartbeat/close) prevents stale suppression. Duplicate/spurious wake is safe.
* `typing`: `POST /api/typing` object operation checks group membership and 3 s rate per
  `(device_id, group_id)` in SQLite/table (or atomic in-memory table), then broadcasts ephemeral
  `typing` to other members' tagged sockets; never writes an envelope/notice/work for FCM; if object
  is evicted, rate state in SQLite (better than old process memory) or may reset (ask? not needed).
* `delivered`: ack operation updates `mls_delivery` atomically; after commit dispatch sends
  `delivered` to sender's devices' live sockets in the group; not stored/pushed; missed event is
  caught by `/api/delivered`.
* Hibernation/billing: DO is hibernated with no active request while sockets stay open; Worker
  streaming isn't billed wall-clock idle (verify plan limits); no polling loop (timers only Worker
  ping/close). The prototype did not prove hibernated WS bridge, only polling and eviction; this is
  a required test before relying on it (`TESTS.md`).

## 4. Threads, timers, alarms, cron, management commands

* `fcm.wake_later` daemon Timer (`push/fcm.py:97-130`) → atomic `POST /api/push/test` writes a
  `push_timers`/`notices` row and `work_outbox` due time; Worker schedules object alarm via
  non-atomic call / periodic cron; alarm operation creates Notice (title/body exact) and queues FCM
  wake work; due time checked atomically (`due_at <= now`) so alarm retries don't duplicate notice
  if row marked done in same transaction. `delay<=0` can create notice/wake work inline in request;
  response `{"scheduled_in":delay,"push":has_token}` unchanged.
* `_wake` background `threading.Thread` → work_outbox dispatch after commit/`ctx.waitUntil`/alarm;
  no threads in Worker. Recipient selection/live presence happens at dispatch from object/sockets
  data; old behavior checked `live.is_listening` after commit; new dispatch checks current sockets
  then FCM.
* `transaction.on_commit` callbacks (`_wake`, `delivery.tell`) → write work row in atomic op; run
  dispatch non-atomic after commit; crash/error leaves row retried; never before commit.
* `_typing_at` lock + global dict → SQLite `typing_rate` table in object atomic typing op (preserves
  across eviction; cleanup rows older than few seconds opportunistically).
* `live.py` in-process listeners → object hibernated WebSocket + common SSE Worker bridge (§3).
* `Device.revoke` signal → same atomic operation updates device + departures (no signal).
* `prune_envelopes` management command → Cron Trigger calls Worker internal route → object atomic
  prune (§1); no Python management commands.
* `create_device`, `approve_device_login`, `send_test_push`, `revoke` (owner decided laptop
  commands) → protected laptop CLI/Worker ops route calling object atomic operations (not admin
  pages); implement in Ops slice; no Django commands on server. Need operator auth (Cloudflare
  Access/secret) and audit-safe output; create_device prints token once like today.
* `FCM_SERVICE_ACCOUNT` base64/raw JSON env secret; JWT signing in Worker edge/patched Crypto
  (WebCrypto) with cached access token; exact v1 body/no content; unregistered cleanup atomic.
* Nightly logical export (RULES): cron operation reads object via bounded SQL cursors in chunks and
  writes a complete export (SQLite/JSON + R2 manifest) atomically to R2/backup target; PITR 30 days
  is not a backup; export cannot be imported directly (keep load route for migration, not export).
* `work_outbox` cleanup: done rows older than e.g. 7 days pruned; never prune pending work.

## 5. Photos, releases, R2 and ordering

* R2 bucket private; keys unchanged `blobs/<uuid>`, `releases/<platform>/<filename>`. Bytes written
  before any row that references them; never a row pointing to missing bytes except existing photo
  row before phone PUT (same as today). Orphan cleanup: list keys, compare to `blobs_blob` and
  `releases_release` rows/upload intent; delete only unreferenced keys older than one day (RULES);
  R2 lifecycle deletes `blobs/` after 30 days; releases retained. Photos/releases go through vChat's
  own address asked (owner decision; old `https://vchat.crowdersoup.com` and new
  `https://chat-api.crowder.cloud`; see ADDRESSES.md): Worker-signed capability URLs there
  (`edge/r2.mjs` streams PUT/GET to/from R2; `R2.serve` can stream GET); no new bucket origin/CSP
  change needed. CI may upload releases straight to R2: `POST /api/releases` authenticates
  X-Release-Key and returns/uses signed direct R2 upload; metadata row upsert in object after bytes
  exist; download routes 302 to Worker/R2 signed URL with attachment filename.
* Blob quota/insertion is one object atomic op: check rolling 24h sum, `0<size<=15MiB`, insert row;
  phone PUT to R2 outside; if PUT never happens row remains/quota consumed (same as today) and
  cleanup after 30 days. Delete/replace releases: new bytes first, object row update; old objects
  become unreferenced -> cleanup after day.
* `/_local_blobs` filesystem route removed; dev/tests use local R2 (Miniflare) per owner decision.

## 6. Load, backup and limits

* No import into object: protected load route (secret/Cloudflare Access, disabled after import) in
  repeatable atomic steps per table/batch with `meta` checkpoint/`INSERT OR IGNORE`/row-hash checks;
  see DATA §5. 100 bound params per statement: loop per-row statements or batch <=90 params; 30 s
  CPU: cap each step rows/bytes and checkpoint so retry continues.
* 8 MB string/BLOB/row and 100 KB SQL statement limits: envelope max 256 KiB okay per row; sync page
  worst-case 100×~350 KiB base64 >8 MB/Artery JSON response—chunk Worker reads/object calls within
  the page (e.g. 10 envelopes per call, same response streamed/combined) and test with max-size
  envelopes; avoid one SQL statement batch returning huge rows without cursor.
* 50-byte LIKE: no variable-length `LIKE` on sends/user search; use equality/indexed keys; case-fold
  `username` via stored fold column.
* 10 GB/1,000 rps soft limit: family-size vChat is far below, but one object serializes all chats,
  auth reads, sync and live sockets; the weakest point is this single global hot spot/availability
  and the large-sync/row-size ceiling; consider measurements before cutover.
* Nightly export own; DO PITR 30 days for accidental rollback; R2 bytes separate backup/copy.

## 7. Ordering guarantee comparison summary

Today: per-group `select_for_update` serializes one group, Postgres global sequence gives IDs;
cross-group order isn't semantic; gaps are lost commit-response stuck sender and duplicate message
retry (§1). One object: every write is one serialized SQLite transaction; global AUTOINCREMENT ids
give the same (actually stronger global) order; atomic multi-table operations remove cross-store
races; idempotency gap remains unless we add message-id dedupe/commit receipt; `init`/sequence seed
must preserve existing cursor. All ordering invariant tests are in `TESTS.md`.
