# vChat move, copy, verify, finalize and way back

`worker/move/` is the operator tooling for moving the live vChat from old
Django/Postgres + Spaces to the Blood Worker + SQLite Durable Object + R2.

| File | Purpose |
|---|---|
| `move.py` | Resumable steps: `export`, `copy --phase live|final`, `load --mapping`, `verify`, `finalize`, `status`, `wayback`. |
| `export_postgres.py` | Reads old Postgres in **one** `REPEATABLE READ READ ONLY` transaction, writes NDJSON + chained SHA-256 table digests + every sequence. Also validates schema. |
| `worker_harness.mjs` | Local rehearsal Worker in Miniflare plus a small S3 HTTP bridge to the same R2 binding. |
| `rehearse.py` | Full local Postgres + MinIO + Django + real vchat-cli rehearsal. |
| `WAYBACK.md` | What can and cannot go back to the old server after opening (MLS epochs). |

Run with Python dependencies `psycopg` and `boto3` (for example
`uv run --with psycopg --with boto3 python worker/move/move.py …`).

## Environment (kept on the operator laptop, never committed)

```sh
# old source
export SOURCE_DATABASE_URL='postgres://...'
export OLD_S3_ENDPOINT='https://sfo3.digitaloceanspaces.com'
export OLD_S3_REGION='sfo3'
export OLD_S3_BUCKET='...'
export OLD_S3_ACCESS_KEY_ID='...'
export OLD_S3_SECRET_ACCESS_KEY='...'
# new destination (Cloudflare R2 S3 endpoint)
export R2_ENDPOINT='https://<account>.r2.cloudflarestorage.com'
export R2_REGION='auto'
export R2_BUCKET='...'
export R2_ACCESS_KEY_ID='...'
export R2_SECRET_ACCESS_KEY='...'
# new Worker
export VCHAT_NEW_SERVER='https://chat-api.crowder.cloud'
export LOAD_KEY='...'
export CRON_KEY='...'      # only used by wayback to make a fresh new export
```

## State and resumability

Everything lives in `--state DIR`:

- `export/` — final/live snapshot (`manifest.json`, `<table>.ndjson`, `sequences.ndjson`)
- `mapping.json` — reviewed account mapping used by `load`
- `load_progress.json` — per-table batch offsets for resuming `load`
- `bucket.json` — per-object source fingerprint + SHA-256, for resuming `copy` and copying only changes in `final`
- `verify.json` — last verification summary
- `finalized.json` — baseline marker written by `finalize`

Every step can be repeated. `load` retries batches idempotently and resumes at
the recorded row index after a crash; `copy` skips source objects whose
ETag/size/SHA-256 are already copied and present, so `--phase final` copies
only changed/new objects. An export is built in a sibling temporary directory
and renamed into place.

## Mapping file

```json
{
  "issuer": "https://id.crowder.cloud",
  "links": [
    {"account_id": 1, "sub": "antigen-sub-1"},
    {"account_id": 2, "sub": "antigen-sub-2"}
  ],
  "no_link": [3, 4]
}
```

Each link may override `issuer`. Every account must be covered by a link or
`no_link`; the load route rejects duplicate links, duplicate subs, unknown
accounts and uncovered accounts. `no_link` is for accounts that stay unlinked
until linked by hand (`vchat-ops link-account`).

## Export schema rules

`export_postgres.py` selects old Django tables into object column order:

- `users_user` becomes `accounts`, deriving `handle_fold = lower(username)` and
  `display_name = first_name or username`.
- A missing table or unexpected missing column stops the export with an error.
- The only tolerated old-schema gap is `push_notice.timer_id` (written as null).
- All reads happen in the same `REPEATABLE READ` transaction, checked with
  `SHOW transaction_isolation`; sequences are read in that transaction too.

## Verify and finalize

`verify` does all of the following before returning success, and `finalize`
runs the same verification again itself before calling the object's finalize:

1. object-side load verification (`/api/_load/verify`, not finalizing) — counts,
   digests, sequences, FKs, unmapped accounts, every R2 blob exists with size,
   every R2 release exists with size and SHA-256;
2. live old Postgres in a fresh `REPEATABLE READ READ ONLY` transaction:
   every table count + canonical SHA-256 digest and sequences compared with
   `/api/_load/digest` on the new object (and mapping account links);
3. live old bucket vs new bucket: every old object is downloaded and SHA-256
   checked against the new bucket, and every `blobs_blob` / `releases_release`
   row is checked for existence/size/checksum (releases SHA-256 too).

It never trusts the export files or the copy inventory alone. Omitting a
row, omitting a blob, or changing one byte makes it fail and refuse to open.

After finalization every move/load command refuses to run (`finalized` check,
no `--force` option); `status` and `wayback` remain available.

## Rehearsal

```sh
MOVE_KEEP_TMP=1 uv run --with psycopg --with boto3 python worker/move/rehearse.py
```

It starts a private Postgres, a MinIO container (`MINIO` image), the old
Django server with the real `vchat` CLI built at `vChat/core/target/debug/vchat`,
and the new Worker. The last successful run verified:

- 5 real CLI devices chatting before and after the switch, a message waiting
  at cutover plus a photo and an invite, 20,000 envelopes, 300 blob objects,
  a release, notice and waiting row;
- live copy then final copy changed only the 2 live-mutated objects and
  skipped 300 unchanged;
- load was SIGKILLed mid-table and resumed from progress;
- verify refused an omitted row, an omitted blob, and a one-byte change in
  new R2;
- missing unexpected column/table failed export; the expected `timer_id` gap
  passed;
- wayback exported post-switch rows/objects and reported MLS epochs unsafe;
- all move commands refused after finalize.

Measured local timings (20k envelopes / 300 objects): live export 0.80s,
live copy 4.61s, final export 0.79s, final copy 1.29s, load (cold + interrupt
+ resume) 2.14s, verify 4.40s, finalize (full verify again + open) 5.12s,
wayback 2.27s. Production will add network latency for Postgres/Spaces/R2.
