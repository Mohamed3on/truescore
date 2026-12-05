#!/usr/bin/env bash
# Deploy the pushed HEAD to the Hetzner box by hand (CI does it on pushes to main that touch the web).
# The box fetches the commit and runs deploy/box.sh itself (app-deploy, in bjj-stats server/box/).
# Run from the monorepo root:
#   SERVER=root@65.108.153.112 ./deploy/sync.sh
set -euo pipefail

: "${SERVER:?set SERVER=root@<ip>}"
ssh "$SERVER" /usr/local/bin/app-deploy truescore "$(git rev-parse HEAD)"
