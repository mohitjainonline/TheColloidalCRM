#!/usr/bin/env bash
# One day's logs, cleaned and encrypted, for the owner's Google Drive (N13; runs on the HOST as root — the passphrase
# file is root-only and never enters a container):
#   one-logs-<YYYYMMDD>.tar.gz.gpg   the last $SINCE of every crm-* container's log + that day's error digest,
#                                    each line cleaned by redact-logs.py (query strings, tokens, keys, e-mails, phones),
#                                    tar + gzip, then GPG AES-256 with the backup passphrase
# Keeps the newest $KEEP files in OUT_DIR (Drive keeps 90 days; the server needs only the last few).
#   ./deploy/logs-prep.sh <OUT_DIR>
# Env (tests / other paths): PASS, DATE, SINCE (default 24h), KEEP (default 3), OWNER, DIGEST_DIR (default /data/reports),
#   LOG_SOURCE_DIR — read <name>.log files from this folder instead of `docker logs` (tests).
# Open: gpg -d --batch --passphrase-file /root/.crm-backup-passphrase one-logs-<date>.tar.gz.gpg | tar -xz
set -euo pipefail
OUT=${1:?usage: logs-prep.sh <OUT_DIR>}
PASS=${PASS:-/root/.crm-backup-passphrase}
TS=${DATE:-$(date -u +%Y%m%d)}
SINCE=${SINCE:-24h}
KEEP=${KEEP:-3}
DIGEST_DIR=${DIGEST_DIR:-/data/reports}
HERE=$(cd "$(dirname "$0")" && pwd)
[ -s "$PASS" ] || { echo "no passphrase file $PASS" >&2; exit 1; }
umask 077; mkdir -p "$OUT"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/one-logs-$TS"
if [ -n "${LOG_SOURCE_DIR:-}" ]; then
  for f in "$LOG_SOURCE_DIR"/*.log; do [ -e "$f" ] || continue
    python3 -I "$HERE/redact-logs.py" < "$f" > "$work/one-logs-$TS/$(basename "$f")"; done
else
  for n in $(docker ps -a --filter name=crm- --format '{{.Names}}' | grep -v -e '^crm-test-' | sort); do
    docker logs --since "$SINCE" "$n" 2>&1 | python3 -I "$HERE/redact-logs.py" > "$work/one-logs-$TS/$n.log" || true
  done
fi
d=$(ls -1 "$DIGEST_DIR"/errors-*.md 2>/dev/null | sort | tail -1 || true)
[ -n "$d" ] && python3 -I "$HERE/redact-logs.py" < "$d" > "$work/one-logs-$TS/$(basename "$d")"
printf 'One logs for %s (last %s, cleaned: query strings, tokens, keys, e-mails, phone numbers cut)\n' "$TS" "$SINCE" > "$work/one-logs-$TS/README.txt"
tmp="$OUT/.one-logs-$TS.tmp"
tar -C "$work" -czf - "one-logs-$TS" | gpg --batch --yes --symmetric --cipher-algo AES256 --passphrase-file "$PASS" -o "$tmp"
mv -f "$tmp" "$OUT/one-logs-$TS.tar.gz.gpg"
ls -1 "$OUT"/one-logs-*.tar.gz.gpg 2>/dev/null | sort | head -n -"$KEEP" | xargs -r rm -f
if [ -n "${OWNER:-}" ]; then chown "$OWNER" "$OUT" "$OUT"/one-logs-*.tar.gz.gpg; chmod 750 "$OUT"; chmod 640 "$OUT"/one-logs-*.tar.gz.gpg; fi
echo "logs prepared $TS ($(ls "$work/one-logs-$TS" | wc -l) files)"
