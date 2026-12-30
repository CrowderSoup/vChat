# Moving vChat: from Django, Postgres and Spaces to the Worker, its Durable Object and R2

Follow it from top to bottom. `python3 worker/move/rehearse.py` runs these same commands in this order, against the real old Django and real clients on
made-up data, and also what must be refused, the way back, and moving a second time. More about each command: `worker/move/README.md`; the way back: `worker/move/WAYBACK.md`.

**What protects you.** Until step 6 the new app answers 503 to everybody. It opens only after every row, sequence and file was compared with the old side, and after that it can never be
loaded again; there is no force option. The old database and bucket are only read, and stay until two weeks after the move. Phones keep what is typed while it is closed and send it afterwards.

## How long it is closed

| | first copy (nobody waits) | closed: export, last copy, load, finalize |
|---|---:|---:|
| **measured on Cloudflare**, second trial, 2026-12-28: 20,000 messages, 300 photos | 50 s | **20 to 22 s** (0.7 + 2.1 + 10.8 + 6.0) |
| the first trial, 2026-12-27, before the changes below | 389 s | 143 to 155 s |
| 50,000 messages, 1,500 photos, **estimated** | 195 s | **61 s** (2.0 + 4.7 + 25.0 + 29.2) |

Files go eight at a time now, a step loads 500 rows, and everything is compared once instead of twice while people wait: `finalize` does all of it itself. **The estimate** is
`VCHAT_DELAY=1 VCHAT_ENVELOPES=50000 VCHAT_PHOTOS=1500 worker/move/rehearse.py`: the real programs against the local Worker, where every answer to the laptop takes 180 ms, a file written 900 ms and one read 100 ms, as the trial saw them.
For the measured size it said 25 s closed (20 to 22 measured) and 40 s for the first copy (50 measured), so expect the first copy to take longer than it says. It has one message to a row; 50,000 waiting is far more than there will be, since the server only holds what a device hasn't fetched yet. Photos from the last 30 days count most.

That is the programs. By hand come stopping (3 minutes), the look in step 6 (10), the export and backup in step 7 (5 to 15) and the names (5). Tell people **30 to 45 minutes**.

Also measured there: a photo whose upload was cut off costs 6.5 s more (`finalize` refuses once); close 0.5 s, `back --dry-run` 71 s, `back` 83 s with 301 new photos, reopen 0.8 s; a restore from the backup 63 s.
Most of both `back` times was the app's export, which read ten rows at a time then: `export_now.py` took 132 to 633 s. It reads by size now: 20,000 messages took 59 s before and take 3 s now, on the laptop with 25 ms
for each call to the object. **Not measured on Cloudflare since.**

## 1. Days before (nobody waits)

- [ ] `node test.mjs`, `node dev/compare.mjs`, `python3 move/rehearse.py` and `python3 move/rehearse_restore.py` (in `worker/`) pass on the commit that is deployed.
- [ ] The Worker is deployed with an empty bucket `vchat-files`, and with its secrets: `SIGNING_KEY`, `FCM_SERVICE_ACCOUNT`, `RELEASE_UPLOAD_KEY`, `LOAD_KEY`, `CRON_KEY`, `OPS_KEY`,
      `OIDC_CLIENT_SECRET`, `SENTRY_DSN`; and `OIDC_ISSUER`, `OIDC_CLIENT_ID` set. The object makes its own tables.
- [ ] `chat-api.crowder.cloud` and `chat.crowder.cloud` are new names, so they point at the new Worker already: `/healthz` says `ok` and `/api/me` 503. The old names, `vchat.crowdersoup.com` (what the phones use) and
      `chat.crowdersoup.com`, still point at the old server, with a DNS time to live of 5 minutes or less.
- [ ] The mapping (`{"issuer", "links": [{"account_id", "sub"}], "no_link": [ids]}`) names every account, also one without an email. One that is missing stops the load. A `no_link` account is linked by hand later (`vchat-ops.mjs link-account`).
- [ ] Two temporary keys: one that may read the old Spaces bucket (and write, for the way back), one for `vchat-files` (Object Read & Write).
- [ ] The home server's backup works, and its private key is at hand.

Don't count on an extra schedule for anything here: one that is deployed 3 minutes ahead never ran at Cloudflare; it takes **20 minutes**, and that would be closed time. Step 7 needs none.

## 2. Terminal (nobody waits)

bash, on the laptop. `private.py` gives a folder that nobody else can open and that is removed when you leave its shell: the exports are everybody's names, devices and who talks to whom.
**Stay in this shell from the first copy until step 8**: without the folder, the first copy starts again. Lasting several days? Then a folder of your own with `mkdir -m 700`, on an encrypted disk, and `rm -r` it in step 8.

```sh
cd ~/Projects/git.crowdersoup.com/CrowderSoup && export ROOT=$PWD
python3 vSuite-blood/common/backup/private.py          # a new shell; now you are in $PRIVATE
cd $ROOT/vChat-blood
export SOURCE_DATABASE_URL=postgres://...
export OLD_S3_ENDPOINT=... OLD_S3_REGION=... OLD_S3_BUCKET=... OLD_S3_ACCESS_KEY_ID=... OLD_S3_SECRET_ACCESS_KEY=...
export R2_ENDPOINT=... R2_REGION=auto R2_BUCKET=vchat-files R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=...
export VCHAT_NEW_SERVER=https://chat-api.crowder.cloud LOAD_KEY=...
move() { uv run -q --with psycopg --with boto3 python worker/move/move.py "$@" --state "$PRIVATE/vchat"; }
move status            # {"finalized": false, "closed": false}
```

## 3. First copy (people go on chatting; about 4 minutes for 1,500 photos)

```sh
move export
move copy --phase live
```

Stopped halfway? The same command goes on from there. Do it again the same evening if it was days ago: only what is new is copied.

## 4. Close the old app (**people wait from here until step 8**)

In the old app's folder: `kamal app stop`. Check that `kamal app containers` shows nothing running and `https://vchat.crowdersoup.com/healthz` doesn't answer. The old database and bucket stay on. If something still writes there,
step 6 sees it and refuses.

## 5. Export, last copy, load (13 s measured for 20,000 messages; 32 s estimated for 50,000)

```sh
move export
move copy --phase final
move load --mapping /path/to/reviewed-mapping.json
```

Stopped halfway? The same command goes on from there. The mapping misses an account? Add it and run `load` again. A newer export after a load was started: `move reset`, then these three again.

## 6. Verify and open (6 s measured with 300 photos; 29 s estimated with 1,500), then look

```sh
move finalize
```

It compares the old database and both buckets with the new side, then the object checks itself, and only then it opens, in one call. It has to end with `finalized`. There is no need for `move verify` before it: that is the same work twice.

- **`--missing-ok blobs/ID`** in the message: the row of a photo whose upload was cut off, so the file never existed; expect a few. Look at the list, then run it again with what it says, and **write the ids down**.
- **a table or file differs**: the app stays closed. `move export`, `move copy --phase final`, `move reset`, `move load`; twice the same means a fault: "Not going on".

The new address is open now; the phones still ask the old name. Look:

- [ ] with a line in `/etc/hosts` for `vchat.crowdersoup.com` at the new Worker's address: a CLI that was signed in before (`vchat sync`) gets its waiting messages, and can send one to another.
- [ ] sign in in a private window at `https://chat.crowder.cloud`, let that device in, and see a photo from before.
- [ ] `node worker/ops/vchat-ops.mjs list-users` shows everybody, and `jobs` no failures.

## 7. The first export and the backup (don't skip it)

<!-- The same command and the same words in every app's runbook. -->
```sh
python3 worker/move/export_now.py --url $VCHAT_NEW_SERVER --bucket vchat-files          # and LOAD_KEY, R2_* from step 2
```

It asks the app for its nightly export now, waits until it is published (a minute, plus the export: some seconds) and checks it with `check_export.py`. After a deploy the minute timer needs about 100 s for its first run: don't deploy in between.
It has to end with
`export ok: vchat run=…`. `the export failed`: read why, and run it again; two never run together.

Then on the home server `"enabled": true` for `vchat` in `/etc/vsuite-backup/apps.json`, and the rest of "Switching an app on" in `vSuite-blood/common/backup/README.md`, until it says `vchat: ok` with that run and `backup ok`.

**Until here everything can be dropped, and only the test messages are lost. After step 8 going back takes the whole last section. Aaron says go.**

## 8. The names

1. `vchat.crowdersoup.com`, then `chat.crowdersoup.com`, to the new Worker; remove the line from `/etc/hosts`. Phones and computers find it by themselves and send what they kept. **People can go on.**
2. Check a real phone: a message both ways, a photo, and a push while the app is closed.
3. In a browser everybody signs in once more, with Antigen. Who uses vChat at the old browser address keeps it there: its chats can't follow to the new one (`port/ADDRESSES.md`).

Afterwards: watch the errors for half an hour; `exit` the private shell; revoke the two keys, but be able to make them again for two weeks; commit `"enabled": true` in `common/backup/apps.json`; look the next morning
whether the night's export and backup ran. The old server stays stopped, its database and bucket untouched, for two weeks.

## Not going on (before step 8)

Before step 6 there is nothing to undo: start the old app. After step 6: `move close`, `vchat` in the backup to `false` again, then start the old app. **A device that wrote through the new app in step 6 may be ahead of the old server**; use only test devices there, or
do the whole way back. An app that was opened can't be loaded again: the next try needs an empty object and bucket, which is a Worker with another name (`VCHAT_WORKER_NAME`, `VCHAT_FILES_BUCKET`).

## Going back (after step 8, up to two weeks; people wait throughout)

Everything goes back, not only what is new: the phones' chats have moved on, and the old server has to know exactly what the new one knows. Prepare the terminal as in step 2, with an empty folder.

1. `move close`. 503 for everybody; jobs, push and live connections stop, and the object refuses every write, also of a request that was under way. The old app stays stopped.
2. `move back --dry-run` shows the plan and who signed up with Antigen since. Unfinished photos are named, as in step 6: add the same `--missing-ok`, also to the next command.
3. `move back`. It saves the old database first (`pg_dump`), replaces vChat's tables in one transaction, raises the sequences, copies new files to Spaces without deleting any, and compares both sides again. **Copy the dump out of `$PRIVATE`** if you want to keep it longer than the shell.
   If it fails, don't start the old app: put right what it says and run it again.
4. Start the old app; check two phones; then the names back, and `vchat` in the backup to `false`.

Changed your mind after closing: `move reopen`. Never with the old app running.

**Doesn't come along:** who only exists in Antigen keeps devices that work, but can't sign in to the old site, which only knows Pocket ID; the command names them. Browser sessions.
