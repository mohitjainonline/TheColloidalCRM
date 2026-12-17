#!/usr/bin/env bash
# N13 One Admin — the host's part, every 5 minutes (systemd timer crm-admin-host, installed by install-admin-host.sh).
# Writes into the platform folder that core reads (/data/files/_platform = /files/_platform in crm-api / crm-worker):
#   health.json        containers (state, health, restarts), disk, backups, timers, the prepared off-server set
#   errors-latest.md   a copy of the newest daily error digest (it already cuts tokens and query strings)
#   offsite/           the encrypted backup set for Google Drive (offsite-prep.sh; GPG with the root-only passphrase):
#                      every Sunday after the nightly backup, the first time, and when One Admin asks ("request" file)
# Core never gets the passphrase, the docker socket or anything readable from the backups: only this metadata and ciphertext.
set -uo pipefail
PDIR=${PLATFORM_DIR:-/data/files/_platform}
OWNER=${PLATFORM_OWNER:-1000:1000}
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$PDIR/offsite" "$PDIR/tester"
chown "$OWNER" "$PDIR" "$PDIR/offsite" "$PDIR/tester"; chmod 750 "$PDIR" "$PDIR/offsite" "$PDIR/tester"

# ---- the encrypted set (before health.json, so the page shows it)
today=$(date -u +%Y%m%d)
prep=""
if [ -f "$PDIR/offsite/request" ]; then prep="requested"
elif ! ls "$PDIR/offsite"/one-backup-*.tar.gpg >/dev/null 2>&1; then prep="first"
elif [ "$(date -u +%u)" = 7 ] && [ "$(date -u +%H)" -ge 3 ] && [ ! -f "$PDIR/offsite/one-backup-$today.tar.gpg" ]; then prep="weekly"
fi
prep_error=""
if [ -n "$prep" ]; then
  if OWNER="$OWNER" "$HERE/offsite-prep.sh" "$PDIR/offsite" >/dev/null 2>"$PDIR/.prep.err"; then rm -f "$PDIR/offsite/request"; else prep_error=$(head -c 200 "$PDIR/.prep.err"); fi
  rm -f "$PDIR/.prep.err"
fi

# ---- the newest error digest
d=$(ls -1 /data/reports/errors-*.md 2>/dev/null | sort | tail -1)
if [ -n "$d" ]; then cp "$d" "$PDIR/.errors.tmp" && chown "$OWNER" "$PDIR/.errors.tmp" && chmod 640 "$PDIR/.errors.tmp" && mv -f "$PDIR/.errors.tmp" "$PDIR/errors-latest.md"; fi

# ---- health.json
containers=$(docker ps -a --filter name=crm- --format '{{.Names}}' 2>/dev/null | sort | while read -r n; do
  docker inspect -f '{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.RestartCount}}|{{.State.StartedAt}}|{{.Config.Image}}' "$n" 2>/dev/null; done)
PREP="$prep" PREP_ERROR="$prep_error" CONTAINERS="$containers" PDIR="$PDIR" python3 -I - <<'PY' > "$PDIR/.health.tmp"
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
              'offsitePrepared': newest(pd + '/offsite/one-backup-*.tar.gpg'), 'offsitePrep': os.environ.get('PREP') or None, 'offsitePrepError': os.environ.get('PREP_ERROR') or None},
  'timers': [unit(u) for u in ['crm-backup', 'crm-secrets-backup', 'crm-error-digest', 'crm-admin-host']],
}))
PY
chown "$OWNER" "$PDIR/.health.tmp"; chmod 640 "$PDIR/.health.tmp"; mv -f "$PDIR/.health.tmp" "$PDIR/health.json"
