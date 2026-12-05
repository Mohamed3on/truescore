#!/bin/sh
# The latest breakage verdict per site and check, tab-separated, for .github/workflows/breakage.yml. Its key logs in as
# truescore and may run only this: command="sh /opt/truescore/deploy/breakage.sh",restrict in ~truescore/.ssh/authorized_keys.
exec sqlite3 -readonly /var/lib/truescore/cache.sqlite <<'SQL'
.mode tabs
SELECT json_extract(data, '$.site'), json_extract(data, '$.check'), json_extract(data, '$.ok'),
       json_extract(data, '$.version'), max(ts)
FROM session_events WHERE type = 'breakage' GROUP BY 1, 2;
SQL
