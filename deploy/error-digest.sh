#!/usr/bin/env bash
# Daily error digest (owner's ask 2026-12-12: "ek agent jo daily system me error logs dekhe aur uspe kaam kare").
# Collects the last 24 h of warnings/errors from every crm-* container (pino JSON: level 40 warn, 50 error, 60 fatal),
# groups them by message + code, adds health facts (restarts, unhealthy, disk, backup timers, Caddy errors) and writes
# /data/reports/errors-YYYYMMDD.md (root-only). Query strings and token-like values are cut out, so no OAuth code,
# pay token or key lands in the report. The daily scheduled review reads this file and fixes what it can (no deploy).
set -uo pipefail
SINCE=${SINCE:-24h}
OUT_DIR=/data/reports; mkdir -p "$OUT_DIR"; chmod 700 "$OUT_DIR"
OUT="$OUT_DIR/errors-$(date -u +%Y%m%d).md"
TMP=$(mktemp); trap 'rm -f "$TMP"' EXIT

{
  echo "# Error digest $(date -u '+%Y-%m-%d %H:%M UTC') (last $SINCE)"
  echo
  echo "## Containers"
  docker ps -a --filter name=crm- --format '{{.Names}}|{{.Status}}' | while IFS='|' read -r n s; do
    r=$(docker inspect -f '{{.RestartCount}}' "$n" 2>/dev/null || echo ?)
    flag=""; case "$s" in *unhealthy*|Exited*|Restarting*) flag=" **← check**";; esac
    echo "- $n: $s (restarts $r)$flag"
  done
  echo
  echo "## Disk"
  df -h / /data 2>/dev/null | awk 'NR==1 || !seen[$0]++' | sed 's/^/    /'
  echo
  echo "## Backup timers"
  for u in crm-backup crm-secrets-backup; do echo "- $u: $(systemctl show -p Result --value $u.service 2>/dev/null) (last $(systemctl show -p ExecMainExitTimestamp --value $u.service 2>/dev/null))"; done
  echo
  echo "## App logs: warnings and errors, grouped"
} > "$OUT"

for n in $(docker ps --filter name=crm- --format '{{.Names}}' | grep -v -e crm-test-mysql -e crm-postgres -e crm-caddy | sort); do
  docker logs --since "$SINCE" "$n" 2>&1 | python3 -I -c '
import json, re, sys, collections
name = sys.argv[1]
groups = collections.Counter(); sample = {}
other = collections.Counter()
SECRETS = re.compile(r"(\?[^\s\"]*)|([A-Za-z0-9_\-]{32,})")
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try:
        j = json.loads(line)
    except Exception:
        if re.search(r"\b(error|fatal|unhandled|ECONN|exception)\b", line, re.I):
            other[SECRETS.sub("…", line)[:200]] += 1
        continue
    lvl = j.get("level", 30)
    if not isinstance(lvl, int) or lvl < 40: continue
    msg = str(j.get("msg", ""))[:120]
    code = j.get("code") or (j.get("err") or {}).get("code") or ""
    url = str((j.get("req") or {}).get("url", "")).split("?")[0]
    url = re.sub(r"/[0-9a-f-]{20,}|/[A-Za-z0-9_\-]{24,}", "/…", url)
    key = ("ERROR" if lvl >= 50 else "warn", msg, str(code), url)
    groups[key] += 1
    if key not in sample:
        detail = j.get("detail") or (j.get("err") or {}).get("message") or ""
        sample[key] = SECRETS.sub("…", str(detail))[:200]
if groups or other:
    print(f"\n### {name}")
    for (lv, msg, code, url), c in groups.most_common(30):
        extra = f" — {sample[(lv, msg, code, url)]}" if sample[(lv, msg, code, url)] else ""
        print(f"- {lv} ×{c}: {msg}" + (f" [{code}]" if code else "") + (f" {url}" if url else "") + extra)
    for l, c in other.most_common(10):
        print(f"- text ×{c}: {l}")
' "$n" >> "$TMP"
done
if [ -s "$TMP" ]; then cat "$TMP" >> "$OUT"; else echo "No warnings or errors in app logs." >> "$OUT"; fi

{
  echo
  echo "## Postgres errors"
  docker logs --since "$SINCE" crm-postgres 2>&1 | grep -E "ERROR|FATAL|PANIC" | sed -E 's/^[0-9-]+ [0-9:.]+ [A-Z]+ \[[0-9]+\] //; s/[A-Za-z0-9_\-]{32,}/…/g' | cut -c1-200 | sort | uniq -c | sort -rn | head -15 | sed 's/^/    /'
  echo
  echo "## Caddy (proxy) errors"
  docker logs --since "$SINCE" crm-caddy 2>&1 | grep -E '"level":"(error|warn)"' | python3 -I -c '
import json, sys, collections
c = collections.Counter()
for l in sys.stdin:
    try: j = json.loads(l)
    except Exception: continue
    c[(j.get("logger",""), str(j.get("msg",""))[:120])] += 1
for (lg, m), n in c.most_common(10): print(f"    {n} {lg}: {m}")
'
} >> "$OUT"
chmod 600 "$OUT"
# keep 60 days
find "$OUT_DIR" -name 'errors-*.md' -mtime +60 -delete
echo "$OUT"
