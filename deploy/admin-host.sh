#!/usr/bin/env bash
# N13 One Admin — the host's part, every 5 minutes (systemd timer crm-admin-host, installed by install-admin-host.sh).
# Writes into the platform folder that core reads (/data/files/_platform = /files/_platform in crm-api / crm-worker):
#   health.json        containers (state, health, restarts), disk, backups, timers, the prepared off-server set
#   errors-latest.md   a copy of the newest daily error digest (it already cuts tokens and query strings)
#   offsite/           the encrypted backup set for Google Drive (offsite-prep.sh; GPG with the root-only passphrase):
#                      every day after the nightly backup (03:00 UTC on), the first time, and when One Admin asks
#                      ("request" file); the server keeps the newest 3 sets (Drive keeps 14 days)
#   offsite/one-backup-archive-<date>.tar.gpg  all database backups on the server, once, when One Admin asks
#                      ("archive-request" file; offsite-archive.sh)
#   offsite/logs/      one day's cleaned + encrypted container logs (logs-prep.sh), every day from 03:30 UTC (Drive: 90 days)
# Core never gets the passphrase, the docker socket or anything readable from the backups: only this metadata and ciphertext.
set -uo pipefail
PDIR=${PLATFORM_DIR:-/data/files/_platform}
OWNER=${PLATFORM_OWNER:-1000:1000}
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$PDIR/offsite" "$PDIR/offsite/logs" "$PDIR/tester"
chown "$OWNER" "$PDIR" "$PDIR/offsite" "$PDIR/offsite/logs" "$PDIR/tester"; chmod 750 "$PDIR" "$PDIR/offsite" "$PDIR/offsite/logs" "$PDIR/tester"

# ---- the encrypted set (before health.json, so the page shows it)
today=$(date -u +%Y%m%d)
prep=""
if [ -f "$PDIR/offsite/request" ]; then prep="requested"
elif ! ls "$PDIR/offsite"/one-backup-2*.tar.gpg >/dev/null 2>&1; then prep="first"
elif [ "$(date -u +%H)" -ge 3 ] && [ ! -f "$PDIR/offsite/one-backup-$today.tar.gpg" ]; then prep="daily"
fi
prep_error=""
if [ -n "$prep" ]; then
  if KEEP=3 OWNER="$OWNER" "$HERE/offsite-prep.sh" "$PDIR/offsite" >/dev/null 2>"$PDIR/.prep.err"; then rm -f "$PDIR/offsite/request"; else prep_error=$(head -c 200 "$PDIR/.prep.err"); fi
  rm -f "$PDIR/.prep.err"
fi

# ---- the one-time archive of every database backup on the server (One Admin's button writes "archive-request")
archive_error=""
if [ -f "$PDIR/offsite/archive-request" ]; then
  if OWNER="$OWNER" "$HERE/offsite-archive.sh" "$PDIR/offsite" >/dev/null 2>"$PDIR/.arch.err"; then rm -f "$PDIR/offsite/archive-request"; else archive_error=$(head -c 200 "$PDIR/.arch.err"); fi
  rm -f "$PDIR/.arch.err"
fi

# ---- one day's cleaned, encrypted logs (after the 03:20 error digest)
logs_error=""
if [ "$(date -u +%H%M)" -ge 0330 ] && [ ! -f "$PDIR/offsite/logs/one-logs-$today.tar.gz.gpg" ]; then
  if OWNER="$OWNER" "$HERE/logs-prep.sh" "$PDIR/offsite/logs" >/dev/null 2>"$PDIR/.logs.err"; then :; else logs_error=$(head -c 200 "$PDIR/.logs.err"); fi
  rm -f "$PDIR/.logs.err"
fi

# ---- the newest error digest
d=$(ls -1 /data/reports/errors-*.md 2>/dev/null | sort | tail -1)
if [ -n "$d" ]; then cp "$d" "$PDIR/.errors.tmp" && chown "$OWNER" "$PDIR/.errors.tmp" && chmod 640 "$PDIR/.errors.tmp" && mv -f "$PDIR/.errors.tmp" "$PDIR/errors-latest.md"; fi

# ---- health.json
containers=$(docker ps -a --filter name=crm- --format '{{.Names}}' 2>/dev/null | sort | while read -r n; do
  docker inspect -f '{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.RestartCount}}|{{.State.StartedAt}}|{{.Config.Image}}' "$n" 2>/dev/null; done)
PREP="$prep" PREP_ERROR="$prep_error" ARCHIVE_ERROR="$archive_error" LOGS_ERROR="$logs_error" CONTAINERS="$containers" PDIR="$PDIR" python3 -I - <<'PY' > "$PDIR/.health.tmp"
import json, os, shutil, subprocess, glob, datetime
def unit(u):
    r = subprocess.run(['systemctl', 'show', '-p', 'Result', '-p', 'ExecMainExitTimestamp', '--value', u + '.service'], capture_output=True, text=True)
    parts = (r.stdout or '').strip().split('\n')
    return {'unit': u, 'result': parts[0] if parts else None, 'lastRun': parts[1] if len(parts) > 1 else None}
def newest(pattern):
    xs = sorted(glob.glob(pattern))
    if not xs: return None
    p = xs[-1]; st = os.stat(p)
    size = sum(os.path.getsize(os.path.join(dp, f)) for dp, _, fs in os.walk(p) for f in fs) if os.path.isdir(p) else st.st_size
    return {'name': os.path.basename(p), 'bytes': size, 'at': datetime.datetime.utcfromtimestamp(st.st_mtime).isoformat() + 'Z'}
cs = []
for line in os.environ.get('CONTAINERS', '').splitlines():
    p = line.split('|')
    if len(p) < 6: continue
    cs.append({'name': p[0].lstrip('/'), 'state': p[1], 'health': p[2] or None, 'restarts': int(p[3] or 0), 'startedAt': p[4], 'image': p[5]})
du = shutil.disk_usage('/')
pd = os.environ['PDIR']
print(json.dumps({
  'at': datetime.datetime.utcnow().isoformat() + 'Z',
  'containers': cs,
  'disk': {'total': du.total, 'used': du.used, 'free': du.free, 'usedPct': round(du.used * 100 / du.total, 1)},
  'backups': {'database': newest('/data/backups/db/*'), 'secrets': newest('/data/backups/secrets/secrets-*.tar.gpg'),
              'offsitePrepared': newest(pd + '/offsite/one-backup-2*.tar.gpg'), 'offsitePrep': os.environ.get('PREP') or None, 'offsitePrepError': os.environ.get('PREP_ERROR') or None,
              'archivePrepared': newest(pd + '/offsite/one-backup-archive-*.tar.gpg'), 'archiveError': os.environ.get('ARCHIVE_ERROR') or None,
              'logsPrepared': newest(pd + '/offsite/logs/one-logs-*.tar.gz.gpg'), 'logsError': os.environ.get('LOGS_ERROR') or None},
  'timers': [unit(u) for u in ['crm-backup', 'crm-secrets-backup', 'crm-error-digest', 'crm-admin-host']],
}))
PY
chown "$OWNER" "$PDIR/.health.tmp"; chmod 640 "$PDIR/.health.tmp"; mv -f "$PDIR/.health.tmp" "$PDIR/health.json"
