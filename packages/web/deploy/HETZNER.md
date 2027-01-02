# truescore-web on Hetzner

Public URL: **https://truescore.mohamed3on.com**
Box: `root@65.108.153.112` (Hetzner CX22, Ubuntu 24.04, Helsinki)
DNS: A record at Cloudflare (`mohamed3on.com` zone), proxied (orange cloud)
TLS: Cloudflare edge (Flexible mode — edge ↔ origin is plain HTTP)

## Layout on the box

| | |
|---|---|
| App dir | `/opt/truescore` |
| .env | `/opt/truescore/.env` (PORT=80, Decodo creds, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `TRUESCORE_PASSWORD`, `TYPESAFE_API_KEY` for review stance and summary receipts, paths) |
| Code/cache state | `/var/lib/truescore/{cache.sqlite,cookies.json}` (legacy `cache.json` migrated on first start) |
| systemd unit | `/etc/systemd/system/truescore.service` |
| Service user | `truescore` |
| Bun | `/usr/local/bin/bun` |

The bun process binds port 80 directly via `AmbientCapabilities=CAP_NET_BIND_SERVICE` in the systemd unit — no reverse proxy, no cloudflared.

## Common tasks

```bash
# tail logs (live)
ssh root@65.108.153.112 'journalctl -u truescore -f'

# bounce
ssh root@65.108.153.112 'systemctl restart truescore'

# status + memory
ssh root@65.108.153.112 'systemctl status truescore --no-pager'

# inspect env / config
ssh root@65.108.153.112 'cat /opt/truescore/.env'
ssh root@65.108.153.112 'cat /etc/systemd/system/truescore.service'

# look at what's listening
ssh root@65.108.153.112 'ss -tlnp | grep bun'

# cache + cookies on disk
ssh root@65.108.153.112 'ls -la /var/lib/truescore/'

# wipe place cache (forces fresh fetches)
ssh root@65.108.153.112 'rm -f /var/lib/truescore/cache.sqlite* && systemctl restart truescore'

# wipe cookies (forces re-bake via proxy)
ssh root@65.108.153.112 'rm /var/lib/truescore/cookies.json && systemctl restart truescore'

# check the Maps session age — hasCreds=false means no mint has landed yet (force one with the renew call below)
ssh root@65.108.153.112 'curl -s localhost/api/maps-creds -H "x-truescore-seed: $(sed -n "s/^TRUESCORE_SEED_SECRET=//p" /opt/truescore/.env)"'

# HANDS-OFF SELF-MINT (no browser since 2026-09-29): the server mints its own
# session — no extension. One GET of Maps via the proxy gives the cookies, session id,
# XSRF token and BotGuard challenge; the challenge's VM runs in a worker (happy-dom)
# and signs every review request (Google binds each key to its request). Since
# 2026-10-12 Maps gives a signed-out session 5 reviews a request and no next page (its
# "limited view"), so the GET goes out signed in as the account below. A capped session
# fails its verify, so maps-minter races 3 and keeps the first uncapped one. Runs on
# boot, on a timer, and reactively on a stale lookup; if a whole mint fails it emits
# `needs-reseed`. Force a mint now (~6-12s):
ssh root@65.108.153.112 'curl -s -X POST localhost/api/maps-creds/renew -H "x-truescore-seed: $(sed -n "s/^TRUESCORE_SEED_SECRET=//p" /opt/truescore/.env)"'

# THE ACCOUNT: a throwaway Google account, never a personal one (Google may lock it).
# The Mac signs it in (deploy/google-signin.ts): launchd (com.mohamed.truescore-google-signin,
# log in ~/Library/Logs/truescore-google-signin.log) checks the server's last mint every 15
# minutes, and when it went out signed out, types the account in from the Mac's keychain
# (service truescore-google) in a Chrome of its own, tries the cookies in a mint beside the
# live server, then writes them to .env as TRUESCORE_ACCOUNT_COOKIES='SID=…; HSID=…; …' and
# restarts. They need __Secure-1PSIDTS: without it Google caps the session. If Google asks for more, a
# Telegram message links a page (tailnet only) to finish it on the phone. It tries once a
# day, so as not to get the account locked. That Chrome keeps no session: one used in two
# places is ended by Google.
# The server rotates the account's cookies every 10 minutes, as a signed-in browser
# does, and keeps the rotated set in /var/lib/truescore/account.json (mode 600), so
# restarts carry it on; a new env value supersedes that file. Every `type=mint` event
# logs signedIn, and a `type=rotate result=fail` event means Google refused a rotation:
# when mints log signedIn=false, the Mac signs in again. On the Mac:
bun packages/web/deploy/google-signin.ts --force   # sign in now
bun packages/web/deploy/google-signin.ts --setup   # another account or password, typed on the phone page

# tune proactive mint cadence (minutes; default 240 = every 4h; 0 disables → reactive
# + boot only). Well inside the ~day a session lasts, so it never expires in front of
# a user. Watch mints: journalctl … | grep 'type=mint'
ssh root@65.108.153.112 'echo "TRUESCORE_MINT_INTERVAL_MIN=240" >> /opt/truescore/.env && systemctl restart truescore'

# switch the default model: DEFAULT_PROVIDER in packages/gmaps-shared/src/wire.ts
# (server and extension both read it; a push deploys it). Its key must be in .env.
```

## Session observability (`[ts-event]`)

Every Maps-session lifecycle moment is emitted as one structured line
`[ts-event] type=<t> k=v …` AND mirrored to the `session_events` table in
`cache.sqlite` (durable across restarts, pruned to 14 days). This is the fast path
for "web is empty/0% — why": you no longer have to reconstruct it from scattered
`warn()` lines. Event types: `seed` (src=mint), `mint` (result=ok|fail, one per
raced session; a failed one carries its reason, e.g. verify-capped), `rpc-stale` / `rpc-recovered` /
`rpc-stale-final` (the throttle-retry: recovered = transient throttle, stale-final =
genuine expiry → renewal), `throttle`, `needs-reseed` (a whole auto-mint failed),
`health` (renewOk transitions), `fetch-fail` (status+body — 407 quota vs
4xx bgkey).

```bash
# live tail of just the session events
ssh root@65.108.153.112 "journalctl -u truescore -f -n0 | grep --line-buffered '\[ts-event\]'"

# durable history from sqlite (sqlite3 CLI, installed 2026-10-18). Last 40:
ssh root@65.108.153.112 "sqlite3 -readonly /var/lib/truescore/cache.sqlite \"SELECT datetime(ts/1000, 'unixepoch'), type, data FROM session_events ORDER BY ts DESC LIMIT 40\""

# counts by type over the last day (are mints succeeding? any needs-reseed?)
ssh root@65.108.153.112 "sqlite3 -readonly /var/lib/truescore/cache.sqlite \"SELECT count(*), type FROM session_events WHERE ts > (unixepoch() - 86400) * 1000 GROUP BY type ORDER BY 1 DESC\""

# one place's cached entry: `data` is its JSON (name, score, highlights, summary…)
ssh root@65.108.153.112 "sqlite3 -readonly /var/lib/truescore/cache.sqlite \"SELECT json_extract(data, '\$.name'), json_extract(data, '\$.summary') FROM entries WHERE featureId = '0x47a84f0c36e2f81f:0x1a88f216b69e4658'\""
```

## Host breakage

The extension reports whether its UI made it onto a host page (`/api/breakage`,
from `packages/extension/src/shared/breakage.ts`) as `breakage` events, and
`.github/workflows/breakage.yml` turns them into `breakage` issues. The issues name
only the site and check; the page it happened on is here:

```bash
ssh root@65.108.153.112 "sqlite3 -readonly /var/lib/truescore/cache.sqlite \"SELECT datetime(ts/1000, 'unixepoch'), data FROM session_events WHERE type = 'breakage' AND data LIKE '%\\\"ok\\\":false%' ORDER BY ts DESC LIMIT 20\""
```

## Residential proxy (Decodo)

All Google fetches in `browser.ts` go through a Decodo residential proxy, set in `/opt/truescore/.env`:

```bash
TRUESCORE_PROXY_SERVER=http://gate.decodo.com:7000     # rotating gateway
TRUESCORE_PROXY_USER=user-<decodo-id>-continent-eu     # rotating, EU exits
TRUESCORE_PROXY_PASS=<decodo-password>
```

Use the **rotating** gateway (`gate.decodo.com:7000`), not a sticky session. It hands out a fresh EU IP per request, so a dead exit IP costs only one request - the `googleFetch` retry lands on a new IP - and the ~13 concurrent fetches per lookup (preview + relevant + newest + 10 chips) spread across IPs instead of hammering one. `http` is the fastest scheme and safe here: HTTPS targets are TLS-tunneled end-to-end via CONNECT regardless of scheme, and the only payload is public reviews.

### "Google is busy upstream" / repeated 502 or 522

This is a `googleFetch` 5xx from the **proxy**, not a Google outage - the public site and *cached* places keep working (cache skips the proxy) while *fresh* lookups fail. `CONNECT tunnel failed, 502` means the exit IP is dead; `522` is a Cloudflare connection-timeout, usually under the concurrent fan-out.

Reproduce from the box - fetch Google through the proxy:

```bash
ssh root@65.108.153.112 'set -a; . /opt/truescore/.env; set +a
  curl -sS -x "$TRUESCORE_PROXY_SERVER" -U "$TRUESCORE_PROXY_USER:$TRUESCORE_PROXY_PASS" \
    --max-time 20 -o /dev/null -w "HTTP %{http_code}\n" https://www.google.com/maps?hl=en'
```

`200` on a single request but failures under load means rate-limiting; failures on *every* request means a dead endpoint - point `TRUESCORE_PROXY_SERVER`/`TRUESCORE_PROXY_USER` at a known-good endpoint and `systemctl restart truescore`.

### Endpoint reference

- **Rotating (preferred):** `http://gate.decodo.com:7000`, username `user-<decodo-id>-continent-eu`. Username params (`continent-eu`, `sessionduration-N`) are honored here.
- **Sticky pool:** ports `gate.decodo.com:10001`-`10010`, bare username `<decodo-id>`. Each port is one fixed exit IP and **ignores** the geo param (the port pins the IP).
- **Avoid** a single long sticky session (`...-sessionduration-60` on one port): if that IP dies, every fresh lookup fails until it rotates. This caused a full outage on 2026-05-28.

## Deploy code changes

From the repo root locally:

```bash
SERVER=root@65.108.153.112 ./deploy/sync.sh
```

Push first: the box fetches the pushed `HEAD` and runs `deploy/box.sh` from a clean checkout (`/usr/local/bin/app-deploy`, from bjj-stats `server/box/app-deploy.sh`), which rsyncs it to `/opt/truescore` (excluding `.env`, `node_modules`), runs `bun install`, restarts the service and smoke-tests a lookup. Each box keeps its own `.env`. CI does the same on pushes to main that touch the web, with a key that may run nothing else (`command="/usr/local/bin/app-deploy truescore",restrict` in root's `authorized_keys`; secret `DEPLOY_SSH_KEY`). The breakage workflow's key (`BREAKAGE_SSH_KEY`) logs in as `truescore` and may only run `deploy/breakage.sh`.

## Password

Every `/api/*` route needs `TRUESCORE_PASSWORD` (except CORS preflights and the seed-secret routes): the web app gets a year-long cookie from `/login`, the extension sends it as `x-truescore-key` (set in its popup), and so does anything you curl. A scripted client on Tencent Cloud was using the open API as a free review scraper through the proxy. Unset = open (local dev). Rotate it with the line below, then everyone signs in again and re-enters it in the popup:

```bash
ssh root@65.108.153.112 'sed -i "s/^TRUESCORE_PASSWORD=.*/TRUESCORE_PASSWORD=<new>/" /opt/truescore/.env && systemctl restart truescore'
```

## End-to-end smoke test

```bash
curl -sS -X POST https://truescore.mohamed3on.com/api/lookup \
  -H 'Content-Type: application/json' \
  -H 'x-truescore-key: <password>' \
  -d '{"url":"https://maps.app.goo.gl/L3iA21n3V1yp7F6M9"}' | jq .name,.score.scorePct,.histogram
```

Expect a name, a score 0–100, and a 5-element histogram array.

## Fresh-box bootstrap (full reinstall)

```bash
# 1. install deps + systemd units (run on the box as root)
ssh root@<new-ip> 'bash -s' < deploy/install.sh

# 2. create /opt/truescore/.env on the box (one-time, from local)
scp .env root@<new-ip>:/opt/truescore/.env
ssh root@<new-ip> 'chown truescore:truescore /opt/truescore/.env && sed -i "s/^PORT=.*/PORT=80/" /opt/truescore/.env'

# 3. push code
SERVER=root@<new-ip> ./deploy/sync.sh

# 4. enable services
ssh root@<new-ip> 'systemctl enable --now truescore'

# 5. update Cloudflare DNS A record to point truescore.mohamed3on.com → <new-ip>
```
