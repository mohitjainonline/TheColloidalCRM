#!/usr/bin/env bash
# Installs the daily error digest timer (03:20 UTC = 08:50 IST): deploy/error-digest.sh -> /data/reports/errors-YYYYMMDD.md
set -euo pipefail
cp /dev/stdin /etc/systemd/system/crm-error-digest.service <<'U'
[Unit]
Description=One: daily error digest (/data/reports/errors-YYYYMMDD.md)
[Service]
Type=oneshot
ExecStart=/var/www/deploy/error-digest.sh
U
cp /dev/stdin /etc/systemd/system/crm-error-digest.timer <<'U'
[Unit]
Description=One: daily error digest at 03:20 UTC (08:50 IST)
[Timer]
OnCalendar=*-*-* 03:20:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
U
systemctl daemon-reload && systemctl enable --now crm-error-digest.timer
