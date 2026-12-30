# vChat data in one SQLite Durable Object

Decided storage (`vSuite-blood/RULES.md` "Storage"): **one SQLite-backed Durable Object for the whole
vChat server**, holding every relational table (including the shared `common` package tables), with
bytes in R2. No D1, no per-group/per-device objects, no cross-object outbox. This document gives the
SQLite tables, how ids are preserved, and how rows are loaded in repeatable, verified steps. It
replaces the earlier D1/per-DO split. Original tables were read from the migrated Django schema
(27 tables, verified with `manage.py migrate` on a throwaway SQLite database; production Postgres).

## 1. Where each original table goes

Original tables (27) and disposition in the one object:

| Original table | In SQLite object | Notes |
|---|---|---|
| `users_user` | `accounts` (common package; see §2) | **Keep old numeric id**, username/handle, first/last names, email (may be `''`), password hash/flags/dates. Four rows; two emails empty. |
| `devices_device`, `devices_devicelogin` | `devices_device`, `devices_devicelogin` | Keep device UUIDs, token hashes, signature keys, fcm, approved/revoked/idle, login hashes/codes/status. |
| `mls_keypackage`, `mls_envelope`, `mls_group`, `mls_groupmember`, `mls_delivery`, `mls_waiting` | same names | All in one SQLite DB; `mls_envelope.id` stays the global `INTEGER PRIMARY KEY AUTOINCREMENT` cursor allocator (§4). |
| `push_notice` | `push_notice` | Keep unclaimed rows/ids; add `push_timers`/`work_outbox` for external work. |
| `blobs_blob`, `releases_release`, `releases_downloadlink` | same names | R2 objects keep `blobs/<uuid>` and `releases/<platform>/<filename>` keys. |
| `account_emailaddress`, `account_emailconfirmation` | dropped (email on `accounts`; common package handles email) | No email verification in vChat; only needed to move any non-empty account email. |
| `socialaccount_socialaccount`, `socialaccount_socialapp`, `socialaccount_socialtoken` | **dropped**; links become `account_links` from reviewed mapping | Old Pocket ID `sub` is not Antigen `sub`; do not copy as Antigen links. App config is env. |
| `auth_group`, `auth_permission`, `django_content_type`, `django_admin_log`, `users_user_groups`, `users_user_user_permissions` | dropped | Django admin pages go (`RULES` "Also decided"); no admin/permission UI. |
| `django_session` | dropped | Shared common sessions replace Django sessions; signed-in websites sign in once more (`RULES`). |
| `django_migrations` | dropped | Object `init`/schema version table takes over. |

New object-only tables: `work_outbox` (external work rows: FCM wakes, timers, email/shared hooks),
`typing_rate`, `meta` (schema/boot/import markers), `import_state` (per-table load checkpoint/digest),
and common package-owned tables for accounts/links/sessions/sign-in/email/SSE (do not redefine them;
see `vSuite-blood/common` when available). `common` package owns sign-in, account/link semantics,
sessions/CSRF, SSE frames/presence, email work and test tools; vChat calls its Blood API and stores
its tables in this same object.

## 2. Accounts, links and the four existing accounts

`RULES.md` "People and signing in" is binding: everyone signs in with Antigen; each app keeps its
own account ids and links `(issuer, sub) -> account_id`; links are loaded from one reviewed mapping
file; loading stops with a list at anyone unmapped; runtime fallback links a verified email to
exactly one unlinked account, once; an email matching an already-linked or multiple accounts is
refused; never create a silent second empty account; accounts without email move as they are and an
admin can link one by hand; agents/device tokens/grants belong to the account and survive.

Concrete rows for vChat:

* **Four accounts exist.** Load all four into `accounts` with their original numeric ids. **Two have
  `email = ''` and have only devices** (no email row, no messages/groups assumed; preserve whichever
  rows exist with no email requirement). They move **as they are**: same id, username/handle,
  names, empty email, flags, devices/tokens/keys, no fabricated email and no merging. Their device
  tokens continue to authenticate; their `handle` stays the same because MLS credentials use
  `handle/device-id` (`core/.../client.rs`).
* Required account/link fields (names may follow the common package; these semantics are fixed):
  * `accounts`: `id INTEGER PRIMARY KEY` (old `users_user.id`), `username TEXT NOT NULL UNIQUE`
    (handle, case-preserving; case-insensitive lookup via a stored fold), `first_name/last_name/
    display_name`, `email TEXT NOT NULL DEFAULT ''` (empty for two), password hash/flags/dates copied
    unchanged (local password login is not a vChat web feature; keep data for completeness).
  * `account_links(issuer TEXT NOT NULL, sub TEXT NOT NULL, account_id INTEGER NOT NULL REFERENCES
    accounts(id), PRIMARY KEY (issuer, sub), UNIQUE (issuer, account_id))`: Antigen issuer + `sub`
    to account. A person has at most one link per issuer; the mapping file fills
    `(antigen issuer, sub) -> one of the four account ids`. If an account is already linked to
    another issuer/sub, refuse linking a second; changed email never moves a link.
  * `common` sessions table(s) own browser session tokens (hashed at rest as common specifies),
    CSRF state and sign-in transactions; old `django_session` is not migrated (one re-login).
* Reviewed mapping file: load the accounts first, then the links from the mapping file. **Before
  declaring the load complete, the verification step (§5) must ensure all four accounts have their
  Antigen link; if any account (including either no-email account) is unmapped, stop and list the
  account ids/handles.** The no-email accounts cannot be discovered by email matching, so they must
  be in the reviewed mapping file or linked by hand via the laptop command before opening traffic.
  Two accounts must not map to the same `sub`; duplicate/missing link fails the load step.
* Runtime (common package): first Antigen sign-in with verified email: if exactly one account has
  that email, has no Antigen link yet, and no other account is linked to that `sub`, link in one
  atomic object transaction; if email matches an already-linked account or more than one, refuse
  with explanation; otherwise stop/unmapped (admin can link by hand). No new empty account for a
  known email. Device login and old device tokens do not use web sign-in and keep working.

## 3. SQLite schema in the Store object

All SQL runs inside one `@artery.atomic` object operation per API mutation. Use `TEXT` ISO-8601 UTC
timestamps formatted for API as Django did; booleans `INTEGER 0/1`; JSON `TEXT CHECK(json_valid)`;
UUIDs canonical lowercase hyphenated strings; bytes `BLOB`; `PRAGMA foreign_keys=ON` (verify
supported in Artery DO SQLite; otherwise enforce FKs in the same atomic operation plus verification
queries). `AUTOINCREMENT` tables get their `sqlite_sequence` seeded above the migrated max id.

```sql
-- Common package tables (owned by vSuite-blood/common; shown for ids/shape; do not duplicate)
accounts(id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, handle_fold TEXT NOT NULL UNIQUE,
  first_name TEXT NOT NULL DEFAULT '', last_name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 1,
  is_staff INTEGER NOT NULL DEFAULT 0, is_superuser INTEGER NOT NULL DEFAULT 0,
  date_joined TEXT NOT NULL, last_login TEXT);
CREATE UNIQUE INDEX accounts_username_fold ON accounts(handle_fold); -- lower/folded username
account_links(issuer TEXT NOT NULL, sub TEXT NOT NULL, account_id INTEGER NOT NULL
  REFERENCES accounts(id) ON DELETE CASCADE, PRIMARY KEY (issuer, sub),
  UNIQUE (issuer, account_id));
-- common sessions / sign-in transactions / csrf / SSE presence tables live here too, per common.

CREATE TABLE devices_device (
  id TEXT PRIMARY KEY,                         -- original UUID string
  user_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('android','ios','macos','linux','cli','web')),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT,
  fcm_token TEXT NOT NULL DEFAULT '', fcm_token_updated_at TEXT,
  signature_key BLOB, approved_at TEXT,
  idle_hours INTEGER CHECK (idle_hours IS NULL OR idle_hours >= 0)
);
CREATE INDEX devices_user ON devices_device(user_id);
CREATE INDEX devices_fcm ON devices_device(fcm_token) WHERE fcm_token <> '';

CREATE TABLE devices_devicelogin (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_code_hash TEXT NOT NULL UNIQUE, user_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, platform TEXT NOT NULL CHECK (platform IN ('android','ios','macos','linux','cli','web')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','consumed')),
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  approved_by_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT UNIQUE REFERENCES devices_device(id) ON DELETE SET NULL,
  idle_hours INTEGER CHECK (idle_hours IS NULL OR idle_hours >= 0)
);
CREATE INDEX devices_login_pending ON devices_devicelogin(status, expires_at);

CREATE TABLE mls_group (
  id TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  created_by_id TEXT REFERENCES devices_device(id) ON DELETE SET NULL, created_at TEXT NOT NULL
);
CREATE TABLE mls_groupmember (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES mls_group(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices_device(id) ON DELETE CASCADE,
  UNIQUE (group_id, device_id)
);
CREATE INDEX mls_groupmember_device ON mls_groupmember(device_id);
CREATE TABLE mls_keypackage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL REFERENCES devices_device(id) ON DELETE CASCADE,
  data BLOB NOT NULL, last_resort INTEGER NOT NULL DEFAULT 0 CHECK (last_resort IN (0,1)),
  created_at TEXT NOT NULL
);
CREATE INDEX mls_keypackage_device ON mls_keypackage(device_id, last_resort, id);
CREATE TABLE mls_envelope (
  id INTEGER PRIMARY KEY AUTOINCREMENT,       -- GLOBAL cursor; preserve old ids + seed sequence
  recipient_id TEXT NOT NULL REFERENCES devices_device(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES mls_group(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('welcome','commit','application')),
  epoch INTEGER NOT NULL CHECK (epoch >= 0),
  sender_id TEXT REFERENCES devices_device(id) ON DELETE SET NULL,
  data BLOB NOT NULL,
  delivery_id INTEGER REFERENCES mls_delivery(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX mls_envelope_recipient_id ON mls_envelope(recipient_id, id);
CREATE INDEX mls_envelope_group ON mls_envelope(group_id);
CREATE INDEX mls_envelope_delivery ON mls_envelope(delivery_id) WHERE delivery_id IS NOT NULL;
CREATE TABLE mls_delivery (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES mls_group(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL, sender_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  waiting TEXT NOT NULL CHECK (json_valid(waiting)), -- JSON array of account ids (old user ids)
  reached INTEGER NOT NULL DEFAULT 0 CHECK (reached IN (0,1)), delivered_at TEXT, created_at TEXT NOT NULL,
  UNIQUE (group_id, message_id)
);
CREATE INDEX mls_delivery_sender_message ON mls_delivery(sender_id, message_id);
CREATE INDEX mls_delivery_created ON mls_delivery(created_at);
CREATE TABLE mls_waiting (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
  waiter_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  UNIQUE (waiter_id, target_id)
);
CREATE TABLE push_notice (
  id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL REFERENCES devices_device(id) ON DELETE CASCADE,
  title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, claimed_at TEXT
);
CREATE INDEX push_notice_device ON push_notice(device_id, claimed_at, created_at);
CREATE TABLE push_timers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL REFERENCES devices_device(id) ON DELETE CASCADE,
  due_at_ms INTEGER NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL, done_at TEXT
);
CREATE INDEX push_timers_due ON push_timers(done_at, due_at_ms);
CREATE TABLE blobs_blob (
  id TEXT PRIMARY KEY, size INTEGER NOT NULL CHECK (size >= 0), created_at TEXT NOT NULL,
  uploader_id TEXT REFERENCES devices_device(id) ON DELETE SET NULL
);
CREATE INDEX blobs_uploader_created ON blobs_blob(uploader_id, created_at);
CREATE TABLE releases_release (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL CHECK (platform IN ('android','macos','linux-x86_64','linux-aarch64')),
  version TEXT NOT NULL, version_code INTEGER NOT NULL CHECK (version_code >= 0),
  size INTEGER NOT NULL CHECK (size >= 0), sha256 TEXT NOT NULL, blob_key TEXT NOT NULL,
  created_at TEXT NOT NULL, filename TEXT NOT NULL, UNIQUE (platform, version)
);
CREATE INDEX releases_latest ON releases_release(platform, version_code DESC);
CREATE TABLE releases_downloadlink (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
);

-- vChat object's own side tables ("outside" work, rate limits, import/export)
CREATE TABLE work_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL CHECK (json_valid(payload)),
  created_at TEXT NOT NULL, due_at_ms INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
  done_at TEXT, last_error TEXT NOT NULL DEFAULT ''
);
CREATE TABLE receipts (
  id TEXT PRIMARY KEY, answer TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX receipts_created ON receipts(created_at);
CREATE INDEX work_pending ON work_outbox(done_at, due_at_ms, id);
CREATE TABLE typing_rate (
  device_id TEXT NOT NULL, group_id TEXT NOT NULL, last_ms INTEGER NOT NULL,
  PRIMARY KEY (device_id, group_id)
);
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL); -- schema version, boot, import finalized marker
CREATE TABLE import_state (
  table_name TEXT PRIMARY KEY, last_key TEXT NOT NULL DEFAULT '', rows_loaded INTEGER NOT NULL DEFAULT 0,
  source_rows INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL DEFAULT '', done INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
```

Indexes/constraints preserve the uniqueness/query behaviour of the Django models (device token hash,
group member unique, delivery unique, waiting unique, release platform+version, download link user/
token, key packages order by id, envelopes recipient+id, etc.). `mls_envelope.id` and
`mls_delivery.id` etc are global; SQLite `AUTOINCREMENT` never reuses deleted ids; seed
`sqlite_sequence` to old max so new rows are greater than all old ids. `waiting` stores **old account
ids**; preserve `users_user.id` numbers so existing JSON arrays remain valid.

## 4. Ids, tokens and R2 bytes that must survive

* Accounts: same numeric ids, usernames/handles, emails (including two empty), flags/dates/password
  text; same device UUIDs, token hashes (SHA-256 of current long-lived tokens), signature keys,
  fcm tokens, approved/revoked/idle fields; pending unexpired device login codes if cheap.
* MLS: same group ids and epochs, group memberships, key package bytes/last_resort/order, envelope
  **ids, order, recipient, kind, epoch, sender, data, delivery link, created_at**; global envelope
  sequence seeded above max old id; same delivery ids/message ids/waiting account ids/reached/
  delivered_at/created_at; waiting rows; unclaimed notices ids/content.
* Blobs/releases: same blob UUIDs, sizes, uploaders, created_at; release platform/version/code/size/
  sha256/blob_key/filename/created_at; download link tokens plaintext unchanged (Obtainium links).
  R2 keys unchanged; copy objects before opening; verify size/sha256.
* Common: account links from reviewed mapping; session cookies intentionally reset (re-login once);
  old django/allauth/admin tables are dropped (see §1).

## 5. Repeatable loading (no import into object), steps and verification

The object exposes a protected load operation/route only during migration (secret header/Cloudflare
Access, disabled by `meta.import_finalized=1` after success). Source: a consistent Postgres snapshot
(or dump) exported to per-table NDJSON/SQLite rows sorted by primary key, with row hashes/batch
digests. Loading is **not** one import; it is idempotent steps that can be repeated after a lost
answer.

1. **Prepare source export** (offline script, read-only copy; never production credentials in repo):
   for each table choose stable primary key order: `accounts` by id, `devices_device` by id,
   `mls_keypackage` by id, `mls_group` by id, `mls_groupmember` by (group_id, device_id),
   `mls_delivery` by id, `mls_envelope` by id, `mls_waiting` by id, `push_notice` by id,
   `blobs_blob` by id, `releases_release` by id, `releases_downloadlink` by id; reject/flag
   duplicate keys; compute per-row/batch SHA-256 and total counts. Include accounts/devices even
   when two accounts have no email and only devices. Mapping file is separate reviewed input.
2. **Step 0 schema**: deploy Worker/object, call `init` (creates schema/indexes/sequences at 0) and
   write `meta.import_phase='loading'`. Loading steps run as one `@artery.atomic` operation per
   request: parse a bounded batch (e.g. <= 200 rows or 500 KB, statements each with <100 bound
   parameters; row loop is fine; no SQL statement over limits), validate all rows/keys and expected
   source digest, then `INSERT OR IGNORE`/exact upsert. If a key exists with **different** content,
   fail and report table/key/field; never overwrite silently. Update `import_state` checkpoint
   (`last_key`, counts, digest) **in the same transaction**; return next cursor/counts. A retry with
   the same `after`/batch is idempotent: existing identical rows are counted skipped, transaction
   commits same checkpoint, next cursor unchanged; a crash/trap rolls back both rows and checkpoint.
3. **Order of table steps**:
   `accounts` (all 4; no links yet) -> `account_links` from reviewed mapping (validated separately:
   all 4 accounts linked, no duplicate sub, no foreign account; if any unmapped stop and return the
   list) -> `devices_device` (verify all user_id exist) -> pending `devices_devicelogin` (optional) ->
   `mls_waiting` -> `mls_keypackage` (keep ids/order) -> `mls_group` -> `mls_groupmember` ->
   `mls_delivery` (waiting account ids exist) -> `mls_envelope` in id order **explicit ids preserved**
   -> `blobs_blob` -> `releases_release` -> `releases_downloadlink` -> unclaimed `push_notice`.
   `work_outbox`/timers start empty (no old pending FCM work; old notices already rows).
4. **Sequence seed** after last row of each table (same or next atomic step, idempotent): set
   `sqlite_sequence` for `devices_devicelogin`, `mls_groupmember`, `mls_keypackage`, `mls_envelope`,
   `mls_delivery`, `mls_waiting`, `push_notice`, `push_timers`, `blobs_blob` doesn't use auto, etc. to
   at least source max id (for `mls_envelope` the global max; if source empty set 0). Verify next
   AUTOINCREMENT id > old max without mutating data (or in a temporary test transaction rolled back;
   in object SQLite `sqlite_sequence` read query suffices + ordering tests).
5. **Verification steps** (read-only, repeatable, fail-closed):
   * counts: each table source count vs object `COUNT(*)`; `import_state` checkpoints all done; no
     extra unexpected rows.
   * order/content digest: fetch object rows in primary-key order via bounded SQL cursor in the
     Worker and compute SHA-256 over canonical row encoding (same encoder as export); compare to
     source digest; for envelope also assert `MIN(id)=source min`, `MAX(id)=source max`, strictly
     increasing sequence, count, per-row id/data hash. For blobs/release rows compare `sha256`/keys;
     R2 objects exist with matching size/sha256 for releases and recent blobs (copy R2 first).
   * accounts: exactly **4** accounts; ids match; two specific accounts have `email=''` and retain
     their devices (device count per account matches source); mapping links cover all 4 and point to
     the right accounts; no account is missing a link (otherwise stop and list them); accounts with
     no email unaffected by email-linking rule; no extra account created.
   * referential checks: `PRAGMA foreign_key_check` empty; orphan checks for devices/groups/members/
     keypackages/envelopes/deliveries/waiting/notices; every `waiting` JSON parses, ids exist, sorted
     distinct; group epochs; every envelope's group exists and epoch/kind values valid; token hashes
     unique; signature key lengths 65 where set; release sha256 64 hex.
   * `PRAGMA integrity_check` = ok; `meta.schema_version` matches; sequence values >= max ids;
     verify next several ids in a rolled-back test? For object SQLite query `sqlite_sequence` and
     compare with max; an ordering test on staging proves no reuse.
   * R2 inventory: every `blobs_blob`/`releases_release` key exists in R2 (or for expired blobs
     older 30 days is absent as expected); no missing release object; unreferenced R2 keys are
     reported for cleanup after one day.
   Any failure leaves `meta.import_finalized` unset, load route reports table/key/reason, and traffic
   is not opened. On success set marker, disable load route, nightly export + cron start.
6. **Cutover**: freeze/stop writes on old app (or final delta export/verify) so no rows are missed;
   load steps are repeatable in order; after final verification lift freeze. Keep old app/read-only
   backup for rollback; never load partially and open traffic.

## 6. Backups and export

RULES requires a nightly export of our own (Cloudflare PITR is 30 days in-place only, export is not
importable and omits R2 bytes). Cron reads the object via bounded SQL cursors in chunks (ties to one
consistent read/watermark if needed) and writes a complete manifest + table data (JSON/SQLite) plus
R2 object inventory/checksums to a backup target; write temp then commit marker; retain versions;
separately copy R2 objects. Never put tokens/password hashes in logs; backup is encrypted/access
controlled.
