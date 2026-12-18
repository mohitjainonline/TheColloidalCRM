#!/usr/bin/env bash
# Installs the host's part of One Admin (N13): deploy/admin-host.sh every 5 minutes (health.json, the newest error digest,
# the daily GPG-encrypted backup set, the one-time archive and the daily cleaned + encrypted logs that core uploads to the owner's Google Drive).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
cat > /etc/systemd/system/crm-admin-host.service <<U
[Unit]
Description=One Admin: health file, error digest copy, encrypted backup set (N13)
[Service]
Type=oneshot
ExecStart=$HERE/admin-host.sh
U
cat > /etc/systemd/system/crm-admin-host.timer <<'U'
[Unit]
Description=One Admin host job every 5 minutes
[Timer]
OnCalendar=*:0/5
Persistent=true
[Install]
WantedBy=timers.target
U
systemctl daemon-reload
systemctl enable --now crm-admin-host.timer
systemctl start crm-admin-host.service
echo "crm-admin-host: $(systemctl show -p Result --value crm-admin-host.service)"
