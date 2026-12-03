#!/usr/bin/env bash
# Set vChat's Forgejo repository secrets without printing any of them.
#
#   server/scripts/set-secrets.sh                       # everything it can find
#   POCKET_ID_CLIENT_ID=… POCKET_ID_CLIENT_SECRET=… server/scripts/set-secrets.sh
#
# Empty values are skipped, so a re-run can set just one. Filled in for you:
#   KAMAL_REGISTRY_PASSWORD  from FORGEJO_KAMAL_REGISTRY_PASSWORD (~/.local_config)
#   CROWDER_CLOUD_SSH_KEY    from ~/.ssh/crowder-cloud
#   DATABASE_URL             the vchat pool's URI       } crowder-cloud's Terraform outputs
#   BLOB_ACCESS_KEY_ID / BLOB_SECRET_ACCESS_KEY         } (CROWDER_CLOUD_DIR)
#   ANDROID_KEYSTORE_B64 / ANDROID_KEYSTORE_PASSWORD from ~/.config/vchat/android
#   FCM_SERVICE_ACCOUNT      base64 of ~/.config/vchat/firebase-service-account.json (Firebase
#                            project vchat-crowder-cloud: the server's key for sending pushes)
# SECRET_KEY only when SET_SECRET_KEY=1 (a new one signs everyone out of the web pages).
set -euo pipefail

REPO=CrowderSoup/vChat
API=https://git.crowdersoup.com/api/v1/repos/$REPO/actions/secrets
TOKEN=$(cat "${FORGEJO_TOKEN_FILE:-$HOME/.config/forgejo/token}")
. ~/.local_config/index.sh >/dev/null 2>&1 || true
TF="${CROWDER_CLOUD_DIR:-$HOME/Projects/github.com/CrowderSoup/crowder-cloud}/terraform"
KEYS="$HOME/.config/vchat/android"

KAMAL_REGISTRY_PASSWORD=${FORGEJO_KAMAL_REGISTRY_PASSWORD:-${KAMAL_REGISTRY_PASSWORD:-}}
[ -n "${CROWDER_CLOUD_SSH_KEY:-}" ] || CROWDER_CLOUD_SSH_KEY=$(cat "$HOME/.ssh/crowder-cloud" 2>/dev/null || true)
[ -n "${DATABASE_URL:-}" ] || DATABASE_URL=$(terraform -chdir="$TF" output -json database_pool_uris 2>/dev/null | jq -r '.vchat // empty' || true)
[ -n "${BLOB_ACCESS_KEY_ID:-}" ] || BLOB_ACCESS_KEY_ID=$(terraform -chdir="$TF" output -raw vchat_spaces_access_key 2>/dev/null || true)
[ -n "${BLOB_SECRET_ACCESS_KEY:-}" ] || BLOB_SECRET_ACCESS_KEY=$(terraform -chdir="$TF" output -raw vchat_spaces_secret_key 2>/dev/null || true)
[ -n "${ANDROID_KEYSTORE_B64:-}" ] || ANDROID_KEYSTORE_B64=$(base64 -w0 "$KEYS/release.jks" 2>/dev/null || true)
[ -n "${ANDROID_KEYSTORE_PASSWORD:-}" ] || ANDROID_KEYSTORE_PASSWORD=$(cat "$KEYS/password" 2>/dev/null || true)
[ -n "${FCM_SERVICE_ACCOUNT:-}" ] || FCM_SERVICE_ACCOUNT=$(base64 -w0 "$HOME/.config/vchat/firebase-service-account.json" 2>/dev/null || true)
if [ "${SET_SECRET_KEY:-}" = 1 ]; then SECRET_KEY=$(openssl rand -base64 48 | tr -d '\n'); else SECRET_KEY=; fi

set_secret() {
  local name=$1 value=$2 status
  if [ -z "$value" ]; then echo "skip  $name (empty)"; return; fi
  status=$(jq -n --arg v "$value" '{data: $v}' | curl -s -o /dev/null -w '%{http_code}' -X PUT \
    -H "Authorization: token $TOKEN" -H 'Content-Type: application/json' --data-binary @- "$API/$name")
  case $status in
    201|204) echo "set   $name" ;;
    *) echo "FAIL  $name (HTTP $status)"; return 1 ;;
  esac
}

for name in KAMAL_REGISTRY_PASSWORD CROWDER_CLOUD_SSH_KEY DATABASE_URL SECRET_KEY \
            BLOB_ACCESS_KEY_ID BLOB_SECRET_ACCESS_KEY ANDROID_KEYSTORE_B64 ANDROID_KEYSTORE_PASSWORD FCM_SERVICE_ACCOUNT \
            POCKET_ID_CLIENT_ID POCKET_ID_CLIENT_SECRET SENTRY_DSN PYROSCOPE_PASSWORD; do
  set_secret "$name" "${!name:-}"
done
