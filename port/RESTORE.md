# vChat back from its backup

For when the Durable Object or the bucket is lost or damaged. The steps for every app, the form of the command and what it checks are in
`vSuite-blood/common/backup/README.md`, "Restoring an app to Cloudflare". Here is only what is vChat's own.
`worker/move/rehearse_restore.py` does all of this on this computer with real clients: export, everything lost, restore, and then who can still talk to whom.

**Read "What happens to the chats" first.** Messages are end-to-end encrypted, and the phones are ahead of a backup. A restore is safe for what
people wrote, but some chats have to be started again by hand, and the server can't tell which.

## How old the data is

The export is made at 03:00 UTC and the backup fetches it afterwards, so what comes back is **up to a day old, plus the time until that backup ran**.
The backup alarms when an export is older than 36 hours. There is no other way back in time: the app has none built in for its object. So if the object still answers, first
`worker/move/move.py close`, and see whether what is wrong can be put right there.

## Steps

1. Deploy a second Worker: `VCHAT_WORKER_NAME=vchat-2`, `VCHAT_FILES_BUCKET=<new, empty bucket>`. Its object is new and empty, and it answers 503. Set its secrets; none are
   in the backup: `SIGNING_KEY` (may be new), `LOAD_KEY`, `CRON_KEY`, `OPS_KEY`, `RELEASE_UPLOAD_KEY`, `FCM_SERVICE_ACCOUNT`, `OIDC_CLIENT_SECRET`, `SENTRY_DSN`. It is reached at its own `workers.dev` address until step 5.
2. The one command. It refuses an object in which anything was ever written and a bucket with one file; there is no force option.
   ```sh
   LOAD_KEY=... python3 worker/move/restore.py --backup /var/backups/vsuite-offsite --identity KEY --target worker=https://vchat-2.<account>.workers.dev,bucket=NEW_NAME
   ```
   A photo whose upload never finished has a row and no file. The command names it, and goes on with `--missing-ok blobs/ID`. It ends with `RESTORED vchat from <moment>`. If it
   stops halfway, take another new Worker and bucket (`vchat-3`) and begin again.
3. **Before the names point there, sign out again what was signed out since the backup.** The restore undoes it: a lost or sold phone, whose key was refused, **gets in again, and the
   owner's other devices add it to every chat** as soon as they sync. Ask everybody. `node worker/ops/vchat-ops.mjs list-devices`, then `revoke-device ID`.
4. Tell people what is below, in words they can use: "If a chat says it can't read a message: sign out and in on that device, and let it in from your other one."
5. Point the names at the new Worker, then `bucket` in the backup's `apps.json` and one proven backup ("Switching an app on"; `worker/move/export_now.py` makes the export at once).

## What is lost, and what people do again

- Messages that weren't fetched yet by a device, from after the backup. A device keeps what it has read; the server only ever held what was still waiting. **Nobody is told which messages those were.**
- Photos sent since the backup, for whoever hadn't opened them.
- Every sign-in in a browser. Accounts and devices made since: sign in again.
- Push: a phone whose token was renewed since stays silent until the app is opened once.

## What happens to the chats

The server doesn't have the keys and doesn't know what is in the messages. It does decide on one thing: which change of a chat's keys (an *epoch*) is the newest. After a restore its number
can be lower than the one on the phones. What the app does about that, and what remains:

| Situation | What happens |
|---|---|
| Nobody was added, removed or renewed keys since the backup | nothing. People go on writing |
| Everybody's devices took part in the changes since | they go on writing. The server takes over the higher number from the first who sends |
| One device missed a change that is now lost | **stuck**: it can't read the chat and can't write in it, for good. Sign out and in on it, and let it in from another device. What it had read is gone from it |
| That is the other person's *only* device | **stuck**: the one who is ahead leaves the chat and starts it again |
| The device that is behind changes the chat before the others say a word | **a silent split**: both can send, and neither can read the other. Each sees only that a message can't be read. The same way out: leave, and start again |
| A chat made after the backup | **dead**: the server doesn't know it. It can't be written in or left. One of the two signs out and in, and starts it again; that device's history is gone |
| Somebody removed from a group since | the server sends to them again, but they **can't read it**: they don't have the new keys. Remove them again |

**Is anything unsafe?** Not the content: nobody gets keys that they didn't have, and a server number can't make a phone go back to old keys. Two things needed care, and the restore does them in the same step in which it opens:

- *Old key packages.* A one-time package that was used after the backup would be given out again, to somebody whose phone has thrown its key away. All of them are deleted, except each device's
  last-resort one; devices upload new ones at their first sync. **Until a device has been online again, nobody can start a new chat with it or add it to a group:** "a key from the server didn't check out: UnsupportedExtension". That is an old
  fault in the clients, also without a restore: they make last-resort packages that no client accepts (`new_key_package` in `core/crates/vchat-core/src/client.rs` marks the package, but doesn't list `LastResort` among what the device can do).
- *Message numbers.* Devices ask for "everything after number N". If the restored server gave numbers out again, new messages would silently be skipped. So it goes on a thousand million higher.

The signed-out device of step 3 is the one real danger, and only people can prevent it.

**A choice that was made here, not asked for:** the server refuses a message from another epoch (409), and after a restore that would have killed every chat in which all devices had moved on. So for chats from before a restore, and only those, it follows
a member who is at most 1,000 ahead. A member could use that to push the number up and block the others in that chat; a member can already do that by changing the chat, so it gives nobody new power. To undo it: `Mls_epoch` in `worker/app/chat_mls_store.blood`.

Signing out of all of it at once is always an option: everybody signs in anew and starts new chats. That costs the history on the devices, and is the only way to know that nothing is split.
