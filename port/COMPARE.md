# Comparison with the old Django server

Run on 2026-12-27 with made-up data (three accounts, two devices added to a group, one key-package
claim and one message) against a throwaway SQLite database for Django and a fresh local Miniflare
SQLite object for the Worker, using the same request sequence:

```sh
cd worker && node dev/compare.mjs
```

**Result: 43/43 probes match** on HTTP status, parsed JSON body, `Allow`, and `Content-Type`. The
probes cover: `/api/me` (success, missing token, wrong method), set-once signature key (same/different),
key packages get/upload/claim (success, unknown, self), `/api/users/<handle>` (other/own/missing),
group create/duplicate, commit add/stale/unknown device (including device id validation), message
send/stale/outsider, sync, delivery before/after ack, ack, delivered, wait/self, key-package wrong
method, `PUT /api/keypackages`, login start (invalid/valid) and poll (unknown/missing), bad group id,
negative epoch, malformed UUID 404, leave, and `/healthz`.

To make exact responses match, the Worker formats JSON like Django `JsonResponse` (space after `:`
and `,`) and answers unmatched routes/methods with HTML `Content-Type` and the same `Allow` headers.
The test normalizes random ids/codes and timestamps; Django timestamps carry microseconds and the
Worker stores whole seconds (both ISO-8601 UTC; normalized to `<time>` in the comparison).

Known differences by design or remaining work:

* `POST /api/login/start` builds links from the request's API host (old/new addresses, `ADDRESSES.md`)
  instead of a fixed `PUBLIC_URL`; equal when the request host equals `PUBLIC_URL`, as in the probe.
* `GET /healthz` is answered directly in `worker.js` with `text/plain` and no Django security headers,
  matching the ASGI special case.
* The port fixes the cross-group sync/ack skip (BUGS 9) by serializing all writes and envelope id
  allocation in one object (A9); the old Django per-group row locks can skip an uncommitted lower id.
* Client-visible lost-answer repeats stay as old Django (B1 duplicate message envelopes on a new
  request id, B2 commit retry 409 with the sender recovery gap, B3 expired poll/leave/revoke repeats);
  only Worker→object retries use the new same-request-id `receipts` table (A8b).
* Not yet ported here (common package / later slices): Antigen sign-in and `/link` approval page,
  sessions/CSRF, SSE streaming `/api/events` (currently one initial `wake` frame), push/FCM,
  blobs/releases/R2, migration load/verify, prune/cron, admin 404s/pages and old-address redirects.

## Later build checks (same session)

- `cd worker && node test.mjs`: **29/29 sections pass**, including fixes 1–5, C4 push/timers/outbox,
  C5 blobs/releases/R2 crash windows, C6 prune/export, D1–D3 load/verify/mapping, OIDC sign-in and
  `/link`, old/new address redirects/CORS, and C3 SSE wake across object eviction.
- `node dev/compare.mjs`: **43/43 Django steps still match**.
- Old Django suite with the built real CLI (`VCHAT_CLI=core/target/debug/vchat` on Postgres):
  **23/23 contract tests pass**; base suite unchanged (83 passed, 23 skipped).
- Port with the real CLI (`cd worker && VCHAT_CLI=../core/target/debug/vchat node dev/contract_port.mjs`):
  **6/6 adapted contract scenarios pass** (dm/send/sync/epoch, two-way messages and delivered marks,
  racing commits and offline catch-up, encrypted photo upload/download and typing, reactions and link
  cards, space/channel/mention flow). The remaining original contract tests still create fixtures
  through Django ORM, so they were not run unmodified against the Worker.
- Known remaining differences/limits: FCM uses a stand-in access token (no Google service-account
  JWT exchange yet), release multipart is buffered through the Worker rather than streamed, and the
  Worker-side retry wrapper stays JS for thrown `app.fetch` errors while object receipts use the
  vendored `vsuite` helpers. Old-browser static app/notice, admin-replacement commands, R2 API error
  injection and the full nightly cron wiring are still slices to finish.

## Final pass (same session, after fixes 1–8 and the remaining features)

- `cd worker && node test.mjs`: **43/43 sections pass** (fixes 1–8 each with a failing-first test,
  plus A1–A9, B1–B3, C1–C6, D1–D3, FCM real RS256 OAuth stand-in/cache, REL-1 direct multipart
  releases, EXPORT-1 export reload into an empty object, ADMIN-1 laptop commands, WEB-1 old/new
  browser origins/CSP/probe, SSE-2 typing/delivered exact frames, C3 eviction).
- `node dev/compare.mjs`: **43/43 Django steps still same**.
- `node dev/pages_compare.mjs`: **15/15 pages identical** after normalising csrf tokens and the
  one wanted Antigen/Pocket ID rename; headers and static bytes match. `port/screenshots` has all
  36 phone/desktop screenshots of Django and the Worker; ImageMagick RMSE is 0 for every page
  except login and error (Antigen's name).
- `VCHAT_CLI=../core/target/debug/vchat node dev/contract_port.mjs`: **24/24 scenarios pass**
  (all 23 original contract scenarios plus the cursor-50000 migration case).
- Not run live/production: real Google OAuth token endpoint/FCM delivery (checked against an RS256
  stand-in), a real 200 MB upload to Cloudflare R2 (chunk path tested with Miniflare multipart), and
  a real browser's IndexedDB/OPFS probe fixture (CSP/HTML/script checked over HTTP; server pages
  screenshotted in Chromium). Release CI workflows were deliberately not edited; see RELEASES.md.
