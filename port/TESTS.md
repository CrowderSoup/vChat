# Ordering, crash and recovery tests the vChat port must pass

These are executable requirements for the one-object (`Store`) server. "atomic" = one
`@artery.atomic` Store operation; "worker dispatch" = non-atomic post-commit work (alarm,
`waitUntil`, cron). Tests use local workerd/Miniflare with real object SQLite, one workerd at a time,
fake FCM/OIDC services and local R2; fault injection (`fail`, trap) and `unsafeEvictDurableObject`
or restart with `resourcePersistencePath`; made-up data only. Every test asserts exact HTTP status,
JSON body and relevant headers from CONTRACT unless noted.

## A. Ordering and serialization invariants

**A1 — Global envelope ids and per-device cursor.**
Setup: two groups G1, G2, devices A1 (member G1,G2), B1 (G1), C1 (G2). Send 25 application messages
interleaved to G1 and G2 from A1/B1/C1 sequentially. Assert every inserted `mls_envelope.id` is
strictly increasing with insertion order across both groups, no gaps/reuse, all > migrated max
(seed test with legacy ids 1..N and new ids N+1...). Sync A1 with `after=0` returns all in id order
and per group in send order; `after=<id of item k>` returns only ids > k; ack up to k deletes only
those and next sync returns rest unchanged. Repeat with `sync` pages of 100 across >250 messages.

**A2 — Commit at epoch N accepted exactly once.**
Setup: G at epoch N with members A1,B1,C1 (events pre-seeded). Fire two concurrent
`POST /api/groups/commit` requests with `epoch=N` and valid payloads from different members (barrier
start). Assert exactly one status 200 `{"epoch":N+1}`, one status 409 `{"error":"stale epoch",
"epoch":N+1}`; `mls_group.epoch=N+1`; only winner's commit envelope(s) exist; no envelope/sequence
id from loser transaction; loser retry at epoch N still 409. No partial rows if loser traps.

**A3 — Message epoch fence and commit order.**
Setup G epoch N, send message M at epoch N concurrently with commit C at epoch N. Assert either:
(a) M accepted first → its envelope ids < commit envelope ids and commit 200 epoch N+1; or (b) C
first → M returns 409 with epoch N+1, no message envelopes; never M accepted with epoch N after
epoch moved. After commit succeeds, send M2 at epoch N+1; every recipient's sync sees commit
envelope(s) before M2 (ids/order); welcome recipient sees welcome epoch N+1 before info/messages at
N+1. Check global IDs increase in commit transaction insertion order.

**A4 — Commit/welcome/membership atomicity and rollback.**
Add device D to G with add_devices/welcome; remove E. Assert one transaction: commit envelopes for
existing members (except sender), welcome for D epoch N+1, membership add/remove, delivery
departures for removed user, epoch N+1 all present. Inject `fail` after each write stage and a trap;
assert after failure response 500/rollback: epoch N, memberships unchanged, zero new envelopes,
delivery waiting unchanged, `sqlite_sequence` not advanced (no skipped reusable ids if SQLite
transaction rollback includes it; assert next successful id is exactly prior max+1), no
`work_outbox` rows. Retry succeeds cleanly.

**A5 — Leave serialization and idempotence.**
A leaves G; assert membership gone, its envelopes for G deleted, delivery waiting updated per
departure rules, group deleted iff no members remain (compare reference when last member leaves).
Repeat leave after lost answer returns 200 `{"status":"left"}` no changes. Concurrent leave + message:
if message commits first its envelope for A exists then leave deletes it; if leave first message
returns 404/does not include A; never message accepted from non-member. Concurrent leave + commit:
same one-winner/stale rules; no orphan group_member. Failed/trapped leave rolls back all deletes.

**A6 — Revoke/sign-out atomicity and exact today behavior.**
For user U with devices D1,D2 in groups G1 (both), G2 (D1 only), G3 (no active? setup): call
`POST /api/devices/D1/revoke` as D2. Assert one transaction sets D1.revoked_at, fcm_token='',
updates undelivered deliveries only in groups where U has no active member device left (G2 if D2 not
member; G1 unchanged because D2 active; G3 accordingly), keeps `mls_groupmember` row for D1 and
existing/new envelopes for D1 (owner decision: identical to today). Retry as D2 returns 200
`{"status":"revoked"}`; sign-out retry with revoked D1 token returns 401. Concurrent message/commit
with revoke: message uses committed membership; no state where revoked but departures not applied
(assert both atomic). Idle browser auth in `/api/me` and `/api/users/<handle>` revokes + departures
in same operation; repeat auth 401/device omitted; failed operation rolls back last_seen too except
allowed updates.

**A7 — Key-package one-time claim invariant.**
Device D has one-time packages ids 1,2 and last-resort id 3. Fire 3 concurrent
`POST /api/keypackages/claim` requests from different callers for D with barrier; assert returned
raw packages are a permutation of package1/package2/package3 with last-resort possibly repeated by
losers, and each one-time package appears at most once across all responses; DB has 0 one-time
rows, last-resort still present. Repeat claim after single request loses answer (simulate worker
discards answer after object commit): next claim returns next package, never deleted package id1
again. Trap/rollback claim returns 500 and deletes nothing; retry returns package id1. Multi-device
claim with one target trap rolls back all target deletions. Upload concurrency: two uploads of 100
one-time packages (the Django `MAX_UPLOAD` per request) concurrent → total one-time 200 (and a third
upload is capped at 200), exactly one last-resort, first-upload work row created once per first
package-bearing upload, no duplicate rows; failed upload rolls back all. (An upload of 150 in one
request is 400 `key_packages: up to 100`, like Django.)

**A8b — Request-id receipt loss (server-internal).** For each of commit, message, key-package
claim and login poll: send a write request with a known request id; inject a failure on the Worker's
object call **after** the object transaction commits (test hook drops first object answer); Worker
retries the same request id and returns the original 200/JSON (or stored 409/error) without doing
the work twice. Assert single effect: commit advances epoch once/envelopes once; message has one
envelope family/Delivery once; claim deletes one-time package once; login poll creates one Device
and token once, login status consumed once, second HTTP request with a new id/request gets
today's behavior. Assert `receipts` contains id/answer and old receipts >1 day are pruned; after
exhausting retries the client gets 500 but a later retry with same id (if within day) returns the
stored answer. **Client repeats** with a new request id still follow B1/B2/B3 (duplicate message
envelopes, commit 409, poll expired).

**A8 — Delivery/ack ordering and idempotence.**
Message with message_id m reaches 2 users' devices; ack by one device of user U removes U from
waiting; ack retry by another device of U no-op; last user ack sets delivered_at once; `delivered`
endpoint returns m only after all waiting cleared and only for sender devices still in group. Ack with
`up_to` deletes only device's envelopes <= up_to, no other device; concurrent acks serialized in
object; failed/trapped ack rolls back both delivery update and deletion. Leaving/removal/revoke
crosses off user only when no active device remains (A5/A6). Delivery record survives envelopes.

## B. Lost-answer / repeated request behavior

**B1 — Message response lost then retried same message_id.** Commit message m; simulate lost HTTP
response; client retries exact request same epoch in same group. Assert reference behavior: 200
`{"status":"sent"}` again, **new** envelope rows with new global ids for recipients, Delivery row
single reused `(group,message_id)` (waiting unchanged), recipients would receive duplicate MLS data
(record as known gap until owner approves dedupe). If epoch moved meanwhile, retry returns 409
current epoch and inserts nothing.

**B2 — Commit response lost then retried.** Commit at epoch N succeeds in object; response lost;
retry same epoch returns 409 `{"error":"stale epoch","epoch":N+1}`; no second commit/envelopes.
Document known sender recovery gap: sender has no commit envelope; test that recipients still synced
commit via DB; record that sender remains stuck without owner-approved receipt/epoch fix (test
should assert current documented behavior, not hide it).

**B3 — Leave, revoke, sign-out, login-pull lost.** Leave retry 200 left; sibling revoke retry 200
revoked; sign-out retry 401; `/api/login/poll` token approved first commit then response lost: retry
returns 200 `{"status":"expired"}` (consumed one-time, token only first response; test token not
issued twice, Device count 1). Key-package claim lost covered A7. Prune lost answer retry idempotent
and returns remaining counts.

## C. Crash, trap, restart, eviction

**A9 — Cross-group cursor ordering (fixes Django BUGS 9).** Setup two groups A and B sharing a
recipient device D, both at epoch N. Fire a commit/message on A and one on B concurrently several
times with barrier start. Interleave `GET /api/sync?after=<cursor>` and `POST /api/ack {up_to:
last_id}` from D between them: assert every envelope committed by group A or B is eventually
returned to D before any ack that could delete it; cursor never advances past an uncommitted lower
id; after both operations complete, sync (or sync+ack sequence) contains all envelopes in increasing
global id order, no id is skipped, and a commit on A is always seen before later A messages. Repeat
with transaction/fault injection at each write stage. This is impossible in old Django under two
overlapping Postgres transactions (BUGS 9); test must pass on one object.

**C1 — Atomic fault/trap matrix.** For every atomic operation (login_poll, register_key,
keypackages upload/claim, message, commit, leave, revoke, ack, typing rate? read, prune, import
step, push claim/register): inject failure/trap before each write/read-check boundary (or after row
checks via test hook). Assert response 500, no partial rows, no changed counters/sequence/watermark,
no delivery/outbox rows from failed operation, no token/device created; a subsequent normal call
works and first assigned id is expected max+1 (spike baseline). Caught SQL errors roll back only the
statement as Artery specifies; uncaught/trap rolls back whole op.

**C2 — Persistence across restart.** With persistent Miniflare state: create account/devices,
groups/keypackages/envelopes/deliveries/waiting/notices/blobs/releases/work rows; stop and start new
workerd; assert all rows, ids, sqlite_sequence, work pending and R2 bytes match; next envelope id >
last pre-restart; boot marker increments; no ops re-run migrations destructively; `meta.import_
finalized` stays.

**C3 — Object eviction while SSE stream open.** Open `/api/events` via Worker (hibernating
WebSocket bridge, not polling); write a message from another device; assert `event: wake` frame
delivered; evict DO while stream stays open; send another message after object restarts/evicts;
assert same SSE stream receives wake/event (or reconnect sync) and `mls_envelope` rows/ids correct;
assert no polling loop calls object while idle (instrument object calls during 70 s idle ≤ heartbeat/
presence-related, no `latest_seq` polling). Separate test proves DO-held stream blocks eviction
(do not use DO-held stream).

**C4 — External work crash windows.** After message/commit/approve/upload/push-test commit and
before worker dispatch, kill/stop Worker; restart/cron; assert `work_outbox`/push_timer row persists,
dispatch sends exactly one effective wake/notice (duplicates harmless; no content in FCM body);
duplicate dispatch/retry does not duplicate Notice if notice creation is atomic-marked done. If
dispatch returns error, row remains with attempts/last_error; retry succeeds; cron fallback picks
pending rows. If worker dies mid-FCM fetch, same. Presence TTL: open SSE socket, kill worker without
on_close; after TTL FCM fallback works and reconnect syncs.

**C5 — R2 crash windows and cleanup.** Photo: create row succeeds + R2 PUT never happens → GET
returns URL/photo missing behavior same as today, prune removes row at 30 days; R2 PUT succeeds but
blob metadata row/insert fails → object bytes remain; cleanup must not delete object younger than
24 h; after 24 h unreferenced cleanup deletes it; referenced objects never deleted. Release: upload
R2 succeeds, metadata upsert fails → orphan object; retry same upload idempotent; cleanup only
unreferenced >24 h. Simulate worker crash between R2 put and object operation; verify no row points
to missing bytes (order is bytes first, then row). R2 list/delete error leaves row/object; retry
cleanup; no data loss.

**C6 — Prune crash/idempotence.** Seed envelopes/deliveries/blobs/notices at cutoff-1s/cutoff/
cutoff+1s. Run cron prune; assert only strictly older than 30 days deleted, counts match, newer and
pending work/import_state untouched. Trap mid-prune rolls back all deletes; retry works. Repeat
prune immediately returns zero and changes nothing. R2 object cleanup respects >1 day age and
referenced sets; releases never pruned. Prune running concurrently with message/ack serialized
(no deletion of new envelope; ack of pruned envelope returns 0 / handled).

## D. Load/migration/accounts tests

**D1 — Repeatable steps and lost answers.** For every table load step, send batch; drop response;
resend same `after`; assert identical `import_state` row/counts, no duplicate rows/conflicts, same
next cursor. Resend batch with one row content changed for existing key → fails with table/key/field
and changes nothing (atomic). Kill workerd mid-step → transaction rolled back, checkpoint prior;
retry succeeds. Steps exceed no SQL limit (bound params <100, batch size/time bounded); 8 MB row max
checked.

**D2 — Four accounts and mapping.** Load synthetic source with exactly 4 accounts, 2 `email=''`
with devices and no email/groups, mapping covers all 4. Verify 4 ids/handles/devices/tokens/signature
keys preserved; both empty emails remain empty; devices still auth; links point correctly. Mapping
missing one of the four (including no-email) → load stops with list, `import_finalized` unset, no
partial link rows/opening. Duplicate sub or email rule test: verified email matching one unlinked
account links once atomically; email matching linked account or >1 account refuses with message; no
second account created. Accounts with no email never matched by email; laptop link attaches by hand.

**D3 — Sequence seed and verification.** Load old ids with gaps/max envelope id 5000; verify
`sqlite_sequence` for every AUTOINCREMENT table >= max; next inserted envelope id >= 5001 and
strictly > old cursor; verification detects count mismatch, row hash mismatch, orphan FK, missing
R2 release, unmapped account, wrong sequence; each fails closed; load route disabled after success;
repeat verification read-only idempotent.

**D4 — Contract/CLI and limits.** Run `check_contract.py` CLI flows (DM both ways, racing commits,
offline 120 messages, attachments/photos, delivered, typing, multi-device, mentions/leaves, invites
before install) against local Worker; assert server never stores plaintext/canary; run max-size
envelope (256 KiB) and 100-envelope sync page through Worker (chunked read keeps response valid and
within limits), 15 MiB photo and release direct upload flow; 100 concurrent varied writes keep
global ids/order correct with no 500/partial state (within local limits).
