#!/usr/bin/env bash
# publish-release.sh FILE PLATFORM VERSION VERSION_CODE [SERVER]: puts an app version on vChat's download page. RELEASE_UPLOAD_KEY is the key.
# In pieces, because Cloudflare takes no request over 100 MB. A server that doesn't know that way yet gets the file in one go.
set -euo pipefail
file=$1; platform=$2; version=$3; code=$4; server=${5:-https://vchat.crowdersoup.com}; api=$server/api/releases
[ -n "${RELEASE_UPLOAD_KEY:-}" ] || { echo "No RELEASE_UPLOAD_KEY: skipping"; exit 0; }
[[ "$version" =~ ^[A-Za-z0-9._+-]+$ && "$code" =~ ^[0-9]+$ && "$(basename "$file")" =~ ^[A-Za-z0-9._+-]+$ ]] || { echo "a version, number or file name with odd characters"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
size=$(($(wc -c < "$file"))); about="\"platform\":\"$platform\",\"version\":\"$version\",\"version_code\":$code,\"size\":$size,\"filename\":\"$(basename "$file")\""
ask() { curl -sS --retry 5 --retry-connrefused --max-time 300 -o "$tmp/answer" -w '%{http_code}' -H "X-Release-Key: $RELEASE_UPLOAD_KEY" "$@"; }
field() { sed -n "s/.*\"$1\" *: *\"\{0,1\}\([^\",}]*\).*/\1/p" "$tmp/answer"; }
enc() { local s=$1 i c; for ((i = 0; i < ${#s}; i++)); do c=${s:i:1}; case $c in [A-Za-z0-9._~-]) printf %s "$c";; *) printf '%%%02X' "'$c";; esac; done; }
status=$(ask -X POST -H 'content-type: application/json' -d "{$about}" "$api/direct/init")
if [ "$status" = 404 ] || [ "$status" = 405 ]; then
  status=$(ask -X POST -F "apk=@$file" --form-string "version=$version" --form-string "version_code=$code" --form-string "platform=$platform" "$api")
elif [ "$status" = 201 ]; then
  id=$(field upload_id); key=$(field key); split -b "$(field part_size)" "$file" "$tmp/part."; n=0; parts=
  for p in "$tmp"/part.*; do
    n=$((n + 1)); status=$(ask -X PUT -T "$p" "$api/direct/part?key=$(enc "$key")&upload_id=$(enc "$id")&part=$n")
    [ "$status" = 200 ] || { echo "piece $n: $status $(head -c 300 "$tmp/answer")"; exit 1; }
    parts="$parts${parts:+,}{\"partNumber\":$n,\"etag\":\"$(field etag)\"}"
  done
  status=$(ask -X POST -H 'content-type: application/json' -d "{$about,\"upload_id\":\"$id\",\"key\":\"$key\",\"parts\":[$parts]}" "$api/direct/complete")
fi
[ "$status" = 201 ] || { echo "not published: $status $(head -c 300 "$tmp/answer")"; exit 1; }
mine=$({ sha256sum "$file" 2>/dev/null || shasum -a 256 "$file"; } | cut -d' ' -f1); theirs=$(field sha256)
[ "$mine" = "$theirs" ] || { echo "published, but the server has other bytes: $theirs, and here $mine"; exit 1; }
echo "published $platform $version"
