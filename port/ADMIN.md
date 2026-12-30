# Replacing the Django admin pages: laptop commands

The Worker exposes `POST /api/_ops` (blood `chat_admin_store.blood`) protected
by the `OPS_KEY` secret (`X-Ops-Key`, constant-time compare, 404 when empty or
wrong). `worker/ops/vchat-ops.mjs` is the laptop command:

```sh
export VCHAT_SERVER=https://chat-api.crowder.cloud VCHAT_OPS_KEY=...
node worker/ops/vchat-ops.mjs list-users
node worker/ops/vchat-ops.mjs list-devices [handle]
node worker/ops/vchat-ops.mjs revoke-device <device_id>
node worker/ops/vchat-ops.mjs create-device <handle> --name "laptop CLI" --platform cli --create-user
node worker/ops/vchat-ops.mjs list-logins
node worker/ops/vchat-ops.mjs approve-login <CODE> <handle> --create-user
node worker/ops/vchat-ops.mjs link-account <handle> <issuer> <sub>
node worker/ops/vchat-ops.mjs unlink-account <issuer> <sub>
node worker/ops/vchat-ops.mjs list-groups
node worker/ops/vchat-ops.mjs send-push <handle>
node worker/ops/vchat-ops.mjs jobs   # per-job last success/failure time (also job-status, cron-status)
VCHAT_CRON_KEY=... node worker/ops/vchat-ops.mjs prune|cleanup|export
python3 worker/move/export_now.py --url $VCHAT_SERVER --bucket vchat-files   # the nightly export now, waited for and checked (port/CUTOVER.md, step 7)
```

This replaces the users/devices/device-login/groups admin pages and the
`create_device`, `approve_device_login`, `send_test_push` and
`prune_envelopes` server commands. `link-account` is also the hand link for
an account moved with an explicit no-link mapping entry. Tests are in
`worker/test.mjs` section `ADMIN-1`; scheduled job reporting/status is in
`SCHED-1` and cutover uses `worker/move/move.py` (`port/CUTOVER.md`).
