# vChat Blood: the hard parts

Everything in the Django reference that is concurrency-sensitive, process-local, timer/thread based,
or relies on Postgres/Spaces/single-uvicorn-worker behaviour. For each part: what it protects, the
exact lines, and a Workers replacement. D1 has no interactive transactions; `select_for_update` on
Postgres is the reference server's actual production protection (SQLite tests run it as a no-op).
The proposed split is:

* **Group Durable Object (GroupDO), one per MLS group id** — epoch, membership, deliveries, delivery
  waiting/reached, per-group ordered outbox, typing rate limit. Serializes all mutations of one group.
* **Device Durable Object (DeviceDO), one per device UUID** — that device's one-time/last-resort key
  packages, ordered inbox envelopes + ack state, test notices + delayed push alarm, group membership
  index, and live SSE/WebSocket subscriber sockets.
* **D1** — users/devices/tokens/signatures, login rows, waiting rows, release/download metadata,
  blob metadata, sessions/admin if kept.
* **R2** — encrypted photo blobs and release objects, same object keys.
* **Queues/Cron/`waitUntil`** — background FCM sends, pruning, delayed work where an alarm is not the
  right owner.

`server/Dockerfile:25-27` explains why the reference server is one uvicorn worker: live fanout is
in-process. In Workers every fanout/presence decision must live in the per-device/per-group DO, not in
Worker memory.

## 0. Postgres/SQLite/Workers differences and atomicity inventory

### What `transaction.atomic` / `select_for_update` protect, and replacements

| # | Reference | Protects | Workers replacement |
|---:|---|---|---|
| 1 | `devices/views.py:102-122` `login_poll` atomic + lock `DeviceLogin` | token handed out once; two polls cannot create two Devices / consume twice | Artery's stock `@derive(artery.D1)` has no batch: use one conditional `UPDATE device_logins SET status='consumed', device_id=?, issued_token_hash=? WHERE device_code_hash=? AND status='approved' AND expires_at>? RETURNING ...` with an `AFTER UPDATE` trigger inserting the Device row from OLD/NEW (vPages pattern; or an Auth Durable Object); verify exactly one UPDATE changes a row |
| 2 | `devices/views.py:160-170` `link` lock `DeviceLogin` | approve/deny cannot race each other or a poll; only one decision wins | single conditional `UPDATE devices_devicelogin SET status=?, approved_by_id=? WHERE user_code=? AND status='pending' AND expires_at>? RETURNING ...`; no lock needed |
| 3 | `devices/management/commands/approve_device_login.py:33-39` lock `DeviceLogin` | same approve operation from CLI | same conditional UPDATE (or admin/CLI calls the same endpoint) |
| 4 | `push/views.py:60-64` `claim` lock `Notice` | each test notice returned once; concurrent claims don't duplicate | DeviceDO SQLite transaction (`UPDATE/SELECT ...` inside DO) or single D1 `UPDATE push_notice SET claimed_at=? WHERE id IN (SELECT id ... ORDER BY created_at LIMIT 20) AND claimed_at IS NULL RETURNING ...` |
| 5 | `mls/views.py:266-279` `claim` lock resource `KeyPackage` | one-time key package is deleted at most once; two people inviting same device cannot get the same one-time package | DeviceDO (owner of key packages) transaction: `SELECT ... FROM key_packages WHERE last_resort=0 ORDER BY id LIMIT 1`, delete it, else last_resort; single DO serializes all claims for that device |
| 6 | `mls/views.py:351-356` `_locked_group` lock `Group` (used by `commit` 399-435, `message` 454-476, `leave` 368-377) | serializes epoch check + membership read + envelope insertion + epoch bump per group; prevents two concurrent commits from both seeing epoch N and forking; orders envelopes within a group | GroupDO: one DO per group id, transaction/`blockConcurrencyWhile`/serialized operation queue around all handlers; no split-brain; assign a monotonic `group_seq` per operation and write envelopes/outbox in same transaction |
| 7 | `mls/delivery.py:69` `acked` lock `Delivery` | concurrent acks from two devices/users cannot both update stale JSON `waiting`; delivered state + SSE tell happens once | GroupDO owns deliveries and serializes ack/departed; DeviceDO records ack outbox and calls GroupDO idempotently |
| 8 | `mls/delivery.py:86` `departed` lock `Delivery` | leave/remove/sign-out crossing off waiting cannot race acks or another departure | GroupDO owns deliveries; membership changes and departure happen in same GroupDO transaction as the commit/leave, or through an idempotent GroupDO method |
| 9 | `mls/views.py:181-196` `key_packages` atomic (no lock on device row) | delete-old-last-resort/create-new, sell waiting rows once | DeviceDO `@artery.atomic` for packages + first-upload flag/outbox; D1 `DELETE ... RETURNING` (single statement) for waiting rows/wakes; retry the outbox if it stops |
| 10 | `mls/views.py:343-347` `create_group` atomic | group lookup/insert + first member | GroupDO `create` handler: initialize state + creator membership atomically, 409 if exists; DO id uniqueness replaces DB PK race |
| 11 | `mls/views.py:520-524` `ack` atomic | delivery ack updates + delete envelopes | DeviceDO transaction deletes its envelopes and records `delivery_acks`; flush/await GroupDO ack idempotently; never delete before durable ack intent (see §4) |
| 12 | `devices/models.py:104-109` `Device.revoke` save then signal; `mls/delivery.py:115-119` signal atomic | revoke + cross-off user's waiting in every group | one D1 `UPDATE devices` with an `AFTER UPDATE` trigger inserting a `device_revoked_events` outbox row (same statement); Worker/DeviceDO drains it to GroupDOs idempotently; retry cron/alarm; see §0.5 |
| 13 | `devices/models.py:69-71` token_hash unique; etc. (all DB constraints) | uniqueness / referential integrity | preserve unique/composite/fk constraints in D1/DO schema; use single SQL statements, triggers, or DOs instead of check-then-insert (Artery has no D1 batch) |
| 14 | `blobs/views.py:32-37` daily quota sum+insert (read-then-insert, no lock) | prevents one device filling bucket | single guarded INSERT (`INSERT ... SELECT ... WHERE (SELECT sum...) + ? <= ?`) in D1, or DeviceDO quota counter + D1 insert; current code actually allows a race that can exceed quota (see BUGS/HARD parts) |
| 15 | `releases/views.py:44-54` `update_or_create` | unique (platform,version) upsert | D1 `INSERT ... ON CONFLICT(platform,version) DO UPDATE SET ...`; object write first, DB update after; handle orphan/key change |
| 16 | `mls/views.py:187-195` first-upload waiters delete + wake | waiting rows removed exactly when target's first packages arrive | DeviceDO first flag + D1 `DELETE FROM mls_waiting WHERE target_id=? RETURNING ...` conditional, then wake returned waiters; idempotent retry acceptable for wake |

Every `select_for_update` is in Postgres production only; the SQLite test DB silently makes it a
no-op (`test_mls.py` concurrency tests do not prove these paths). The port tests must either use a
real DO serialization or explicitly test concurrent requests against the new architecture.

### Postgres vs SQLite/D1 traps

* **Case-insensitive handles**: `_user()` uses `username__iexact` (`mls/views.py:202-204`),
  `create_device`/`approve_device_login` use `username__iexact`; core handles like `AveryQuinn`.
  SQLite `LIKE`/`NOCASE` folds ASCII only (and Django's SQLite `iexact` uses LIKE/LOWER); Postgres
  uses locale collation. Index a normalized fold (e.g. `username_fold`) and compare it, or use
  `lower()` consistently; test mixed-case.
* **Booleans**: Postgres `bool`; SQLite/D1 `0/1`. JSON responses must be true/false booleans.
* **JSON**: `Delivery.waiting` is a JSON array of numeric user ids; SQLite stores text and ordering
  inside JSON is explicit in Python (`sorted` set in `delivery.record`). Use `json_each`/SQLite JSON or
  parse in DO; do not compare JSON text.
* **Time zones/dates**: Django USE_TZ/UTC, Postgres timestamptz; SQLite stores naive strings. API
  renders `.isoformat()` with `+00:00` (e.g. `2026-12-27T03:15:55.904297+00:00`); preserve
  ordering/comparison and exact date format if clients parse (Rust uses serde String mostly; Android
  displays). Migrate timestamps as UTC, never local time.
* **UUIDs**: Postgres native uuid; SQLite `char(32)` hex; API uses hyphenated UUID strings. Choose one
  canonical D1 representation and convert at boundaries; preserve device UUIDs.
* **Unique with NULL**: multiple NULLs allowed in `devices_devicelogin.device_id` (OneToOne nullable)
  and nullable FKs; partial unique index for `account_emailaddress.primary`; SQLite supports both.
* **`ON DELETE` cascades**: Django schema has CASCADE for most user/device/group children and SET_NULL
  for `Envelope.sender`, `Group.created_by`, `Blob.uploader`, `DeviceLogin.device`,
  `Envelope.delivery`; enable FK enforcement and match actions. Original `Device.revoke` does not
  delete rows, so revocation does not cascade.
* **`select_for_update` in SQLite tests** is a no-op; don't port behavior based on tests passing.
* **`auto_now_add`** is app-side in Django; set timestamps explicitly in Workers consistently.
* **`BigAutoField` / envelope IDs**: clients use envelope IDs as cursors; see DATA §5. Keep IDs
  monotonic and > legacy max; don't reset to 1.

## 0.5 Cross-store invariants, exact write order and the architecture choice

D1 and the Durable Objects cannot share a transaction. In Artery/Blood, `@artery.atomic` makes an operation one SQLite transaction over that DO's local SQL/KV, **but it cannot wait**: it cannot call D1, R2, `fetch`, an alarm operation, or another Durable Object (stock Artery rules; see `DESIGN.md` "Durable Objects" and `CHANGELOG.md` 0.3). Stock Artery's D1 service also exposes only `query`, `rows` and `run` (one statement each), not `batch`. So every cross-store effect has to be a durable intent in the owner's local transaction, then an idempotent retryable step.

### Invariants

* **I1 — an epoch is accepted once.** For a group at epoch `N`, at most one commit is accepted; accepting it in the same local transaction changes `epoch` from `N` to `N+1`, mutates membership and records the durable outbox rows for all commit/welcome envelopes. Any second commit for `N` sees `N+1` and returns 409; no envelopes are written for the stale commit. Messages do not change the epoch, but are accepted only when `group.epoch == N` in the same group-local transaction.
* **I2 — every intended member device gets each envelope at least once, in group order, and no duplicate is visible to sync.** One GroupDO is the only writer of a group's ordered outbox (`seq` = group operation order). Every outbox row has a stable `envelope_key = group_id/seq/recipient/kind` (or a per-recipient operation number). The recipient DeviceDO inserts `envelopes` with `UNIQUE(envelope_key)` in one `@artery.atomic` transaction, returning the existing row/id if the key is already there. The GroupDO pumps rows in `seq` order per recipient and marks a row done only after the DeviceDO confirms; a retry of an already inserted row is a no-op and never creates a second envelope. DeviceDO assigns its own autoincrement envelope `id` in insert order, so sync sees group envelopes in GroupDO `seq` order; no gap is exposed.
* **I3 — a one-time key package is never handed out twice.** In DeviceDO's local `@artery.atomic` claim, selecting and deleting a `last_resort=0` row happen in one transaction; the deleted bytes are returned only if that transaction commits. There is no cross-object call inside the transaction. An ambiguous RPC failure may lose that package (the reference also deletes at claim time and can lose it before the caller uses it), but no retry can return the same one-time row again. Last-resort packages are intentionally reusable and never deleted by claim.

### Recommended architecture

**Recommend one GroupDO per group (the only writer of epoch, membership, deliveries and a durable outbox) plus one DeviceDO per device (the only writer of its inbox, key packages, notices, group index and live sockets).** This is the "current split" in this document and it is the simpler correct choice.

* A single GroupDO with an outbox is the right unit for all group-scoped decisions: epoch, membership, delivery waiting lists, and ordered envelope intent. Do not split epoch/delivery state across more objects or D1 tables.
* Do **not** collapse the per-device inbox, key packages, notices, SSE and FCM presence into the GroupDO. That would require sync to query every group, a global envelope-ID allocator (existing clients use one `after=<envelope id>` cursor per device), and would duplicate per-device stream/alarm state. Per-device ownership also keeps key-package claims naturally single-object.
* Plain D1 batches are **not** enough for family-size use even if they were added to Artery: stock Artery has no batch; triggers could encode some single-table transitions (vPages does this well for OAuth), but commit/leave/delivery/outbox fanout over JSON membership and multiple tables is harder to prove and test than a GroupDO's `@artery.atomic`; D1 also cannot own hibernatable WebSocket presence or per-object alarms. Use D1 for single-statement global rows/auth (with triggers where one statement must do two things) and DOs for group/device state.

### Exact write order, stop states and retries

Notation: "atomic" = one `@artery.atomic` DO operation (all local SQL commits or none); "pump" = a non-atomic GroupDO operation that reads outbox rows and calls DeviceDO stubs; "ack" = GroupDO marks an outbox row delivered. Artery cross-class DO stubs are generated automatically (`Device.*` in `Group.Live`), calls are JSON round-trips through `artery.ObjectHost`, and they wait (so never inside an atomic op). A device operation that calls another object of the same class would need `provide { Device.Stub }` + `needs { artery.ObjectHost }`; vChat's DeviceDO calls no other DeviceDO.

#### `POST /api/groups/messages`

1. Worker authenticates caller (D1 read), validates JSON/base64/limits, resolves `sender_device`, `sender_user_id`; no writes.
2. `GroupDO.message(...)` **atomic**: (a) read group row + sender membership; if missing/not member or `epoch != group.epoch`, commit no writes and return 404/409; (b) if `message_id`, insert-or-ignore the `deliveries` row (waiting = sorted active other member user ids; active mirror updated by revoke event, `reached=0, delivered_at=NULL`); (c) allocate `group_seq` by updating the group row; (d) insert one `outbox` row per recipient device (members except sender) with `kind='application'`, epoch, data, optional `delivery_message_id` only when recipient user != sender user, unique `envelope_key`; commit.
3. Worker calls `GroupDO.pump()` non-atomic (best effort, awaited normally). Pump reads `outbox WHERE done=0 ORDER BY seq`; for each row calls `DeviceDO.deliver(...)`; DeviceDO runs **atomic** insert-or-ignore into its `envelopes` by unique key (returns existing id if repeated); Pump calls `DeviceDO.wake(...)` (non-atomic; live sockets get `wake`, otherwise queue/push FCM); then `GroupDO` does one conditional `UPDATE outbox SET done=1 WHERE seq=? AND done=0`. If pump fails it schedules/does not advance; Worker may still answer 200 because the intent is durable. A cron/pump tick (or next group request/alarm) retries.
4. Stops: after step 2 = delivery + outbox durable, epoch unchanged, no device has the envelope yet; retry of pump delivers exactly once per key. After `DeviceDO.deliver` but before ack = envelope exists in DeviceDO, outbox row still pending; retry `deliver` returns existing (no duplicate), then wake/ack. After all acked = done. A client retry of the same HTTP message with same `message_id` is a new accepted message/envelopes in the reference (not deduped unless owner approves an idempotency improvement), so I2 is per accepted operation; duplicates across retries keep the old behavior.
5. Artery note: `GroupDO.message` cannot call `Device.*` or D1 inside atomic; the pump is a separate non-atomic operation after commit. Ordering per device is guaranteed because pump processes `seq` in order and does not mark/skip a failed earlier row for that recipient. A periodic cron scans GroupDOs with pending outbox (via the D1 group directory or per-group pump alarm scheduled by the Worker after step 2) to repair a crash between commit and pump.

#### `POST /api/groups/commit`

1. Worker authenticates/validates `group_id`, `epoch`, `commit`, `welcome`, `add_devices`, `remove_devices`; resolves added device ids via D1 active check (Worker read; GroupDO membership/active mirror is the written state). No writes.
2. `GroupDO.commit(...)` **atomic**: read group + sender membership + epoch; mismatch -> no writes, 404/409. Check added UUIDs against provided active device rows/duplicate set (no writes on error). Allocate one `group_seq` for the operation; insert outbox rows: kind `commit`, epoch `old`, recipients = existing member devices except sender; kind `welcome`, epoch `old+1`, recipients = added devices; insert/keep memberships for added; delete memberships for remove (excluding sender); for each removed user run `departed` locally over this group's undelivered deliveries (remove waiting if they have no active member device left); update `groups SET epoch=old+1, next_seq=... WHERE id=? AND epoch=old AND EXISTS(member sender)`; commit. Return new epoch.
3. Pump as message: deliver outbox rows in `seq` order to DeviceDO `deliver` then wake, then mark done. Stopping after 2: epoch `old+1` durable, membership changes durable, outbox durable, no recipient envelopes yet; retry pump delivers at least once/no duplicate. Stopping after some DeviceDO deliveries: other devices wait; retry hits existing keys and finishes; recipients never see operation 2 before operation 1 because pump order is per-recipient `seq`. Stopping after epoch commit and before response: the epoch was accepted exactly once; client retry at old epoch gets 409 with current epoch (reference behavior).
4. Membership events for DeviceDO's `device_groups` index (needed by revoke/`/api/delivered`) are additional rows in the same outbox (e.g. kind `member_added`/`member_removed` with unique key), or a D1 projection updated by pump; they obey the same idempotent retry. A crash never re-accepts the commit; retry repairs only fanout/projection.

#### `POST /api/groups/leave`

1. Worker authenticates/validates `group_id` **with the base64 validator** (fixes BUGS 3). No writes.
2. `GroupDO.leave(...)` **atomic**: if group missing or caller not member -> return `{"status":"left"}` with no writes. Else delete the caller's member row; run local `departed` over this group's undelivered deliveries for caller's user (if no active member device left); insert one outbox row `kind='remove_inbox'` for the leaving DeviceDO (unique key); if no members remain set `groups.empty=1` (do not delete group/outbox yet); allocate seq; commit.
3. Pump: deliver `remove_inbox` to leaving DeviceDO; `DeviceDO.remove_group` **atomic** deletes that device's `envelopes WHERE group_id=?` and its `device_groups` row (idempotent); Pump marks outbox row done; then if group `empty=1` and no undelivered outbox rows remain, a separate GroupDO cleanup deletes the group row (or cron does). Worker awaits pump before returning when possible. Stops: after 2 = membership gone, deliveries updated, group tombstoned, outbox durable; leaving device may temporarily still have old envelopes until pump; retry pump removes them; no new messages accepted from/to non-member. Stop after DeviceDO removal before GroupDO cleanup = group row remains empty/tombstoned; retry/cron deletes it; creating the same group id returns 409 until cleanup completes (random ids; harmless edge). Retrying `leave` after success returns `left` no-op because `empty`/member absent.
4. No epoch change; a concurrent commit/message in the same GroupDO is serialized before/after atomic leave; if commit wins first, leave sees current membership and removes; if leave wins first, commit gets 404 not member/welcome behavior as reference.

#### `POST /api/devices/current/sign-out`, `POST /api/devices/<id>/revoke` (and idle/admin revoke)

1. Worker/D1 single statement: `UPDATE devices SET revoked_at=?, fcm_token='' WHERE id=? AND revoked_at IS NULL ...` (sibling checks user/exclude current first or in WHERE); an `AFTER UPDATE OF revoked_at` trigger inserts one durable `device_revoked_events(device_id,user_id,created_at,done=0)` row when old was NULL and new is not (same statement, atomic in D1). Immediately the token no longer authenticates, FCM token is blank, and device status rejects idle too. If stop before this UPDATE: nothing happened; retry is normal.
2. Worker drains `device_revoked_events` (inline before responding if possible, else cron/alarm): read caller user's remaining active device ids from D1; get the device's group list from its DeviceDO `device_groups` (maintained by GroupDO membership outbox events); for each group call `GroupDO.device_departed(user_id, active_device_ids)` non-atomic wrapper around an atomic local update of that group's `deliveries WHERE delivered_at IS NULL`: remove `user_id` from `waiting` only if `active_device_ids` has no device still in that group's members; never delete membership rows or envelopes (reference keeps GroupMember until a client commits removal; a revoked device still receives future envelopes until then); call `DeviceDO.revoked(device)` if we choose to disable its sockets/presence (reference lets an already-open stream run to its 300s end; closing early is optional and changes only liveness). Mark event done only after all groups processed.
3. Stops: after 1 before drain = token revoked/FCM cleared, waiting lists still include the user; `/api/delivered` may lag; retry event (cron/next request) is idempotent. After some groups = untried groups still pending; retry repeats all, each `device_departed` is no-op if user absent from waiting. Stop after all calls before marking = repeat harmlessly. Since memberships are not deleted, a later client commit removing the device calls the same departure logic; no double effect. If a group/membership was added and its outbox event to DeviceDO not yet pumped at revoke time, the group list may miss it; repair by having GroupDO event include `revoked` reconciliation on next membership event or cron reconcile, documented in DATA (projection is eventually consistent; reference handles it synchronously via DB query).

#### `POST /api/keypackages/claim` and key-package upload

1. Worker authenticates caller via D1; resolves active ready target devices from D1 (`_ready_devices` equivalent, excluding caller device) ordered by created_at; no writes.
2. For each target device call `DeviceDO.claim()` **atomic**: select lowest-id `last_resort=0` row; if found `DELETE ... WHERE id=? RETURNING data` (same SQL/transaction) and return bytes; else select the `last_resort=1` row and return bytes without deleting; else return none. No D1/other-DO call inside atomic. Worker collects results; if none returns 404. Stops: before DO commits = no change, retry can hand same package to the (single) caller. After DO commits before Worker receives/responds = one-time row is deleted and lost to everyone (same failure mode as a lost reference claim); retry gets the next package/last-resort/none, never the deleted row. Do **not** automatically retry `DeviceDO.claim` on transport error; if idempotency of the response matters later, use a client-generated claim token stored with the result in DeviceDO, but that is not required for I3. Partial success across multiple target devices: already-claimed packages are lost if the response never arrives, remaining devices are unclaimed; retry claims new/remaining packages; no one-time row is handed out twice. Last-resort may be returned repeatedly by design.
3. `POST /api/keypackages` upload in `DeviceDO.upload()` **atomic**: count one-time room, insert up to room, replace last-resort (delete old + insert new), set local `first_ready_pending`/outbox flag if this is the device's first package-bearing upload; commit. A separate Worker/pump step handles D1 `Waiting` delete-returning + wakes own other/waiting devices; if stop after upload atomic before that step, the DeviceDO outbox flag remains and retry repairs (do not delete waiting rows inside atomic). Stops before atomic = nothing; after atomic = packages stored; retry upload not first but outbox still wakes; wake duplicates are harmless (`live` coalesces); waiting delete is idempotent.

## 1. Message ordering and epoch conflicts

**What it protects** (`mls/views.py:1-8,348-476,482-524`): Each MLS group has a single integer `epoch`
(`mls_group.epoch`, starts 0 at `create_group`, `views.py:341-348`). A commit must be submitted with
`epoch == group.epoch`; it is accepted once, then the group epoch becomes `old+1` (`views.py:403-404,
432-434`). An application message must be `epoch == group.epoch` or receives 409 with
`{"error":"stale epoch","epoch":<current>}` (both commits and messages, `views.py:403-404,458-459`).
A wrong/stale client syncs (processing the winning commit/message envelopes in ID order), discards
its pending commit and retries; the client retries up to 4 times (`core/crates/vchat-core/src/client.rs`:
`send_payload` 1463-1479, `update_keys` 1528-1536, `add_to_group` 592-630, `remove_members` 916-953).
This prevents two commits both being merged at the same epoch (a forked MLS group where later
messages fail to decrypt) and prevents an application message being accepted under a stale epoch.
Within a group all envelopes are inserted in the same transaction and ordered by `Envelope.id`
(`Meta.ordering = ["id"]`, `mls/models.py:65-67`; `sync` orders by id and pages 100, `views.py:490-494`).
`sync` returns envelopes across all groups in global ID order, so a recipient sees a commit before
later application messages in that group. `commit` creates commit envelopes for existing members with
the **old** epoch and welcome envelopes for added devices with **new** epoch (`views.py:412-420`);
`Group.epoch` is bumped in the same transaction. `leave` deletes only that device's membership and its
envelopes, and deletes the group (cascading) when no members remain (`views.py:368-376`); other clients
are told via the encrypted `chat.leave` MLS message and remove the device via their own commit.

**What can break if wrong**:

* Losing/repeating/reordering an envelope for a group can leave one device at epoch N and others at
  N+1; its next message/commit is 409 forever until repair; two commits accepted at N fork keys.
* Migrating envelope IDs downward breaks existing local cursors (`core` stores `cursor` in
  `vchat_meta`); see DATA §5.
* `Envelope.bulk_create` ordering and `id` assignment: Postgres assigns sequential ids; in DO fanout
  the GroupDO must own a monotonic group sequence (`group_seq`) and write outbox rows in order;
  DeviceDO assigns envelope ids in receipt order. Two creators (e.g. message and leave) in the same
  group are serialized by GroupDO. Across different groups order is independent; the device sync id
  can interleave arbitrarily.
* `commit` validates `add_devices` as active devices and rejects unknown/revoked (`views.py:405-410`);
  `remove` errors on invalid UUIDs (`views.py:423-431`). It does **not** reject adding an existing
  member; preserve or fix only with owner approval (behavior compatible with old clients? clients
  don't sent existing device adds).
* `message` rejects epoch mismatch before creating envelopes and does not change epoch. Message
  `message_id` validation uses fullmatch `[A-Za-z0-9-]{1,64}` (`views.py:39,450-452`); note trailing
  newline test.

**Workers replacement**:

* **GroupDO per group** is the serialization point. Every mutation (`create`, `commit`, `message`,
  `leave`, `departed`, `ack`) is an `@artery.atomic` operation (local SQLite only, no waits) doing
  epoch check + membership + delivery + outbox insert in one transaction; it never awaits another
  object. Fanout is a separate non-atomic pump that reads committed outbox rows in `seq` order and
  calls DeviceDO stubs; an atomic mutation can run between pump awaits, which is safe because outbox
  rows are appended with larger seq and pump marks rows conditionally by seq. The group mutation
  itself is atomic; no `blockConcurrencyWhile`/JS mutex is needed inside Blood.
* For every accepted operation, write **outbox rows** (or call DeviceDOs synchronously) before
  returning. DeviceDO insert must be idempotent by `envelope_key = group_id + group_seq + recipient +
  kind` (or unique `(group_id, group_seq, recipient)`), so retries on timeout never duplicate an MLS
  message. GroupDO marks outbox row delivered after acknowledgement; retry with alarm/Queue. If a
  DeviceDO is temporarily unavailable, returning success after durable outbox intent is safe only if
  a prompt retry pump exists; otherwise wait for all fanout inserts before returning (like the
  reference transaction). Keep the epoch bump and outbox in the same local transaction so a crash
  cannot lose envelopes after epoch moved.
* Order of envelopes: for each recipient, write envelopes in GroupDO `seq` order (one pump in order);
  DeviceDO assigns its `id` with AUTOINCREMENT. If synchronous concurrent RPCs could arrive out of
  order, DeviceDO should sort/reject lower `group_seq` or GroupDO must fan out sequentially; test with
  concurrent messages/commits.
* Return shapes are fixed: commit 200 `{"epoch": old+1}`, message 200 `{"status":"sent"}`, stale 409
  with current epoch, missing/not-member 404, bad input 400. Do not return 409 for malformed input.
* `leave` must lock/serialize via GroupDO too, and it must validate `group_id` as base64 (`_group_id`)
  in the new port (fixes BUGS.md). Deleting a last-member group should mark DO storage deleted/tombstone
  and reject future creates/commits as the reference does; if DO is deleted, create can reuse id only
  as original allows after group deletion (group ids random, collision virtually only malicious).
* `add_waiting`: a target's first device registration wakes waiters; keep waiting table in D1 and
  use atomic delete/returning or a per-user DO; see §3/§6.

## 2. One-time key packages (`mls_keypackage`, `apps/mls/views.py:14-25,160-196,256-282`)

**What it protects**: A device uploads one last-resort KeyPackage plus one-time packages when it first
opens (`Client::register`, `core/.../client.rs:408-420`: 1 last-resort + 20 one-time, then tops up when
available < 5 with batches of 20, `client.rs:422-432`). Anyone starting a chat/adding a device claims
one package per target device via `POST /api/keypackages/claim`; the server assigns the key package to
one commit. One-time packages MUST be used at most once: two claims receiving the same one-time
KeyPackage could add the same leaf key twice or leak/duplicate a key package, breaking MLS key
schedule/security. The last-resort package is explicitly reusable when no one-time package remains
(`views.py:274-278`, test `test_claim_hands_out_one_time_packages_then_the_last_resort`). Packages are
deleted at claim time (`views.py:269-273`), even if the caller never sends the resulting commit (a
lost one-time package is acceptable; reuse is not). `register_key` (`views.py:138-153`) sets the
device signature key once; clients verify every KeyPackage's credential identity `handle/device_id`
and signature key against `/api/users/<handle>` (`client.rs:501-520`), so signature_key must never
change for a device id (`views.py:149-150`). Upload caps: 100 packages/request, 16 KiB each, 200 stored
one-time, one last-resort (`views.py:40-50,174-186`). `GET /api/keypackages` counts one-time only.
The first upload also means "new device is ready": wakes own other devices and waiters, deletes
`Waiting` rows (`views.py:180-195`).

**Concurrency defect in reference**: `_available()` count and `first = not KeyPackage.objects.filter(...)`
are computed outside the transaction/lock (`views.py:180-186`), so concurrent uploads can both see room
and exceed 200, or both treat an upload as first and double-wake/delete waiters. `register_key` does
read-then-update without a conditional `WHERE signature_key IS NULL` (`views.py:148-152`), so two
concurrent registrations with different keys can both return 200 and last write wins. `claim` uses
`select_for_update().filter(...).order_by("id").first()` (`views.py:268-273`); under Postgres READ
COMMITTED two concurrent claims can contend on the same first row, and the loser may see the row
deleted and fall through to last-resort even if other one-time packages exist (verify with a
concurrent Postgres test before relying on either current behavior); the port should implement the
atomic pop directly.

**Workers replacement**:

* Move all `mls_keypackage` rows for a device into that device's **DeviceDO** table `key_packages`.
  `claim`: resolve handle → active ready devices via D1; for each target device call
  `env.DEVICE_DO.idFromName(deviceId).fetch('/claim-key-package')`; inside the DO transaction:
  1. select lowest-id one-time row (`last_resort=0 ORDER BY id LIMIT 1`);
  2. if found, delete that exact row and return bytes;
  3. else select the single `last_resort=1` row and return bytes without deleting;
  4. else return `{none:true}` (caller skips device; if no devices yielded packages → 404 `not found`).
  One DO is single-threaded, so one-time deletion is mutually exclusive without SQL locks; retries are
  idempotent from the caller's perspective only in the sense a claimed package is consumed (lost on
  crash is same as original claim transaction committing before commit).
* `upload`: DeviceDO transaction checks count of one-time rows, inserts up to remaining room in input
  order, replaces last-resort (delete old + insert new atomically), and atomically checks whether this
  is first upload (e.g. meta `had_key_package`/existing count before insert, but only set when upload
  contains at least one package; decide exact behavior compatible with original). Only if first,
  delete `Waiting(target=user)` rows (D1 `DELETE ... RETURNING` or select+delete) and trigger wakes to
  own other devices and waiters' devices after transaction. Response `{"available": count}`. Preserve
  migrated package IDs/order for packages not yet claimed (at least order by created_at/id; ids are
  internal and not exposed, only ordering matters; preserve bytes).
* `register_key`: D1 atomic `UPDATE devices_device SET signature_key=? WHERE id=? AND signature_key IS NULL`;
  if changed=1 -> 200 ok; else read current: equal -> 200, different -> 409 with exact error
  `"this device already has a different key"`. This fixes the race without a DO.
* `claim` handle validation: require string (fix BUGS.md); missing/non-string -> 400 via `api` wrapper
  instead of 500. Keep exact 404 `{"error":"not found"}` when no user or no packages claimed.
* Validate signature key length 65 and first byte 0x04 only (original does not verify the point is on
  P-256; preserving behavior is fine; a cryptographic check would change acceptance of malformed
  points—ask if needed).
* Never log key package bytes; they are encrypted/published key material but still not needed in logs.

## 3. Delivery acknowledgement and pruning (`mls/delivery.py`, `mls/views.py:482-548`, `prune_envelopes`)

**What it protects**:

* `Delivery` records per message `/api/groups/messages` when `message_id` is supplied (optional for
  older clients): waiting = sorted distinct user ids of active **other** users in the recipient list;
  sender's own other devices don't count (`delivery.py:20-32`, `views.py:460-472`). There are no read
  receipts; a `✓✓` means at least one device of every other person acknowledged the envelope, or
  everyone left after it reached someone (`reached` true). If nobody got it, leaving doesn't turn it
  into delivered (`delivery.py:35-53`). A resend with same `message_id` reuses the Delivery if same
  sender; another sender cannot take it over (`delivery.py:27-32`).
* `POST /api/ack {up_to}` (`views.py:513-524`): inside a transaction, `deliveries.acked(device, up_to)`
  finds deliveries linked to this device's envelopes with id <= up_to, locks each undelivered Delivery
  (`delivery.py:56-70`), removes this device's `user_id` from `waiting`, sets `reached=True`, and if
  waiting becomes empty sets `delivered_at=now`; bulk updates; `tell(done)` schedules after commit an
  SSE `delivered` event to the sender's devices that are in the group and not revoked (`delivery.py:90-112`).
  Then deletes all envelopes for this device with id <= up_to and returns `{"deleted": n}`.
* `departed(user_id, group_ids)` (`delivery.py:73-87`) is called when a device leaves, is removed by a
  commit, or is revoked via signal: if the user has no active (revoked_at null) `GroupMember` left in
  a group, remove that user from `waiting` with `reached=False` (so a channel doesn't stick at one
  check; a message nobody got stays undelivered). `Device.revoke` signal connection is
  `mls/apps.py:8-12`; the signal handler runs atomic `departed` (`delivery.py:115-119`).
* `POST /api/delivered {ids}` (`views.py:527-548`): sender's devices query delivered messages sent by
  their user and in groups where this device is currently a member; `delivered_at IS NOT NULL`,
  sorted unique. Used to catch up after app was closed; client asks up to 500 recent outgoing
  undelivered messages (`client.rs:1543-1585`) and clears delivered flags via SSE (`mark_delivered`).
* **Pruning**: plan decision 9: message envelopes deleted once every device has acked, and after 30 days
  regardless (`prune_envelopes.py:8-25`). `prune_envelopes` deletes `Envelope.created_at < now-30d`,
  `Delivery.created_at < now-30d`, `Blob.created_at < now-30d` (objects bucket lifecycle separately).
  Delivery records outlive envelopes (so sender devices can ask later up to the 30-day client window).
  Losing a Delivery waiting/reached record early can lose ✓✓; losing delivered record hides ✓✓ for
  clients asking after migration; pruning an unacked envelope before a device syncs loses a message
  (intentional after 30 days, but never early).

**Workers replacement**:

* GroupDO owns `deliveries` (`message_id` unique per group, `waiting`, `reached`, `delivered_at`,
  `created_at`). `message` in GroupDO writes delivery record and outbox envelopes atomically (delivery
  link stored per envelope `delivery_message_id` only for recipients whose user != sender).
* `POST /api/ack`: DeviceDO owns envelopes; use a durable two-phase-safe sequence:
  1. In a DeviceDO transaction, collect distinct `(group_id, delivery_message_id)` for envelopes
     `id <= up_to` where `delivery_message_id IS NOT NULL`, insert them into `delivery_acks`
     (unique per group+message), and delete the envelopes; return deleted count after commit. Do not
     just lose the ack if a later GroupDO call fails.
  2. Flush `delivery_acks` to each GroupDO's `acked` method (idempotent: remove user id from waiting,
     set reached/delivered only if present; return whether just delivered). Await the flush before
     responding when possible (matching reference where delivery state updates before response), and
     retry failed entries via DO alarm/Queue with idempotency; on success delete outbox row. If the
     worker crashes after local delete, retry delivers the same ✓✓ later (no loss). Cross-off uses
     the user id from the device row/D1; pass it.
  3. GroupDO on crossing off last waiting sets delivered_at and sends `delivered` SSE to sender's
     devices in group (excluding revoked) via their DeviceDOs, and does not push; if sender's closed
     apps catch up via `/api/delivered`.
* `POST /api/delivered`: needs current membership. Maintain `device_groups` in DeviceDO (updated
  idempotently when membership changes in GroupDO) or a small D1 membership index. For each group in
  device's set, call GroupDO `delivered(ids, sender_user_id)` (or query a write-through D1 index
  `delivered_marks` updated by GroupDO; eventual read is riskier). Return union sorted. Preserve
  filtering by sender user and group membership; a signed-out sibling's chats not visible.
* `departed`: GroupDO knows members and D1 knows active devices for each user; on commit remove/leave/
  device revoke, compute whether user still has any non-revoked member device in that group. Do not
  simply check current request's device. For `Device.revoke`, the DeviceDO knows its `device_groups`
  and calls each GroupDO `deviceDeparted`; idempotent so retry is safe. Keep membership rows in GroupDO
  even after revoke until a client commits removal (reference behavior); exclude revoked devices from
  `waiting` at `record` time (`delivery.py:24`). A last device signed out leaves group member row and
  group alive until a client commits; ask owner if the port should clean up (QUESTIONS).
* **Pruning**: replace `manage.py prune_envelopes` with a **Cloudflare Cron Trigger** scheduled
  worker. It must:
  * D1: delete `blobs_blob` rows older than 30 days, delete old `push_notice`/expired logins/sessions
    if included; list groups/devices for DO sweep.
  * GroupDO: delete Deliveries/outbox older than 30 days (outbox should be empty/delivered; never
    drop outbox pending entries—retry instead); keep group state/members even idle.
  * DeviceDO: delete Envelopes older than 30 days (and linked delivery metadata rows); prune
    `delivery_acks` only after delivered; daily/at-least-hourly alarm or cron fan-out to each device
    via Queue/DO calls. A device that has been offline >30 days lost its envelopes by design (clients
    repair).
  * R2 lifecycle handles `blobs/` deletion at 30 days; cron removes D1 metadata. Do not delete
    `releases/`.
  * The reference repo has no scheduler file for `prune_envelopes` (only the command exists); see
    QUESTIONS.md — the new Worker should schedule it regardless (cron trigger) and document that
    assumption.
* Test exact ack idempotency (double ack, concurrent acks of same message by two devices of one user,
  leaving before ack, removal, device revoke, 30-day cutoff, message resend).

## 4. Live event stream (`server/apps/mls/live.py`, `server/apps/mls/views.py:582-621`)

**What it protects**: Instant delivery to apps on screen without FCM. One process (single uvicorn
worker, `server/Dockerfile:25-27`) holds `_listeners: dict[device_id, set[Listener]]`. Each open
`GET /api/events` request gets a `Listener` with an `asyncio.Event`, a coalesced `wake: bool`, and a
queue of `(name, data)` events max 100 (`live.py:17-42`). `notify(device_ids)` sets `wake=True` and
wakes loops; `send(device_ids, name, data)` appends `(name, data)` if `< MAX_QUEUED` and wakes;
`is_listening`/`listening` let `_wake()` decide not to send FCM to open apps (`views.py:106-132`).
Open stream source (`views.py:586-608`): subscribe, immediately yield `event: wake\ndata: {}\n\n` (so
client syncs anything that arrived between check and subscribe), loop until 300 s:
  * `await asyncio.wait_for(event.wait(), heartbeat=25)`; on timeout yield `: ping\n\n`.
  * on event: clear, `take()` -> `(wake, queued)`; yield queued frames in arrival order then wake if
    set.
  * finally unsubscribe.
Events never stored: if no open stream a device misses `typing` forever and learns `delivered` on
next `/api/delivered`; `wake` is not queued for closed devices because they get FCM (or sync on open).
Only open streams receive `typing` and `delivered`. Devices with open streams are skipped for FCM
(`_wake`, `views.py:112-130`). Multiple streams per device are allowed (set), each receives all
events. `_stream` exact bytes (`tests/test_mls.py:626-648`): JSON `separators=(",", ":")`, default
`ensure_ascii=True` (so `Zoë` becomes `Zo\u00eb` in typing), event names `wake`, `delivered`, `typing`;
heartbeat is a comment frame `: ping\n\n`.

**Workers replacement without paying for idle connections**:

* **DeviceDO owns subscriber state per device.** On `GET /api/events`, the Worker authenticates the
  bearer (D1 lookup; same 401 rules), then obtains the device's DeviceDO and **opens a WebSocket from
  the Worker to the DeviceDO** (`stub.fetch` with `Upgrade: websocket`; DO accepts with
  `ctx.acceptWebSocket(server)` using the Durable Object WebSocket Hibernation API). The Worker
  translates the DO WebSocket messages (`wake`, `delivered`, `typing`) into the exact **SSE**
  response frames and sends heartbeat `: ping\n\n` every 25 s; closes after 300 s (matching existing
  client reconnect cadence) and on client abort/error. Existing clients are unchanged: they still
  make `GET /api/events` with `Accept: text/event-stream`, Authorization bearer, parse the same SSE
  frames, and reconnect.
* **Artery today** has hibernatable DO WebSockets (`artery.websocket`, `on_connect`/`on_message`/`on_close`, `broadcast`) and SQLite DO storage, but no SSE or streaming Response; the outbound-WS-to-SSE bridge therefore lives in `worker/edge/events.mjs` (see SLICES). **Why this avoids idle billing**: the DO uses WebSocket Hibernation, so when no events are flowing
  the DO is hibernated: it is not billed for duration while idle and does not keep an active request
  open. The Worker stream is billed for requests and CPU time, not for wall-clock idle time; the
  25 s heartbeat is negligible CPU/bytes. DO storage/reads/writes are tiny. Do not implement the SSE
  by holding a DO `fetch`/long-poll request open for 300 s, because DO duration billing would charge
  for every idle second; the hibernated WebSocket bridge is the key. Verify Cloudflare plan and
  request/response streaming limits; heartbeats also stop proxy idle timeouts (set response headers
  `Cache-Control: no-cache`, `X-Accel-Buffering: no`, `Content-Type: text/event-stream` as
  `views.py:618-621`).
* DeviceDO tracks hibernated sockets (possibly multiple per device) and sends `wake`/events to each;
  implement per-listener max 100 queued event drop and coalesced wake (or send immediately and drop
  when buffer >100); `ctx.getWebSockets()` lists hibernated sockets. A Worker bridge must close its
  DO WebSocket in a `finally`/abort path when the client disconnects so DO removes presence; periodic
  Worker→DO bridge heartbeat/connection close helps detect dead sockets within one heartbeat. If a
  socket is dead before enqueue, FCM fallback may be skipped until disconnect detected (same race as
  in-process `is_listening`); client reconnect syncs.
* When GroupDO/DeviceDO needs to wake a device (new envelope, key package first upload, sibling
  approve, delivery), it calls the recipient DeviceDO `wake/enqueue`; DeviceDO:
  * persists/inserts envelope (for envelope wakes) first;
  * if any live WebSocket exists, send `wake` over all connected sockets (no FCM);
  * else send FCM wake asynchronously (Queue or `ctx.waitUntil` in DO) to active device with
    `fcm_token` non-empty (respect revoked_at).
  `typing`/`delivered` are ephemeral: send only to currently connected sockets; never queue/push/store;
  if none return 0. Keep wake event coalescing and event ordering: for queued events, order queued
  events then wake? Current `_stream` takes `(wake, queue)` and emits queued then wake. In replacement,
  preserve exact frame order (`delivered`/`typing` queued arrival order, then wake) per socket.
* `device_from_request` side effects (idle revoke, last_seen update) still happen at auth in Worker
  before opening DO WebSocket; 401 returns JSON without upgrading.
* `live.notify` from multiple senders is replaced by DeviceDO calls; no cross-process global, so it
  scales beyond one worker (fixes the single-worker constraint).
* FCM suppression decision moves to DeviceDO presence; if worker dies, DO hibernates/WebSocket closes
  and next envelope sends FCM. No `threading` needed.

## 5. Typing notices (`mls/views.py:41-44,551-579`)

**What it protects**: A typing signal is content-free routing metadata (`group_id`, sender `handle`)
sent only to other users' devices in the group whose apps have an open SSE stream; never stored as
envelope/notice, never sent by FCM (`views.py:555-579`). Rate limit: at most one send per
`(device_id, group_id)` per 3.0 s (`TYPING_SECONDS`), module-global dict under `threading.Lock`,
pruned when >1000 entries; duplicate within window returns 200 `{"status":"ok"}` without sending.
Membership check `GroupMember` exists else 404; malformed/missing `group_id` returns 400 via `_group_id`;
unauthenticated 401; sender's own user's other devices excluded via `.exclude(device__user=request.user)`,
revoked devices excluded. Group id is canonical base64 returned in event; handle is stored username.
No persistence / no offline catch-up.

**Workers replacement**: GroupDO owns membership and rate limit (`typing_rate(device_id,last_ms)` in
DO SQLite, or per-device-group table). `POST /api/typing` Worker auths, validates group_id exactly as
`_group_id`, calls GroupDO `typing(device_id, user_id, handle)`: check membership, check/update rate
in DO transaction (wall clock; 3 s), find other active members excluding sender user (GroupDO knows
device/user per member; check D1 for revoked_at active as needed), and invoke each recipient
DeviceDO `sendTyping(group_id, handle)`. DeviceDO sends only to open hibernated sockets and returns
count; no FCM, no storage. Lost state on DO eviction resets rate (reference resets on process restart;
acceptable since transient; if strict across restarts, store in DO SQLite). Response 200
`{"status":"ok"}`; 404 not member; 400 malformed. Never log/retain handle/typing beyond the ephemeral
event. Tests should verify no envelope/notice is created and only open streams receive.

## 6. Threads, timers, signals and management commands

Reference process-local mechanisms:

1. **`fcm.wake_later`** (`server/apps/push/fcm.py:97-130`): for `delay_seconds` > 0 creates a daemon
   `threading.Timer(seconds, in_thread)`; `in_thread` closes old DB connections, runs `run()`:
   reloads active non-revoked `Device` by pk, calls optional `before(device)` (for test push:
   `queue_test_notice` creates Notice), then `wake(device)` sends FCM. `delay <= 0` runs synchronously
   in caller thread. Replace with **DeviceDO alarm**: `POST /api/push/test` computes clamped delay and
   stores `(due_at_ms, test_notice_pending=1)` in DeviceDO (or a `push_timers` row), schedules
   `ctx.storage.setAlarm(earliest_due_at)`. DO `alarm()` loads device active not revoked; if test:
   insert Notice into DeviceDO `notices` (title vChat, body exact) and call FCM wake (via shared Push
   helper / fetch `waitUntil`); if revoked skip notice/wake matching `filter(pk=..., revoked_at__isnull=True)`.
   If multiple timers, choose earliest alarm and reschedule after firing. Delay 0 can run inline in the
   request (as reference) with same behavior; don't block HTTP on FCM in new port if avoidable but
   response timing semantics allow async `waitUntil`; response still `{"scheduled_in": delay, "push":
   had_token}` captured before mutation. `send_test_push` management command becomes an operator/admin
   Worker action or CLI calling the same DO `queue_test_notice` + `wake` path and printing statuses.
2. **`_wake()` FCM background thread** (`mls/views.py:106-132`): after commit (`transaction.on_commit`),
   calls `live.notify`, computes asleep device IDs, spawns daemon `threading.Thread` to query Devices
   with fcm_token and call `fcm.wake`. Replace with after-commit/after-DO-transaction action in GroupDO/
   Worker: call each recipient DeviceDO `enqueue` (which wakes SSE or queues FCM), or use a Cloudflare
   Queue message with only device ID (no content) consumed by a Worker that loads fcm token and sends
   FCM; use `ctx.waitUntil` for best-effort fetch. Must not delay core response badly; original
   returns before thread completes. No `on_commit`: DO/DB writes are durable before response; schedule
   side effects explicitly after successful commit; use outbox for reliability (wake is best effort
   like FCM, but cannot lose envelope).
3. **`transaction.on_commit` callbacks** (`_wake` 132, `delivery.tell` 112): replace with post-commit
   code after DO/D1 commit, or `ctx.waitUntil`/Queue. If an exception in one callback shouldn't fail
   the API response (original `on_commit` runs after response? In Django `on_commit` executes when
   atomic block exits, before view returns, but callbacks scheduled after commit; errors logged?).
   Ensure DO state changed; do not send wake before durable envelope/epoch commit.
4. **`_typing_at` module-global + `threading.Lock`** (`mls/views.py:41-44,563-571`): Worker isolates
   may run in parallel and evict; move into GroupDO (§5).
5. **`live` module-global `_listeners` + threading** (`live.py:13-105`): move to DeviceDO (§4);
   no LISTEN/NOTIFY; Workers cannot share process memory; one uvicorn worker comment `Dockerfile:25-27`.
6. **`apps/mls/delivery.device_revoked` Django signal** (`devices/models.py:23-25,104-109`,
   `mls/apps.py:8-12`, `delivery.py:115-119`): replace with explicit call/outbox after device revoke;
   see §3/DATA.
7. **`prune_envelopes` management command** (`mls/management/commands/prune_envelopes.py`): no
   scheduler in repo; replace with Worker Cron Trigger / DO alarms (see §3). Management command
   `send_test_push`, `create_device`, `approve_device_login` (`apps/*/management/commands/*.py`)
   must be replaced with an operator path (Cloudflare Access-protected Worker admin route or
   `wrangler` script; see SLICES/QUESTIONS). Tests call these commands; new test harness needs
   equivalents that mint tokens/approve codes/trigger prune.
8. **`fcm.Sender` `google-auth` refresh lock + `requests.Session`** (`fcm.py:24-39,68-80`): replace
   with Workers WebCrypto + fetch and cache; see §7.
9. **Sentry/Pyroscope background** (`observability/`): not core contract; if kept use Workers
   observability/Logpush/Sentry Workers SDK, don't carry Python threads. Never sample/log tokens,
   key packages, plaintext, or message bodies (`max_request_body_size="never"` in reference).

## 7. FCM push and service-account JWT signing (`server/apps/push/fcm.py`, `config/settings.py:201-208`)

**What it protects / exact payload**:

* Once a sender/device event exists, closed apps are woken with FCM HTTP v1 data-only message:
  `{"message": {"token": <fcm_token>, "data": {"t": "wake"}, "android": {"priority": "HIGH",
  "ttl": "600s", "collapse_key": "wake"}}}` (`fcm.py:41-49`). No notification block, no chat id, no
  plaintext (plan decision 3; test `test_push.py:111-131` asserts JSON contains `wake` exactly twice
  — data value and collapse_key). The phone fetches envelopes over authenticated API after wake. If
  FCM is unconfigured (`FCM_SERVICE_ACCOUNT` empty), sender is None and `wake` logs info returns
  `"not_configured"`; no token returns `"no_token"`; FCM 404 or `UNREGISTERED` in body returns
  `"unregistered"` and clears device `fcm_token` only if still equal (`fcm.py:83-94`); other errors
  logged truncated and return `"error"`; network exceptions caught -> `"error"`; timeout 10 s.
  `fcm_token` max 4096, stored on Device; setting a token clears any other Device row with same token
  (`push/views.py:34-36`); signing out/revoking clears it (`devices/models.py:107`). Test push queues
  a Notice (title/body) and wakes after delay (see §6), claim returns up to 20 once (`push/views.py:55-72`).
* **JWT signing** (reference uses `google.oauth2.service_account.Credentials`:
  `fcm.py:24-39`): `FCM_SERVICE_ACCOUNT` env is either raw JSON or base64-encoded JSON (settings
  decodes if value doesn't start with `{`, `settings.py:204-208`). Service account JSON contains
  `project_id`, `client_email`, `private_key` (PEM PKCS#8), `token_uri` (normally
  `https://oauth2.googleapis.com/token`). google-auth creates a signed JWT assertion (RS256) with
  claims: `iss = client_email`, `scope = "https://www.googleapis.com/auth/firebase.messaging"`,
  `aud = token_uri`, `iat = now`, `exp = now + 3600` (google-auth default lifetime), plus optional
  `sub` absent; signs with private key and exchanges via OAuth2 JWT-bearer grant. The access token
  is cached in memory and refreshed before expiry (`credentials.valid`/`refresh(Request())`), under
  `threading.Lock`. Then POST to
  `https://fcm.googleapis.com/v1/projects/{project_id}/messages:send` with `Authorization: Bearer
  <access_token>` and JSON body above.

**Workers replacement**:

* Store service account JSON in a Worker secret (`FCM_SERVICE_ACCOUNT`); parse at startup. Use
  `crypto.subtle.importKey("pkcs8", pkcs8Der, {name:"RSASSA-PKCS1-v1_5", hash:"SHA-256"}, false,
  ["sign"])`; PEM base64-decode headers/newlines to DER. Build JWT header `{"alg":"RS256","typ":"JWT"}`,
  claims `{iss: client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud:
  token_uri, iat: nowSec, exp: nowSec+3600}`; base64url encode header/claims, sign
  `header.claims` with WebCrypto `sign`, base64url signature. Exchange at `token_uri` with
  `POST` `application/x-www-form-urlencoded` body `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<jwt>`;
  parse `access_token` + `expires_in` (default 3600). Cache token with expiry margin (e.g. 5 min) in
  a singleton DO or KV/DO storage; single-flight refresh to avoid stampede. Never log private key,
  assertion, access token, FCM token.
* Send exact FCM v1 body above using `fetch(..., {method:"POST", headers:{Authorization, Content-Type:
  "application/json"}, body: JSON.stringify(body), signal: AbortSignal.timeout(10000)})`; classify
  `response.ok` -> sent; status 404 or text includes `UNREGISTERED` -> unregistered and conditionally
  clear D1 `devices_device.fcm_token` only if still equal; else log status + first 300 chars and
  return error. Header `Content-Type` must be JSON. Use the same project id.
* Triggering: DeviceDO decides FCM vs SSE on enqueue/wake (see §4); for delayed test push use DO alarm
  (§6); for background send don't block the originating API request—use `ctx.waitUntil`/Queue; no
  content in queue message except device ID (server already knows FCM token). If a token is moved to
  another device, clear old row atomically in D1. Keep `POST /api/devices/current/push`,
  `/api/push/test`, `/api/notices/claim` response shapes and device token semantics identical;
  notice claim atomic in DeviceDO or D1.
* Verify signature/token code with mocked Google token endpoint + FCM endpoint (no live production);
  test exact body has only `wake` twice as reference.

## 8. Photo blobs, releases and R2 (`apps/blobs/*`, `apps/releases/*`, `apps/mls/management/commands/prune_envelopes.py`)

**What it protects**:

* Photos are encrypted by the device before upload; server stores ciphertext only (`blobs/storage.py:1-9`,
  `core/photo.rs`, `client.rs` photo upload; `CLAUDE.md` never see content). `POST /api/blobs`
  reserves a UUID and issues a 300 s PUT URL signed for exact `size` and
  `ContentType=application/octet-stream`; size max 15 MiB; daily per-device quota 500 MiB over 24 h
  (`blobs/views.py:14-37`); `GET /api/blobs/<uuid>` returns a 300 s GET URL for any record created
  within 30 days for any signed-in device (`blobs/views.py:40-48`). The bucket lifecycle deletes
  `blobs/` after 30 days; `prune_envelopes` deletes Blob DB rows older than cutoff. A photo key
  travels inside the MLS message, so the server never learns photo content/key.
* `POST /api/releases` authenticates with shared `X-Release-Key` (not session), accepts multipart
  APK/desktop artifact, computes sha256, stores under `releases/<platform>/<filename>` (Android forced
  `vchat-<version>.apk`), upserts Release by platform+version; response 201 version/sha256. Up to
  200 MiB (`settings.py:198-199`). Release downloads redirect (302) to 300 s signed GET with
  `Content-Disposition: attachment; filename=...`; `/app` and `/dl/<token>/` metadata/pages rely on
  exact filenames/tokens.
* Existing bucket `crowdersoup-vchat` on Spaces; releases must move to R2 preserving keys/objects
  and metadata.

**Workers replacement**:

* **R2** private bucket with same key prefixes `blobs/<uuid>` and `releases/<platform>/<filename>`;
  copy all existing objects before cutover; compare sizes/sha256; lifecycle rule on `blobs/` prefix
  age 30 days (keep releases). R2 S3 API presigned URLs or Worker-proxied signed capability URLs:
  * For photo PUT/GET, a Worker-signed URL on the API origin (`https://vchat.crowdersoup.com/...`)
    keeps existing browser CSP `connect-src 'self' https://vchat.crowdersoup.com ...` valid and avoids
    exposing R2 creds; verify exact byte length/Content-Type on PUT (stream to R2; reject wrong size/
    write), expiry 300 s, method/purpose-bound token, no bearer required (clients fetch URL directly),
    no logging signed URL. If using R2 S3 presigned URLs instead, add the R2 endpoint/custom domain to
    `web/csp.mjs` connect-src in the new web build and configure bucket CORS for
    `https://chat.crowdersoup.com`; either implementation must preserve client behavior (`put_url`,
    `get_url` returned by API).
  * For releases GET, 302 Location with attachment disposition; either R2 presigned with
    `response-content-disposition` or Worker route setting `Content-Disposition`; preserve filename
    exact string.
  * When `storage.configured()` is false (dev/tests), decide a dev R2 binding or replace the old
    `/_local_blobs` stand-in carefully (fix its path traversal bug; see BUGS.md). Do not ship a
    route that serves arbitrary files in production.
* **Blob metadata**: D1 `blobs_blob` (UUID, uploader, size, created_at). Make create quota atomic:
  a single D1 `INSERT ... SELECT` guarded by sum of last 24 h sizes (SQLite serialized writes), or
  DeviceDO quota counter; original read-then-insert can exceed 500 MiB concurrently. Daily window is
  rolling 24h (`now - 1 day`), not calendar day; preserve. `KEEP=30 days` check on GET uses
  created_at, not object existence. Cron prunes rows + R2 lifecycle prunes objects.
* **Releases**: D1 `releases_release` unique `(platform,version)`, upsert; object key name rules and
  filename sanitization exact (`views.py:40-43`); keep link tokens in D1 plaintext for `/dl/`.
  Multipart upload to Worker: `request.formData()` buffers in memory and Workers request-body limit
  (currently 100 MiB on common plans) may be below `RELEASE_MAX_BYTES=200 MiB`; implement streaming
  multipart parsing of `request.body` directly to R2/S3 and verify plan limit; if the plan cannot
  accept 200 MiB, either use a direct-to-R2 presigned upload path for CI (changes `android.yml`, not
  existing phone/desktop clients) or confirm max APK size with owner (QUESTIONS). Reference upload
  reads file chunks for sha256 then re-reads after seek; Worker must stream/hash while storing (avoid
  buffering 200 MiB in memory). Keep response and key unchanged.
* `prune_envelopes` deletion of old `Blob` rows moves to Cron; R2 lifecycle handles object TTL.
  Existing presigned bucket URLs expire in minutes so cutover can swap URL generation without
  breaking clients (they request new URLs from API).

## 9. Web/ static assets on Workers (see also CONTRACT §7 and SLICES)

Not a Django hard part, but part of cutover. Preserve `chat.crowdersoup.com` static files from
`app/ui/build-web`, exact response headers from `web/nginx.conf:16-23` including per-deploy CSP hash
from `web/csp.mjs:8-27` (`sha256` of the one inline SvelteKit startup script), `Cache-Control`
immutable for `/_app/immutable/` and `no-cache` otherwise, `/healthz` 200 text/plain `ok`, 404 for
missing paths, and gzip/br compression. Workers static assets can serve the built directory with
`_headers` (or a Worker wrapper) for these headers; generate CSP at build time in CI after
`npm run build:web` because the hash depends on built `index.html`; keep `/healthz` working. If R2
uses a new bucket origin instead of Worker-proxied URLs, update `web/csp.mjs` connect-src in the new
web build; browsers holding old assets still have old CSP until reload, so Worker-proxied URLs on
the existing API origin are least disruptive. `web/e2e/run.mjs` hosts site locally with the same
CSP via `csp.mjs` and should be adapted to point `VITE_VCHAT_SERVER`/API URL at the new Worker for
end-to-end verification (no browser run on this laptop per constraints).
