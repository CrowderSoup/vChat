# vChat data model, storage and migration

This covers the 27 tables created by Django migrations in `server/` (verified by running
`manage.py migrate` against a throwaway SQLite database and reading `sqlite_master`; production is
Postgres via PgBouncer, `server/config/settings.py:112-121`), the object store, and what the Blood
port must keep. Nothing here is code that has been built; schemas are the proposed D1 / Durable Object
(DO) storage to implement. See `HARD-PARTS.md` for why the ownership split is per-group and per-device.

## 1. Original tables (count = 27)

Django application tables (12):

| # | Table | Model source | Purpose / important behaviour |
|---:|---|---|---|
| 1 | `blobs_blob` | `server/apps/blobs/models.py:9-17` | encrypted photo metadata; UUID PK; uploader FK SET_NULL; size; created_at |
| 2 | `devices_device` | `server/apps/devices/models.py:66-109` | one device = one MLS member; token hash unique; signature_key (65-byte BLOB, set once); fcm token; idle_hours; approved_at; revoked_at |
| 3 | `devices_devicelogin` | `server/apps/devices/models.py:112-138` | pending QR/code sign-in; code and user_code unique; status pending/approved/denied/consumed; approved_by; device OneToOne (nullable, unique) |
| 4 | `mls_delivery` | `server/apps/mls/models.py:70-92` | ✓✓ record per (group, message_id); sender user; waiting JSON array of user ids; reached; delivered_at; created_at |
| 5 | `mls_envelope` | `server/apps/mls/models.py:46-67` | one per recipient per MLS message; kind welcome/commit/application; epoch; sender; data BLOB; optional delivery FK; created_at |
| 6 | `mls_group` | `server/apps/mls/models.py:28-35` | group id base64 text PK (max 100); epoch bigint; created_by device SET_NULL; created_at |
| 7 | `mls_groupmember` | `server/apps/mls/models.py:38-43` | (group, device) unique membership |
| 8 | `mls_keypackage` | `server/apps/mls/models.py:14-25` | device key packages; data BLOB; last_resort bool; created_at; index (device,last_resort) |
| 9 | `mls_waiting` | `server/apps/mls/models.py:95-105` | (waiter user, target user) unique "invited before install" |
| 10 | `push_notice` | `server/apps/push/models.py:12-20` | queued test notice per device (title/body/created_at/claimed_at) |
| 11 | `releases_downloadlink` | `server/apps/releases/models.py:41-47` | per-user Obtainium token (unique, plaintext token at rest) |
| 12 | `releases_release` | `server/apps/releases/models.py:10-34` | platform/version unique; version_code; size; sha256; blob_key; filename; created_at |

That is 12 app tables (blobs 1, devices 2, mls 6, push 1, releases 2) plus 15 framework/auth/allauth
tables (users and allauth/auth/admin/session) = 27.

Framework / auth / allauth tables (15):

| # | Table | Purpose |
|---:|---|---|
| 13 | `users_user` | Django custom User: id, password hash, last_login, is_superuser, username unique, first_name, last_name, email, is_staff, is_active, date_joined |
| 14 | `auth_group` | Django auth group (name unique) |
| 15 | `auth_permission` | Django permission (content_type_id, codename, name; unique content_type+codename) |
| 16 | `auth_group_permissions` | group ↔ permission (unique pair) |
| 17 | `django_content_type` | app_label + model unique |
| 18 | `django_admin_log` | admin action log (action_time, user, content_type, object_id, object_repr, action_flag, change_message) |
| 19 | `django_migrations` | Django migration ledger (app, name, applied) |
| 20 | `django_session` | session_key PK, session_data text, expire_date; index expire_date |
| 21 | `users_user_groups` | user ↔ auth group (unique pair) |
| 22 | `users_user_user_permissions` | user ↔ permission (unique pair) |
| 23 | `account_emailaddress` | allauth email rows: user, email, verified, primary; unique (user,email), unique partial primary per user, index email, user |
| 24 | `account_emailconfirmation` | allauth email confirmation (key unique, email_address FK, created/sent) — unused with EMAIL_VERIFICATION=none |
| 25 | `socialaccount_socialaccount` | Pocket ID link: provider, uid, last_login, date_joined, user FK, extra_data JSON; unique (provider,uid), index user |
| 26 | `socialaccount_socialapp` | allauth SocialApp config rows (provider, name, client_id, secret, key, provider_id, settings JSON) |
| 27 | `socialaccount_socialtoken` | allauth social tokens (account/app unique); empty with `SOCIALACCOUNT_STORE_TOKENS=False` |

Full column types, constraints, and indexes observed in the migrated schema (SQLite rendering; Postgres
has native uuid/bool/jsonb/timestamptz and bigserial):

```text
users_user(id integer PK autoincrement, password varchar(128) not null, last_login datetime null,
  is_superuser bool not null, username varchar(150) not null unique, first_name varchar(150) not null,
  last_name varchar(150) not null, email varchar(254) not null, is_staff bool not null,
  is_active bool not null, date_joined datetime not null)
auth_group(id integer PK autoincrement, name varchar(150) not null unique)
auth_permission(id integer PK autoincrement, content_type_id FK content_type not null,
  codename varchar(100) not null, name varchar(255) not null, unique(content_type_id,codename))
django_content_type(id integer PK autoincrement, app_label varchar(100) not null,
  model varchar(100) not null, unique(app_label,model))
auth_group_permissions(id integer PK autoincrement, group_id FK auth_group cascade not null,
  permission_id FK auth_permission cascade not null, unique(group_id,permission_id))
users_user_groups(id integer PK autoincrement, user_id FK users_user cascade not null,
  group_id FK auth_group cascade not null, unique(user_id,group_id))
users_user_user_permissions(id integer PK autoincrement, user_id FK users_user cascade not null,
  permission_id FK auth_permission cascade not null, unique(user_id,permission_id))
django_admin_log(id integer PK autoincrement, object_id text null,
  object_repr varchar(200) not null, action_flag smallint unsigned check>=0 not null,
  change_message text not null, content_type_id FK content_type null,
  user_id FK users_user cascade not null, action_time datetime not null)
django_migrations(id integer PK autoincrement, app varchar(255) not null,
  name varchar(255) not null, applied datetime not null)
django_session(session_key varchar(40) PK, session_data text not null,
  expire_date datetime not null) -- index expire_date
account_emailaddress(id integer PK autoincrement, verified bool not null, primary bool not null,
  user_id FK users_user cascade not null, email varchar(254) not null)
  -- unique(user_id,email); unique(user_id,primary) where primary=1;
  -- index email; index user_id
account_emailconfirmation(id integer PK autoincrement, created datetime not null,
  sent datetime null, key varchar(64) not null unique,
  email_address_id FK account_emailaddress cascade not null)
socialaccount_socialaccount(id integer PK autoincrement, provider varchar(200) not null,
  uid varchar(191) not null, last_login datetime not null, date_joined datetime not null,
  user_id FK users_user cascade not null, extra_data JSON not null)
  -- unique(provider,uid); index user_id
socialaccount_socialapp(id integer PK autoincrement, provider varchar(30) not null,
  name varchar(40) not null, client_id varchar(191) not null, secret varchar(191) not null,
  key varchar(191) not null, provider_id varchar(200) not null, settings JSON not null)
socialaccount_socialtoken(id integer PK autoincrement, token text not null,
  token_secret text not null, expires_at datetime null,
  account_id FK socialaccount_socialaccount cascade not null,
  app_id FK socialaccount_socialapp null)
  -- unique(app_id,account_id); index account_id; index app_id
devices_device(id uuid PK, user_id FK users_user cascade not null, name varchar(80) not null,
  platform varchar(16) not null, token_hash varchar(64) not null unique,
  created_at datetime not null, last_seen_at datetime null, revoked_at datetime null,
  fcm_token varchar(4096) not null default '', fcm_token_updated_at datetime null,
  signature_key BLOB null, approved_at datetime null,
  idle_hours integer unsigned null check>=0) -- ordering -created_at; index user_id
devices_devicelogin(id integer PK autoincrement, device_code_hash varchar(64) not null unique,
  user_code varchar(9) not null unique, name varchar(80) not null, platform varchar(16) not null,
  status varchar(10) not null default 'pending', created_at datetime not null,
  expires_at datetime not null, approved_by_id FK users_user cascade null,
  device_id uuid null unique REFERENCES devices_device ON DELETE SET NULL,
  idle_hours integer unsigned null check>=0) -- index approved_by_id
mls_keypackage(id integer PK autoincrement, data BLOB not null,
  last_resort bool not null default 0, created_at datetime not null,
  device_id FK devices_device cascade not null)
  -- ordering id; index(device_id,last_resort); index device_id
mls_group(id varchar(100) PK, epoch bigint not null default 0,
  created_at datetime not null, created_by_id FK devices_device set null null)
  -- index created_by_id
mls_groupmember(id integer PK autoincrement, device_id FK devices_device cascade not null,
  group_id FK mls_group cascade not null, unique(group_id,device_id))
  -- index device_id; index group_id
mls_envelope(id integer PK autoincrement, kind varchar(12) not null,
  epoch bigint not null, data BLOB not null, created_at datetime not null,
  recipient_id FK devices_device cascade not null,
  sender_id FK devices_device set null null,
  group_id FK mls_group cascade not null,
  delivery_id FK mls_delivery set null null)
  -- ordering id; index(recipient_id,id); index delivery_id/group_id/recipient_id/sender_id
mls_delivery(id integer PK autoincrement, message_id varchar(64) not null,
  waiting JSON not null default [], reached bool not null default 0,
  delivered_at datetime null, created_at datetime not null,
  group_id FK mls_group cascade not null, sender_id FK users_user cascade not null,
  unique(group_id,message_id)) -- index(sender_id,message_id); index created_at; index group_id; sender_id
mls_waiting(id integer PK autoincrement, created_at datetime not null,
  target_id FK users_user cascade not null, waiter_id FK users_user cascade not null,
  unique(waiter_id,target_id)) -- index target_id; index waiter_id
push_notice(id integer PK autoincrement, title varchar(120) not null,
  body varchar(500) not null, created_at datetime not null, claimed_at datetime null,
  device_id FK devices_device cascade not null) -- ordering created_at; index device_id
blobs_blob(id uuid PK, size bigint unsigned not null check>=0,
  created_at datetime not null, uploader_id FK devices_device set null null) -- index uploader_id
releases_release(id integer PK autoincrement, version varchar(40) not null,
  version_code integer unsigned not null check>=0, size bigint unsigned not null check>=0,
  sha256 varchar(64) not null, blob_key varchar(200) not null, created_at datetime not null,
  filename varchar(120) not null, platform varchar(20) not null,
  unique(platform,version)) -- ordering -version_code
releases_downloadlink(id integer PK autoincrement, token varchar(64) not null unique,
  created_at datetime not null, user_id bigint not null unique REFERENCES users_user cascade)
```

All foreign keys in Django are `DEFERRABLE INITIALLY DEFERRED` on SQLite; Postgres uses immediate FK
checks unless deferred. The app relies on cascades: deleting a User cascades Devices, DeviceLogins
(approved_by), Waitings, Deliveries (sender), DownloadLink, allauth rows; deleting a Device cascades
KeyPackages, Envelopes (recipient), GroupMembers, Notices, and nulls Envelope.sender, Group.created_by,
Blob.uploader, DeviceLogin.device (`ON DELETE SET NULL`). Deleting a Group cascades GroupMembers,
Envelopes, Deliveries.

## 2. Proposed D1 schema (global, relational)

D1 is SQLite. Conventions for the new worker (must be enforced in code as well because SQLite does not
enforce varchar lengths):

* Timestamps: `TEXT NOT NULL` UTC in canonical ISO-8601 with fractional seconds (Django's
  `datetime.isoformat()` on UTC, rendered as `...+00:00` for API JSON; preserve `created_at` values
  exactly when migrating). Do not rely on SQLite's loose datetime comparison; compare normalized UTC
  ISO strings or integer epoch ms internally and format at the edge.
* UUIDs: `TEXT` canonical lowercase hyphenated UUID strings. Original `Device.id`/`Blob.id` already are
  UUIDs; keep the same string values in JSON.
* Booleans: `INTEGER NOT NULL CHECK (x IN (0,1))`.
* JSON: `TEXT NOT NULL CHECK (json_valid(x))`; `waiting` is a JSON array of **numeric user ids** —
  preserve user ids so it stays valid.
* Enable `PRAGMA foreign_keys = ON` per connection/migration; write explicit `ON DELETE`/`ON UPDATE`
  matching Django.
* Use `AUTOINCREMENT` where original ids are exposed or used as cursors and must never be reused.
  Seed `sqlite_sequence` to the maximum migrated id for every table. For envelopes specifically see §5.

```sql
-- Authentication identity. Preserve ids, username, password hash, and flags.
CREATE TABLE users_user (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  password TEXT NOT NULL,
  last_login TEXT,
  is_superuser INTEGER NOT NULL DEFAULT 0 CHECK (is_superuser IN (0,1)),
  username TEXT NOT NULL UNIQUE,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  is_staff INTEGER NOT NULL DEFAULT 0 CHECK (is_staff IN (0,1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  date_joined TEXT NOT NULL
);
-- case-insensitive lookup used by create_device/approve_device_login/mls._user:
CREATE INDEX users_user_username_lower ON users_user (lower(username));

-- Django auth/admin tables (required only if Django-compatible admin/permissions/sessions are kept;
-- see QUESTIONS.md). Exact columns/constraints as original:
CREATE TABLE auth_group (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
CREATE TABLE django_content_type (
  id INTEGER PRIMARY KEY AUTOINCREMENT, app_label TEXT NOT NULL, model TEXT NOT NULL,
  UNIQUE (app_label, model)
);
CREATE TABLE auth_permission (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_type_id INTEGER NOT NULL REFERENCES django_content_type(id) ON DELETE CASCADE,
  codename TEXT NOT NULL, name TEXT NOT NULL, UNIQUE (content_type_id, codename)
);
CREATE TABLE auth_group_permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL REFERENCES auth_group(id) ON DELETE CASCADE,
  permission_id INTEGER NOT NULL REFERENCES auth_permission(id) ON DELETE CASCADE,
  UNIQUE (group_id, permission_id)
);
CREATE INDEX auth_group_permissions_group_id ON auth_group_permissions(group_id);
CREATE INDEX auth_group_permissions_permission_id ON auth_group_permissions(permission_id);
CREATE TABLE users_user_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users_user(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES auth_group(id) ON DELETE CASCADE,
  UNIQUE (user_id, group_id)
);
CREATE INDEX users_user_groups_group_id ON users_user_groups(group_id);
CREATE INDEX users_user_groups_user_id ON users_user_groups(user_id);
CREATE TABLE users_user_user_permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users_user(id) ON DELETE CASCADE,
  permission_id INTEGER NOT NULL REFERENCES auth_permission(id) ON DELETE CASCADE,
  UNIQUE (user_id, permission_id)
);
CREATE INDEX users_user_user_permissions_permission_id ON users_user_user_permissions(permission_id);
CREATE INDEX users_user_user_permissions_user_id ON users_user_user_permissions(user_id);
CREATE TABLE django_admin_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, object_id TEXT, object_repr TEXT NOT NULL,
  action_flag INTEGER NOT NULL CHECK (action_flag >= 0), change_message TEXT NOT NULL,
  content_type_id INTEGER REFERENCES django_content_type(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users_user(id) ON DELETE CASCADE,
  action_time TEXT NOT NULL
);
CREATE INDEX django_admin_log_content_type_id ON django_admin_log(content_type_id);
CREATE INDEX django_admin_log_user_id ON django_admin_log(user_id);
-- Preserve rows + SECRET_KEY if existing browser sessions must survive cutover.
CREATE TABLE django_session (
  session_key TEXT PRIMARY KEY, session_data TEXT NOT NULL, expire_date TEXT NOT NULL
);
CREATE INDEX django_session_expire_date ON django_session(expire_date);

-- all-auth (Pocket ID mapping must be preserved so a Pocket ID sub maps to the same user).
CREATE TABLE socialaccount_socialaccount (
  id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, uid TEXT NOT NULL,
  last_login TEXT NOT NULL, date_joined TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users_user(id) ON DELETE CASCADE,
  extra_data TEXT NOT NULL CHECK (json_valid(extra_data)),
  UNIQUE (provider, uid)
);
CREATE INDEX socialaccount_socialaccount_user_id ON socialaccount_socialaccount(user_id);
CREATE TABLE socialaccount_socialapp (
  id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, name TEXT NOT NULL,
  client_id TEXT NOT NULL, secret TEXT NOT NULL, key TEXT NOT NULL,
  provider_id TEXT NOT NULL, settings TEXT NOT NULL CHECK (json_valid(settings))
);
CREATE TABLE socialaccount_socialtoken (
  id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL, token_secret TEXT NOT NULL,
  expires_at TEXT, account_id INTEGER NOT NULL REFERENCES socialaccount_socialaccount(id) ON DELETE CASCADE,
  app_id INTEGER REFERENCES socialaccount_socialapp(id) ON DELETE CASCADE,
  UNIQUE (app_id, account_id)
);
CREATE INDEX socialaccount_socialtoken_account_id ON socialaccount_socialtoken(account_id);
CREATE INDEX socialaccount_socialtoken_app_id ON socialaccount_socialtoken(app_id);
CREATE TABLE account_emailaddress (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  verified INTEGER NOT NULL CHECK (verified IN (0,1)),
  "primary" INTEGER NOT NULL CHECK ("primary" IN (0,1)),
  user_id INTEGER NOT NULL REFERENCES users_user(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  UNIQUE (user_id, email)
);
CREATE UNIQUE INDEX account_emailaddress_primary ON account_emailaddress(user_id) WHERE "primary" = 1;
CREATE INDEX account_emailaddress_email ON account_emailaddress(email);
CREATE INDEX account_emailaddress_user_id ON account_emailaddress(user_id);
CREATE TABLE account_emailconfirmation (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created TEXT NOT NULL, sent TEXT, key TEXT NOT NULL UNIQUE,
  email_address_id INTEGER NOT NULL REFERENCES account_emailaddress(id) ON DELETE CASCADE
);
CREATE INDEX account_emailconfirmation_email_address_id ON account_emailconfirmation(email_address_id);

-- Devices. Row remains in D1 because every request auths by token_hash and user queries need it.
-- DeviceDurableObject (per device, §3) owns key packages, inbox envelopes, notices and SSE sockets.
CREATE TABLE devices_device (
  id TEXT PRIMARY KEY,                         -- canonical lowercase UUID string
  user_id INTEGER NOT NULL REFERENCES users_user(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('android','ios','macos','linux','cli','web')),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT,
  fcm_token TEXT NOT NULL DEFAULT '', fcm_token_updated_at TEXT,
  signature_key BLOB,
  approved_at TEXT,
  idle_hours INTEGER CHECK (idle_hours IS NULL OR idle_hours >= 0)
);
CREATE INDEX devices_device_user_id ON devices_device(user_id);
CREATE INDEX devices_device_fcm_token ON devices_device(fcm_token) WHERE fcm_token <> '';
CREATE INDEX devices_device_approved ON devices_device(user_id, approved_at) WHERE revoked_at IS NULL;
-- Revocation outbox written in the same single UPDATE as revoked_at/fcm_token (D1 has no batch):
CREATE TABLE device_revoked_events (
  device_id TEXT PRIMARY KEY REFERENCES devices_device(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL, created_at TEXT NOT NULL,
  done_at TEXT
);
CREATE INDEX device_revoked_events_pending ON device_revoked_events(created_at) WHERE done_at IS NULL;
CREATE TRIGGER devices_device_revoked AFTER UPDATE OF revoked_at ON devices_device
  WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
    INSERT OR IGNORE INTO device_revoked_events (device_id,user_id,created_at)
    VALUES (NEW.id,NEW.user_id,NEW.revoked_at);
  END;

CREATE TABLE devices_devicelogin (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('android','ios','macos','linux','cli','web')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','consumed')),
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  approved_by_id INTEGER REFERENCES users_user(id) ON DELETE CASCADE,
  device_id TEXT UNIQUE REFERENCES devices_device(id) ON DELETE SET NULL,
  idle_hours INTEGER CHECK (idle_hours IS NULL OR idle_hours >= 0),
  -- internal for the one-statement login_poll consume+create trigger (§2 note)
  issued_token_hash TEXT NOT NULL DEFAULT '',
  consumed_at TEXT
);
CREATE INDEX devices_devicelogin_approved_by_id ON devices_devicelogin(approved_by_id);
CREATE INDEX devices_devicelogin_pending_expires ON devices_devicelogin(status, expires_at);

-- Waiting for an invited person's first device. Key packages + first-upload detection live in
-- DeviceDO; this table is the cross-user lookup/wake fanout list.
CREATE TABLE mls_waiting (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
  target_id INTEGER NOT NULL REFERENCES users_user(id) ON DELETE CASCADE,
  waiter_id INTEGER NOT NULL REFERENCES users_user(id) ON DELETE CASCADE,
  UNIQUE (waiter_id, target_id)
);
CREATE INDEX mls_waiting_target_id ON mls_waiting(target_id);
CREATE INDEX mls_waiting_waiter_id ON mls_waiting(waiter_id);

-- Releases and download links.
CREATE TABLE releases_release (
  id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL
    CHECK (platform IN ('android','macos','linux-x86_64','linux-aarch64')),
  version TEXT NOT NULL,
  version_code INTEGER NOT NULL CHECK (version_code >= 0),
  size INTEGER NOT NULL CHECK (size >= 0),
  sha256 TEXT NOT NULL, blob_key TEXT NOT NULL, created_at TEXT NOT NULL,
  filename TEXT NOT NULL, UNIQUE (platform, version)
);
CREATE INDEX releases_release_latest ON releases_release(platform, version_code DESC);
CREATE TABLE releases_downloadlink (
  id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users_user(id) ON DELETE CASCADE
);

-- Encrypted photo metadata. Quota is enforced atomically (see HARD-PARTS); this table is the
-- authoritative Blob record and id->uploader/size lookup. Add the composite index for the daily sum.
CREATE TABLE blobs_blob (
  id TEXT PRIMARY KEY, size INTEGER NOT NULL CHECK (size >= 0), created_at TEXT NOT NULL,
  uploader_id TEXT REFERENCES devices_device(id) ON DELETE SET NULL
);
CREATE INDEX blobs_blob_uploader_id ON blobs_blob(uploader_id);
CREATE INDEX blobs_blob_uploader_created ON blobs_blob(uploader_id, created_at);

-- D1 has no interactive transactions. Artery's stock D1 service exposes query/rows/run (single
-- statements) and no batch. login_start's pending-count check is a soft limit; enforce it in one
-- INSERT ... SELECT with a subquery count if needed:
--   INSERT INTO devices_devicelogin (...) SELECT ... WHERE
--     (SELECT count(*) FROM devices_devicelogin WHERE status='pending' AND expires_at>?) < 50;
-- login_poll must consume + create Device atomically. With no batch, use one conditional UPDATE
-- plus an AFTER UPDATE trigger that inserts the Device row, or a small Auth DO. A trigger shape:
--   UPDATE devices_devicelogin SET status='consumed', device_id=?new_id,
--         consumed_at=?now, issued_token_hash=?token_hash
--     WHERE device_code_hash=?hash AND status='approved' AND expires_at>?now;
--   CREATE TRIGGER device_from_login AFTER UPDATE OF status ON devices_devicelogin
--     WHEN OLD.status='approved' AND NEW.status='consumed' AND NEW.device_id IS NOT NULL BEGIN
--       INSERT INTO devices_device (id,user_id,name,platform,token_hash,created_at,fcm_token,
--         signature_key,approved_at,idle_hours)
--       VALUES (NEW.device_id,NEW.approved_by_id,NEW.name,NEW.platform,NEW.issued_token_hash,
--         NEW.consumed_at,'',NULL,NULL,NEW.idle_hours);
--     END;
-- Only the UPDATE winner has OLD.status='approved'; a second poll updates 0 rows and inserts no
-- Device. The token is generated in the Worker, only its SHA-256 hash is written, and the plaintext
-- token is returned in the HTTP response, never stored. If the UPDATE changed 0 rows, fetch the
-- login row to return pending/denied/expired. (The added consumed_at/issued_token_hash columns are
-- internal; they do not change API output.)
```

`django_migrations` has no runtime D1 table: it is replaced by Wrangler's D1 migration ledger; all
other framework tables above keep their columns/constraints/indexes so sessions/admin/allauth rows
can migrate unchanged if chosen.

Notes on D1 constraints: SQLite `UNIQUE` treats NULLs as distinct (matching Django/SQLite for nullable
unique fields such as `device_id`), while Postgres also allows multiple NULLs in a unique index. The
partial unique index on `account_emailaddress` is supported by SQLite. `LIKE`/`__iexact` is not case
folding for non-ASCII on SQLite; use `lower(username)=lower(?)` (SQLite lower is ASCII-only) or an
explicit `username_fold` column generated at migration for Unicode usernames, matching Postgres
`iexact` semantics as closely as possible; test with the existing usernames (`aaron`, `AveryQuinn`,
`vchat-test-1`).

## 3. Proposed Durable Object schemas (per group and per device)

Authoritative state that needs a lock/transaction moves into Durable Objects with SQLite storage.
D1 holds the global/auth/release/blob indexes. `DO` names are stable strings derived from IDs
(`group:<group_id>` / `device:<device_uuid>`) so any Worker can address one.

### GroupDurableObject — one per MLS group (`group_id = base64(MLS group id)`)

Owns `mls_group` (epoch/state), `mls_groupmember`, `mls_delivery`, the per-group outbox to recipient
devices, and typing rate limit state. All epoch checks, membership changes and delivery waiting
updates happen inside this DO's serialized SQLite transaction.

```sql
CREATE TABLE group_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  group_id TEXT NOT NULL UNIQUE,            -- canonical base64, same value clients use
  epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  created_by_device TEXT,                   -- nullable, mirrors ON DELETE SET NULL
  created_at TEXT NOT NULL
);
CREATE TABLE members (
  device_id TEXT PRIMARY KEY,               -- UUID
  user_id INTEGER NOT NULL,                 -- denormalized for waiting/departure queries
  added_at TEXT NOT NULL
);
CREATE INDEX members_user ON members(user_id);

CREATE TABLE deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,     -- preserve migrated Delivery ids if useful
  message_id TEXT NOT NULL,
  sender_user_id INTEGER NOT NULL,
  waiting TEXT NOT NULL CHECK (json_valid(waiting)), -- JSON array of user ids (preserve ids)
  reached INTEGER NOT NULL DEFAULT 0 CHECK (reached IN (0,1)),
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (message_id)                       -- original unique(group_id, message_id); DO is one group
);
CREATE INDEX deliveries_created ON deliveries(created_at);
CREATE INDEX deliveries_sender_message ON deliveries(sender_user_id, message_id);

-- Durable fanout intent, written in the same DO transaction as the epoch/membership change.
-- A group serializes operations and pumps this table in order; DeviceDO dedupes by envelope_key.
CREATE TABLE envelope_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,    -- monotonic group operation sequence
  envelope_key TEXT NOT NULL UNIQUE,        -- e.g. "<seq>:<recipient_device>:<kind>"
  recipient_device TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('welcome','commit','application')),
  epoch INTEGER NOT NULL,
  sender_device TEXT,
  sender_user_id INTEGER NOT NULL,
  sender_handle TEXT,                       -- snapshot; or join D1 at fanout time
  data BLOB NOT NULL,
  delivery_message_id TEXT,                 -- link only when recipient user != sender user
  delivered_to_device INTEGER NOT NULL DEFAULT 0 CHECK (delivered_to_device IN (0,1)),
  created_at TEXT NOT NULL
);
CREATE INDEX envelope_outbox_pending ON envelope_outbox(delivered_to_device, seq);

-- Per (device, group) typing rate limiter. Kept in DO because it is shared across Workers.
CREATE TABLE typing_rate (
  device_id TEXT NOT NULL,
  last_ms INTEGER NOT NULL,
  PRIMARY KEY (device_id)
);
```

Optional view/read model: `/api/delivered` can ask the device's Group DOs (DeviceDO stores the
device's current group ids) or a D1 projection updated by GroupDO; the DO `deliveries` table is the
source of truth. Delivery `waiting` values remain numeric `users_user.id`s; preserve user ids on
migration or rewrite the arrays.

### DeviceDurableObject — one per device (`device_uuid`)

Owns `mls_keypackage`, `mls_envelope` (that device's inbox), `push_notice`, the device's list of
groups (for delivery departure/`/api/delivered` lookup), the per-device envelope sequence, ack outbox,
and live SSE/WebSocket subscribers. Key packages are one-time per device; the DO transaction is the
replacement for `select_for_update` on `KeyPackage`. Inbox IDs are assigned in this DO and must remain
greater than any legacy cursor for this device (see §5).

```sql
CREATE TABLE key_packages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,     -- preserve migrated KeyPackage ids/order
  data BLOB NOT NULL,
  last_resort INTEGER NOT NULL DEFAULT 0 CHECK (last_resort IN (0,1)),
  created_at TEXT NOT NULL
);
CREATE INDEX key_packages_device_last ON key_packages(last_resort, id);
CREATE UNIQUE INDEX key_packages_one_last_resort ON key_packages(last_resort) WHERE last_resort = 1;
-- DeviceDO also keeps a small meta row: legacy_cursor_floor / next_envelope_id if not using AUTOINCREMENT,
-- registered/first_package flags, and migration state.

CREATE TABLE envelopes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,     -- per-device ordered id; seed > max legacy global id (§5)
  group_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('welcome','commit','application')),
  epoch INTEGER NOT NULL CHECK (epoch >= 0),
  sender_device TEXT,                       -- nullable (ON DELETE SET NULL semantics)
  sender_handle TEXT,                       -- may resolve from D1 devices/user; snapshot is fine
  data BLOB NOT NULL,
  delivery_message_id TEXT,                 -- null unless this envelope counts for ✓✓
  created_at TEXT NOT NULL,
  envelope_key TEXT NOT NULL UNIQUE         -- idempotency key from GroupDO outbox
);
CREATE INDEX envelopes_group ON envelopes(group_id);
CREATE INDEX envelopes_created ON envelopes(created_at);
CREATE INDEX envelopes_delivery ON envelopes(delivery_message_id) WHERE delivery_message_id IS NOT NULL;

CREATE TABLE notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  claimed_at TEXT
);
CREATE INDEX notices_unclaimed ON notices(claimed_at, created_at);

CREATE TABLE device_groups (
  group_id TEXT PRIMARY KEY,
  joined_at TEXT NOT NULL
);

-- Ack outbox: /api/ack deletes envelopes locally and records which delivery message ids/groupId
-- must be crossed off in each GroupDO; the Worker flushes these (await normally, alarm retry).
CREATE TABLE delivery_acks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (group_id, message_id)
);

-- Test push timer/notice state (alarm time in DO storage key or here):
CREATE TABLE push_timers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  due_at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'test',
  created_at TEXT NOT NULL
);
```

Notes:

* `key_packages` `last_resort` uniqueness is enforced (only one last-resort package; original
  `key_packages` upload deletes old last-resort and creates one in a transaction). One-time packages
  are popped and deleted inside the same DO SQLite transaction, with retry/fallback inside SQL, not a
  read-then-write in the Worker.
* `envelopes.delivery_message_id` replaces `Envelope.delivery_id` FK for the only use in code:
  `deliveries.acked` finds delivery records by envelopes' delivery links; original `Envelope.delivery`
  is SET_NULL when delivery pruned. Store `delivery_message_id` and resolve `(group_id,message_id)` in
  GroupDO; prune can null it when Delivery is pruned.
* Multiple SSE/WebSocket listeners per device are allowed (existing `live.py` stores a set per device);
  keep per-socket queued event state in hibernatable WebSocket attachments/memory, with wake
  coalescing and the 100-event per-listener cap.
* On device revoke: D1 `devices_device` is updated (`revoked_at`, `fcm_token=''`); the Worker/DO also
  needs to perform the equivalent of `delivery.device_revoked` for every group the device is in
  (`DeviceDO.device_groups` → GroupDO `departed(user_id, group)`), idempotently. Original code called
  this from a Django signal.
* Envelope `sender_handle`/`sender_device` are snapshots in the DO; original sync joins
  `sender__user.username` and returns empty string if sender was deleted (FK SET_NULL). If a device
  row is deleted, D1 lookups can return empty; store sender_device UUID and derive handle via D1 at
  sync time or snapshot at fanout; preserve empty-after-delete semantics.

## 4. Blob storage (DigitalOcean Spaces → R2)

Original (`server/apps/blobs/storage.py:1-92`, `server/config/deploy.yml:54-56,68-69`,
`server/apps/releases/views.py:42-43`):

* Bucket `crowdersoup-vchat` on `https://sfo3.digitaloceanspaces.com`, region `sfo3`.
* Keys: `blobs/<blob-uuid>` for encrypted photos (Terraform/bucket lifecycle deletes after 30 days);
  `releases/<platform>/<filename>` for app releases (retained).
* Photo URLs are short-lived presigned S3 PUT/GET (300 s). PUT signs `ContentLength=size` and
  `ContentType=application/octet-stream`; GET for release sets
  `ResponseContentDisposition: attachment; filename="<filename>"`. The server never handles photo
  bytes in configured production; local/dev uses `/_local_blobs/...`.

Proposed R2: one private R2 bucket (name chosen by owner; preserve `blobs/` and `releases/` key
prefixes exactly so migrated rows/keys and `Release.blob_key` remain valid). Copy existing objects
  before cutover; keep same bytes/ciphertext and ETag/sha256 metadata where relevant. Add R2 lifecycle
  rule deleting `blobs/` objects 30 days after creation; no lifecycle for `releases/` (owner confirm).
  Provide signed capability URLs with the same client contract:
  * either R2 S3 presigned URLs (requires exposing R2 S3 endpoint or a custom R2 domain, and adding that
    origin/path to `web/csp.mjs` `connect-src`; browser CSP currently hard-codes Spaces,
    `web/csp.mjs:22`), or
  * Worker-handled capability URLs on `https://vchat.crowdersoup.com/_blob/...` (signed HMAC token
    with method/key/size/exp, streamed to/from R2); `connect-src` already allows the API origin, so
    existing browser CSP keeps working without adding a bucket origin. Whichever is chosen, photo PUT
    must enforce exact `size`/Content-Type and both URLs must expire in 300 s; release downloads must
    attach the original filename via `Content-Disposition`.
  * `Blob` metadata stays in D1 (`blobs_blob`); `Release`/`DownloadLink` stay in D1. Redemption of
    `GET /api/blobs/<uuid>` stays server-side (checks created_at >= 30 days, auth), never logs signed
    URLs. R2 lifecycle + cron prune replace the bucket lifecycle + `prune_envelopes` Blob delete.
  * Worker request body size/memory limits vs `RELEASE_MAX_BYTES = 200 MiB`
    (`server/config/settings.py:198-199`) must be checked against the Cloudflare plan; see
    `QUESTIONS.md`/`HARD-PARTS.md` for streaming upload of the CI multipart APK.

## 5. Migration: what must move, what may be dropped, IDs and secrets

### Must move (losing or mutating breaks existing clients or an encrypted group)

1. **Users and identity**: `users_user` rows with the same numeric `id`, `username`, `first_name`,
   `last_name`, `email`, `password` hash, flags, dates. Preserve `socialaccount_socialaccount` rows
   (`provider`, `uid` = Pocket ID `sub`, `user_id`) so Pocket ID logins resolve to the same user;
   `User.username` is the vChat handle shown to people and used in MLS credentials (`handle/deviceId`
   in `core` identity), so changing a username or id breaks existing groups/handles. Preserve
   `users_user_groups`/permissions and `account_*` if admin/allauth retained.
2. **Devices**: same UUID `id`, `user_id`, `name`, `platform`, `token_hash` (SHA-256 of the existing
   long-lived bearer token), `created_at`, `last_seen_at`, `revoked_at`, `signature_key` bytes,
   `fcm_token`/`fcm_token_updated_at`, `approved_at`, `idle_hours`. Existing installed apps must keep
   authenticating with their current tokens and appearing at the same device IDs in
   `/api/users/<handle>` (the device id is embedded in MLS credentials and `meta` of every client).
3. **Pending sign-ins**: active unexpired `devices_devicelogin` rows (same `device_code_hash`,
   `user_code`, status, approved_by, expiry, idle_hours). Pending codes are short-lived (10 min);
   dropping them only forces a restart on a phone showing a code, but preserve if cheap.
4. **Key packages**: every `mls_keypackage` row (bytes, `last_resort`, `created_at`, ordering id) for
   every active device. A claimed one-time package was already deleted; never re-create or reissue
   one already claimed. Last-resort packages are reusable; one per device.
5. **Groups, members and epochs**: `mls_group` (`id`, `epoch`, `created_by_id`, `created_at`),
   `mls_groupmember` pairs. Epoch is the ordering fence between clients; losing or rolling it back can
   make two devices accept conflicting commits or make all retries 409 forever.
6. **Envelopes**: every `mls_envelope` row including **exact `id`, ordering, recipient, group, kind,
   epoch, sender, data bytes, delivery link, created_at**. Clients store the last processed envelope
   id as a local sync cursor (`core/crates/vchat-core/src/client.rs:1615-1635`). New per-device
   sequences must start above the maximum old global envelope id (or preserve old ids and seed
   `sqlite_sequence` for every device to at least the global max old id) so an old cursor never hides
   future envelopes. Do not drop unacknowledged envelopes; preserve even delivery-linked ones until
   ack/prune.
7. **Deliveries**: `mls_delivery` rows (`message_id`, `sender_id`, `waiting` JSON numeric user ids,
   `reached`, `delivered_at`, `created_at`, group); preserve user ids so `waiting` stays meaningful.
   Delivery is only ✓✓ metadata, but losing a not-yet-delivered record loses ✓✓ permanently for a
   message whose envelope may already have been acked/pruned; losing waiting entries can prematurely
   set ✓✓. Keep delivered records within 30 days (core only asks about messages received within 30
   days, `client.rs:1543-1562`).
8. **Waiting invites**: active `mls_waiting` rows (waiter/target user ids) so a first device upload
   wakes inviters and deletes the rows exactly as before.
9. **Unclaimed notices**: `push_notice` rows with `claimed_at IS NULL` (and IDs if client-visible;
   title/body/created_at) so pending test pushes still arrive. Claimed notices may drop.
10. **Blobs and releases metadata**: `blobs_blob` rows within retention (preserve UUID, uploader,
    size, created_at; and corresponding R2 objects under `blobs/<uuid>`), `releases_release` rows
    (platform, version, version_code, size, sha256, blob_key, filename, created_at; corresponding
    objects under `releases/...`), and `releases_downloadlink` rows (same `token` plaintext and user;
    these are the signed/Obtainium links users already have).
11. **Sessions/CSRF/secret if preserving logins**: to keep existing browser sessions and signed links
    working across the cutover, keep the same `SECRET_KEY` (or accept sign-out), migrate
    `django_session` rows unchanged and preserve allauth OIDC/session data; password hashes are
    Django `pbkdf2_sha256$...` strings to verify if admin/login retained. If sessions are dropped,
    browsers must sign in to Pocket ID again (admin `/link` too); record as a deliberate cutover
    decision in QUESTIONS.md. `DownloadLink` tokens are not hashed and must be kept as strings.
12. **Existing URLs**: same hostnames (`vchat.crowdersoup.com`, `chat.crowdersoup.com`), same paths,
    same cookies names/attributes when preserving sessions, same download link tokens; any change
    breaks installed clients or bookmarks.

### May be dropped (with owner confirmation)

* `django_migrations` (replaced by Worker/D1 migration ledger) and `django_content_type`,
  `django_admin_log`, auth permission/group tables **if** the Django admin/permission routes are not
  reproduced; if keeping admin parity they must move.
* `socialaccount_socialtoken` (empty: `SOCIALACCOUNT_STORE_TOKENS=False`,
  `server/config/settings.py:140`), `account_emailconfirmation` (unused: verification none),
  `socialaccount_socialapp` (provider configured from env `SOCIALACCOUNT_PROVIDERS`, not DB; only
  needed if DB rows exist).
* `DeviceLogin` rows expired >1 day (the app deletes them on next `login_start`,
  `devices/views.py:63`); consumed/denied rows can be dropped after expiry.
* Envelopes and Delivery records older than 30 days; Blob rows/objects older than 30 days (bucket
  lifecycle and `prune_envelopes` already intend this, `apps/mls/management/commands/prune_envelopes.py:8-25`);
  claimed `push_notice` rows; expired `django_session` rows.
* Old `django_session` rows if owner accepts re-login.
* Any malformed/local `var/` blobs.

### Ordering/atomicity for the migration

* Freeze writes or copy in a controlled maintenance window; snapshot Postgres; load D1 in FK order
  (users, auth, allauth, devices, device_logins, waiting, blobs, releases, link), then DO state in
  this order: per-device key packages/envelopes/notices (preserve envelope ids globally and seed each
  DeviceDO sequence to max legacy id), per-group state/members/deliveries/outbox-empty. Verify counts
  and a checksum of envelope/keypackage bytes per device before opening traffic. Copy Spaces objects
  to R2 before pointing `blob_key` URLs; verify sizes/sha256 on releases and object existence for
  recent blobs. Existing tokens are SHA-256 hashes so they continue to work without reissuing tokens.
* Keep old server read-only/available for rollback until the new worker has passed contract/e2e;
  after cutover, old process must not write to Postgres again. Do not keep any plaintext secrets in
  migration outputs; never copy `.env`, `.kamal/secrets` or secrets to docs/tests.
