#!/usr/bin/env bash
# Run a manage.py command in the running vChat container on the droplet.
#   scripts/prod-manage.sh approve_device_login KXQF-7M2P vchat-test-1 --create-user
set -euo pipefail
container=$(ssh -i ~/.ssh/crowder-cloud -o BatchMode=yes deploy@64.23.247.60 \
  "docker ps --filter label=service=vchat --filter label=role=web --format '{{.Names}}' | head -n1")
[ -n "$container" ] || { echo "vChat isn't running" >&2; exit 1; }
args=$(printf '%q ' "$@")
ssh -i ~/.ssh/crowder-cloud -o BatchMode=yes deploy@64.23.247.60 "docker exec $container python manage.py $args"
