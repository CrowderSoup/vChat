#!/usr/bin/env bash
# Everything the build machine checks before a deploy: the units, then the whole Worker on this machine.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p /tmp/opencode
# The build machine is several times slower than the one the time limits were made on.
VCHAT_TEST_SLOWNESS=6 npm test
