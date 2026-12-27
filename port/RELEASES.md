# Publishing releases up to 200 MB

Today `.forgejo/workflows/android.yml` and `.forgejo/workflows/desktop.yml` run:

```sh
curl -fsS -X POST -H "X-Release-Key: $RELEASE_UPLOAD_KEY" \
  -F "apk=@vchat-$VERSION.apk;type=application/vnd.android.package-archive" \
  --form-string "version=$VERSION" --form-string "version_code=${{ github.run_number }}" \
  https://vchat.crowdersoup.com/api/releases
```

That endpoint is kept for files that fit (up to **25 MiB** here, below the
Worker plan's 100 MB request and 128 MB isolate limits). Larger files use the
chunked direct upload in `worker/worker.js`:

1. `POST /api/releases/direct/init` with `X-Release-Key` and JSON
   `{platform, version, version_code, size, filename}` → `{upload_id, key, part_size}`
   (`part_size` is 16 MiB; size must be ≤ 200 MiB).
2. For each part: `PUT /api/releases/direct/part?key=...&upload_id=...&part=N`
   with `X-Release-Key` and the raw part bytes (each part ≤ 32 MiB) → `{partNumber, etag}`.
   R2 multipart needs every part except the last to be at least 5 MiB; the
   script should split the file into parts of `part_size` (or cap part count
   at 10,000).
3. `POST /api/releases/direct/complete` with `X-Release-Key` and JSON
   `{platform, version, version_code, size, filename, upload_id, parts:[{partNumber, etag}, ...]}`.
   The Worker completes the R2 multipart upload, streams the finished object
   through SHA-256 (never through Blood/WASM memory), checks the size, and
   records the release row through the same atomic upsert as the old endpoint.
   Response: `201 {"version": "...", "sha256": "..."}`.

Proposed workflow change (not made here, as requested): keep the old curl for
files ≤ 25 MiB; for larger files compute `sha256sum` if desired, call init,
use `split -b <part_size>` / `dd` to PUT each part and collect the returned
etags, then call complete. Sketch:

```sh
size=$(stat -c %s "$FILE")
if [ "$size" -le 26214400 ]; then
  # existing curl -F upload unchanged
else
  init=$(curl -fsS -X POST -H "X-Release-Key: $RELEASE_UPLOAD_KEY" -H 'content-type: application/json' \
    -d "{\"platform\":\"$PLATFORM\",\"version\":\"$VERSION\",\"version_code\":$VERSION_CODE,\"size\":$size,\"filename\":\"$FILE\"}" \
    "$API/api/releases/direct/init")
  # parse upload_id, key, part_size (node -pe or jq); split file into parts;
  # PUT each part with -H "X-Release-Key" and --upload-file part; collect etags;
  # POST complete with {platform,version,version_code,size,filename,upload_id,parts}
fi
```

The old multipart endpoint answers `413 {"error":"too big; use /api/releases/direct/init"}`
above 25 MiB; the direct endpoint rejects sizes above 200 MiB and mismatched
sizes, and its internal row-record route answers 404 to outside headers.

Proved in `worker/test.mjs` section `REL-1` with the old endpoint, two-part
upload, R2 bytes, row sha256/size, download route, too-big/mismatched-size
refusals and the outside internal-header 404.
