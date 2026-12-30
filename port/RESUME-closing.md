# Close-race work: closing state and resume steps

Hard stop reached with all four apps committed locally. Nothing was pushed, deployed,
or sent to production. Proofs below ran locally against injected test wrappers or local
D1/Wrangler, never production.

## Per app

- **vPages-blood-mcp** — done and proven on `bd07eea`.
  - Atomic close writes the marker plus `_vpages_closed_` BEFORE INSERT/UPDATE/DELETE
    triggers for every app table in one D1 batch; reopen drops exactly those triggers;
    close/reopen are idempotent and preserve existing triggers. Closed writes answer 503
    JSON with `Retry-After: 60`. Copy-back follows DB rows and ignores R2 orphans.
  - Proven locally: `npm test` 32 pass; `dev/check.py` 619 pass; cleanup 10, storage 5,
    atomic 3, secrets 6, MCP 408, pictures 138, load safety 4, cf shapes 6, sequences 6;
    `dev/check_close.py` and `move/check_guard.py` pass; `move/check_move.py` 58 checks
    0 failed; `move/rehearse.py` pass. One earlier `check_move` run had a local `cf d1`
    “Network connection lost” flake; a clean rerun passed 58/0.
  - Not proven: live Cloudflare/production D1/R2 behavior only; no production smoke test.
- **vUpload-blood** — done and proven on `386bc58`.
  - Same atomic D1 guard triggers (`_vupload_closed_`), explicit idempotent close/reopen,
    503 `Retry-After` on closed BindingError, delete/sweep remove DB rows before R2 and
    restore pending rows if R2 fails, reopen clears ephemeral `file_locks`; `back.mjs`
    follows DB referenced keys and ignores orphan R2 objects.
  - Proven locally: all 15 `dev/check_*.py` scripts pass and `dev/compare_go.py` shows
    246/246 matches; `dev/check_close_lock.py` passes held save/upload finish/sweep/delete,
    20-writer load, byte-frozen state, reopen and clean retry.
  - Not proven: live Cloudflare only. No token/sign-in write endpoint exists in this app;
    that test type is not applicable. Local-only proof.
- **vHub-blood** — done and proven on `b62a383`.
  - Atomic `_vhub_closed_` triggers via close endpoint, repair on repeated close,
    explicit reopen endpoint/`move/reopen.py`, 503 with `Retry-After` in Blood and Worker,
    held writes refused before inserts.
  - Proven locally: `blood test vhub` passes; all 17 runnable `dev/check_*.py` scripts
    pass (run with `../.venv/bin/python` so Pillow is available for `check_screens.py`);
    `dev/check_close_lock.py` covers held board save, pairing approval/device write,
    scheduled tidy, 20-writer load, frozen state and reopen retry; `dev/check_end.py`
    passes export/load/close/back/reopen checks.
  - Not proven: live Cloudflare only. Photo R2 content belongs to vUpload, not vHub;
    vHub photo tests cover metadata/delegation. Local-only proof.
- **vChat-blood** — done and proven on `5196e5a` with follow-up `475cbb6`.
  - Single closed guard in `Store.write`; `Core_closed_allowed` explicit list covers
    load/move/dump/verify/health/close/reopen; alarms, sockets, push claiming, housekeeping
    and media writes rechecked inside the object; `/api/_load/reopen`, `/api/_inside/media`,
    `media_guard`, idempotent close/reopen, release and signed-file guards; held writes
    return exact closed 503 with `Retry-After`, no 500/false success.
  - Proven locally: `node test.mjs` 54 passed, 0 failed (54 sections), including static
    method/exception-list coverage, held message/sign-in/upload/media/socket/push/alarm,
    20-writer load with byte-frozen state, reopen + clean retry. `node dev/compare.mjs`
    43 same, 0 different. `python3 move/rehearse.py` passes forward/back/reopen.
  - Not proven: live Cloudflare production behavior only; no production deploy/push.

## Next steps (run before a live cutover)

1. Re-run local proofs with the exact commands:
   - vPages:
     `cd vPages-blood-mcp/worker && export PATH=$HOME/.blood/bin:$PATH && npm test && ../../vPages/.venv/bin/python -B dev/check_close.py && ../../vPages/.venv/bin/python -B move/check_guard.py && ../../vPages/.venv/bin/python -B move/check_move.py && ../../vPages/.venv/bin/python -B move/rehearse.py`
   - vUpload:
     `cd vUpload-blood/worker && for t in dev/check_*.py dev/compare_go.py; do python3 -B "$t" || break; done`
   - vHub:
     `cd vHub-blood/worker && export PATH=$HOME/.blood/bin:$PATH && node ../../vSuite-blood/common/tools/run.mjs blood test vhub && for t in $(ls dev/check_*.py | grep -v 'check_support.py$'); do ../.venv/bin/python -B "$t" || break; done`
   - vChat:
     `cd vChat-blood/worker && node test.mjs && node dev/compare.mjs && python3 move/rehearse.py`
2. Review the updated cutover docs: vPages `README.md`/`move/README.md`/`RULES-CHECK.md`,
   vUpload `MOVE.md`, vHub `port/CUTOVER.md`, vChat `port/CUTOVER.md` and
   `move/WAYBACK.md`.
3. Only after local proofs are green, perform the staged cutover in those docs. No live
   push/deploy was done here; confirm with the operator before touching production.
