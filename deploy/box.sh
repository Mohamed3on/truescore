#!/usr/bin/env bash
# Run on the box as root by app-deploy (bjj-stats server/box/app-deploy.sh), from a clean checkout of the commit CI
# tested: syncs the monorepo, installs workspace deps, restarts the service and smoke-tests a lookup.
#
# Target layout on the box:
#   /opt/truescore/                  ← monorepo root (this rsync target)
#   /opt/truescore/packages/web/     ← what the systemd unit runs
#   /opt/truescore/.env              ← preserved across syncs (excluded below)
#   /var/lib/truescore/{cache,cookies}.json  ← state, owned by truescore user
set -euo pipefail
APP_DIR="/opt/truescore"
STATE_DIR="/var/lib/truescore"

echo ">> sync"
rsync -a --delete \
  --exclude node_modules \
  --exclude '*.log' \
  --exclude .git \
  --exclude .env \
  --exclude .DS_Store \
  --exclude /packages/extension/truescore \
  --exclude /.github \
  ./ "$APP_DIR/"

echo ">> bun install (workspaces)"
(cd $APP_DIR && /usr/local/bin/bun install --production)

echo ">> fix ownership"
chown -R truescore:truescore $APP_DIR $STATE_DIR

echo ">> restart"
systemctl restart truescore

# Retry to ride out the cold first lookup (cookie bake + Google fetch via the residential proxy). The API wants the
# shared password, read from the box's own .env.
echo ">> smoke test"
for i in $(seq 1 6); do
  out=$(curl -s --max-time 30 -X POST http://localhost/api/lookup -H "Content-Type: application/json" \
    -H "x-truescore-key: $(sed -n s/^TRUESCORE_PASSWORD=//p $APP_DIR/.env)" \
    -d '{"url":"https://www.google.com/maps/place/Eiffel+Tower/@48.8583701,2.2922873,17z/data=!4m6!3m5!1s0x47e66e2964e34e2d:0x8ddca9ee380ef7e0"}' || true)
  if [[ $out =~ \"scorePct\":[0-9]+ ]]; then
    echo "smoke test passed (attempt $i)"; exit 0
  fi
  echo "attempt $i failed — retrying in 10s"; sleep 10
done
echo "smoke test failed after 6 attempts"; exit 1
