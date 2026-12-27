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

## Proven on bb6ee9d

- `node test.mjs`: 54 passed, 0 failed (2 minutes).
- `node dev/compare.mjs`: 43 the same, 0 different.
- `python3 move/rehearse.py`: passed (2 minutes), with real Django, Postgres, MinIO and the real CLI.
- The part of M7 for accounts that already differ was proven once, by a full rehearsal with the fix in `back` but not
  yet in the app. The rehearsal no longer makes such an account now that the app is fixed, so no test keeps watch over it.

All local. Nothing was tried on Cloudflare.

## Open

- Nothing is left of the four findings.
- `reset` being refused was run on a finalized, open app. That it is also refused after `close` was only read in the code.
- `reset` empties the tables but not the new bucket. Files copied for the earlier export stay there; the next `copy`
  and `verify` check every file the old server has, not extra ones.
