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
