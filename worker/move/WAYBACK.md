# Going back to the old server

The old Django app, its Postgres database and its Spaces bucket are left
untouched as the go-back point. Before `finalize`, rolling back is simply
aborting the move: the new app is still closed (503), the old app is still the
source of truth; unfreeze it and keep serving.

After `finalize`, `worker/move/move.py wayback --state DIR --out DIR` exports
what was written after cutover for the old server:

- `rows/<table>/new_or_changed.ndjson` — object-shaped added/changed rows since
  the final export;
- `old_server_rows/<old_table>.ndjson` — the same rows shaped for the old
  Postgres tables (`users_user` for accounts, `push_notice` without
  `timer_id`, etc.);
- `objects/<key>` — new/changed blob and release bytes downloaded from new R2
  with SHA-256 verification;
- `report.json` and `WAYBACK.txt` — counts, removed keys (nothing is deleted on
  the old server), and MLS-epoch analysis.

If **any post-switch MLS write exists**, automatic rollback to the old server
is not safe. The reason is MLS epochs and client-held key state, not a missing
SQL export:

- MLS group epochs, ratchets, and keys live in the clients. The old server is
  frozen at the pre-cutover epoch and membership.
- New-server clients advanced through commits (old-server clients never saw
  them). Acknowledged envelopes and spent one-time key packages were deleted
  on the new server, so they cannot be replayed from a new export.
- Copying newer `mls_group.epoch`/members/envelopes into old Postgres cannot
  give old-server clients the missing commit/welcome messages; worse, the old
  server already has pre-cutover memberships/key packages, and two divergent
  epoch histories under the same group id cannot be merged safely by a relay
  server.
- Therefore `report.json` sets `old_server_mls_rollback_safe: false` and lists
  the changed MLS tables/groups. The exported MLS rows are for audit and
  forensics only; do not reopen the old server for MLS traffic. Stay on the new
  app (or have clients create new groups after any emergency recovery).

If there were no post-switch MLS writes, the exported non-MLS rows/objects can
be reviewed and applied to the old server manually; this tool deliberately
never writes or deletes anything on the old server itself.
