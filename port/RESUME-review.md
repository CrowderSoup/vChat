# Review of 2026-12-27: where vChat stands

Findings: `vSuite-blood/reviews/2026-12-27.md`. Nothing was pushed or deployed.

## Done

| Finding | Commit | What changed |
|---|---|---|
| M7 | 43e6479 | a sign-in with a changed name updates `first_name` and `display_name` together; `move.py back` derives `display_name` for accounts that already differ |
| S6 | bb6ee9d | the sign-in cookie is `__Host-vchat_oidc_trip` over https (plain name on local http) |
| M13 | 84a976b | `move.py reset` and `/api/_load/reset` empty a started load; refused for good after finalize, also when closed |
| M15 | 8a82bb2 | `move.py` splits on newlines only, in `load` and in `back` |

All four were real, and each test failed before its fix. M7 and S6 are in `test.mjs` (section "FIX5 sign-in").
M7, M13 and M15 are in `move/rehearse.py`: an existing person signs in with another name, a name holds
U+2028 and U+0085, and a newer export replaces a started load.

## After the review: M14, M19 and the trial on Cloudflare (`vSuite-blood/trial/small/REPORT.md`)

| Point | Commit | What changed |
|---|---|---|
| B | aa38ad6 | the move tool says its own name; the rehearsal refuses Python's like Cloudflare does |
| C | 1817e08 | 8 files at a time, 500 rows a step, everything checked once while closed |
| F | 293fc9d | `move/export_now.py`: the nightly export right after opening; one lock with the timer |
| 4 | 1dc8f50 | `--missing-ok` for a photo whose upload never finished, both ways; `back` 8 files at a time |
| D, E, 4 | 1dc8f50 | `port/CUTOVER.md` in the order of the rehearsal |
| M14 | f81c043 | `move/restore.py`, `port/RESTORE.md`, `move/rehearse_restore.py` (fails without each of its four protections) |

On the last commit: `node test.mjs` 55 passed; `node dev/compare.mjs` 43 the same, 0 different; `python3 move/rehearse.py` and `python3 move/rehearse_restore.py` passed.

## After the second trial (`vSuite-blood/trial/small2/REPORT.md`)

| Point | Commit | What changed |
|---|---|---|
| 1 | 02bcfd1 | the local bucket refuses an empty list cursor like R2 (`dev/as_cloudflare.mjs`); the app never sent one |
| 2 | 9608880 | `verify_back`: a row made on a whole second. The way there and the restore compare a text with itself, and vHub brings every time to one form first: no other place has it |
| 3 | a055bfe | the export reads by rows and bytes (500 rows, 512 KB) and makes the digest outside the object (section EXPORT-20K) |
| 4 | the commit after | measured times in `port/CUTOVER.md` |

On the last commit: `node test.mjs` 56 passed; `node dev/compare.mjs` 43 the same; both rehearsals passed. The new export hasn't run on Cloudflare. Making the snapshot is still one call, since it is the one moment in time: 46 ms for 20,000 messages here, and it grows with the rows.

## Review 2026-12-28 (small review)

| Finding | Commit | What changed |
|---|---|---|
| C1 | 1757836 | cleanup takes exports' 30-day/newest-3 retention first; expired photos are tombstoned at prune and deleted in bounded chunks of 50 after a fresh reference check, without the unknown-object guard; the guard stays only for bucket objects no row or tombstone names, so a bad listing refuses once and deletes neither kind's files. `node test.mjs` section CLEAN-2 covers 200 expired photos of 300, exports before a refusal, and 150 missing rows out of 300 refusing and deleting nothing; schema migration 5 adds `expired_blobs` |

On 1757836: `node test.mjs` 57 passed. Follow-up test adaptation 8b05a3c: `node dev/compare.mjs` 43 same; `move/rehearse.py` and `move/rehearse_restore.py` pass (the restore rehearsal expects B3 to fail the backup for its unfinished photo object, and treats `expired_blobs` as scheduler state not exported).

## Open

- An old fault in the clients, also in the live app: last-resort key packages are refused by every client (`UnsupportedExtension`), so nobody can start a chat with a device that has run out of one-time ones. `port/RESTORE.md`, "What happens to the chats". Not changed: it needs a new release of the apps.
- `Mls_epoch` follows a member after a restore: confirmed by Aaron on 2026-12-28 (`port/RESTORE.md`).
- `reset` empties the tables but not the new bucket. Files copied for the earlier export stay there; the next `copy`
  and `verify` check every file the old server has, not extra ones.
