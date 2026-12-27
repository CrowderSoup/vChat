# vChat move, copy, verify, finalize, close and back

`worker/move/` is the operator tooling for moving live vChat between old
Django/Postgres + Spaces and the Blood Worker + SQLite Durable Object + R2,
and for going back by copying the complete state.

| File | Purpose |
|---|---|
| `move.py` | Resumable steps: `export`, `copy --phase live|final`, `load --mapping`, `reset` (gives up a started load so a newer export can be loaded; only before `finalize`), `verify`, `finalize`, `status`, `close`, `reopen`, `back [--dry-run]`. |
| `export_postgres.py` | Reads old Postgres in **one** `REPEATABLE READ READ ONLY` transaction, writes NDJSON + chained SHA-256 digests + every sequence, validates schema. |
| `worker_harness.mjs` | Local rehearsal Worker in Miniflare, a small S3 HTTP bridge to its R2 binding, and a fake OIDC provider for Antigen sign-up. |
| `rehearse.py` | One-command local Postgres + MinIO + real Django + real `vchat-cli` rehearsal, including going back and moving forward again. |
| `WAYBACK.md` | Exact complete-state way back and what the rehearsal proved. |

## One-command rehearsal

From the repository root:

```sh
python3 worker/move/rehearse.py
```

It self-bootstraps missing `psycopg`/`boto3` through `uv`, finds or builds the
real `vchat-cli` from this worktree's `core/` (or `VCHAT_CORE`), and checks
Node/miniflare, Docker's MinIO image, Postgres tools, and the old Django venv
**before** starting any service. Missing pieces are listed clearly and stop
before anything starts. `MOVE_KEEP_TMP=1` keeps logs/state on failure.

## Environment (operator laptop only, never committed)

```sh
export SOURCE_DATABASE_URL='postgres://...'
export OLD_S3_ENDPOINT='https://sfo3.digitaloceanspaces.com'
export OLD_S3_REGION='sfo3'
export OLD_S3_BUCKET='...'
export OLD_S3_ACCESS_KEY_ID='...'
export OLD_S3_SECRET_ACCESS_KEY='...'
export R2_ENDPOINT='https://<account>.r2.cloudflarestorage.com'
export R2_REGION='auto'
export R2_BUCKET='...'
export R2_ACCESS_KEY_ID='...'
export R2_SECRET_ACCESS_KEY='...'
export VCHAT_NEW_SERVER='https://chat-api.crowder.cloud'
export LOAD_KEY='...'
```

`PG_BIN` can point at a PostgreSQL bin directory for `pg_dump` on the way back.

## State and resumability

`--state DIR` holds: `export/` (snapshot), `mapping.json`, `load_progress.json`,
`bucket.json` (copy fingerprints/hashes), `verify.json`, `finalized.json`,
`closed.json`, `backups/old-postgres-*.dump`, `back_dry_run.json`, `back.json`.

Every forward step repeats safely: `load` retries batches idempotently and
resumes at its row index; `copy --phase final` skips unchanged source objects
and copies only changed/new keys. `back` is idempotent enough to rerun after a
failure before the old server starts; it takes a fresh dump each time.

## Mapping, export format and verification

Mapping JSON has `issuer`, `links: [{account_id, sub}]`, optional `no_link:
[account_id]`; every account must be covered. Exports use the shared
`vSuite-blood/common/backup/FORMAT.md` directly (`version: 1` latest with
`manifest_sha256`, manifest `version: 2`, table `row_digest`, piece
`file_sha256`), checked by `check_export.py` in the tests. Export only ever
writes under `exports/`; a test compares every other bucket key and bytes
before/after both a successful and failed export.

Old Postgres export tolerates only the expected old-schema gap
`push_notice.timer_id` (null); any other missing table/column fails. `verify`
and `finalize` compare live old Postgres in a fresh `REPEATABLE READ` read-only
transaction, the live old bucket and new object/R2; `finalize` runs the full
verification itself. After finalize, forward commands refuse with no force flag.

Measured local rehearsal (20k envelopes, 300 blobs, real CLI): live export
0.98s, live copy 6.42s, final export 1.08s, final copy 2.01s, load (interrupt +
resume) 2.84s, verify 4.74s, finalize 5.76s; post-switch changes 5.54s;
close + back dry-run + dump + back transaction/copy/both-way verify 12.93s;
chat on old Django after back 8.57s; second forward move + chat 22.20s.
