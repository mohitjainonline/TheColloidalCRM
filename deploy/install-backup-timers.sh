#!/usr/bin/env bash
# Installs the systemd units for both backups (idempotent). Run as root once per server:  ./deploy/install-backup-timers.sh
#   crm-backup.timer           nightly 02:15  -> deploy/backup.sh (DB dump + files + encrypted secrets)
#   crm-secrets-backup.path    on change of /data/crm.env -> deploy/backup-secrets.sh
#   crm-secrets-backup.timer   daily 02:40 (catches container env changes)
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd)
cat > /etc/systemd/system/crm-backup.service <<U
[Unit]
Description=CRM nightly backup (Postgres dump + files)
[Service]
Type=oneshot
ExecStart=$D/backup.sh
U
cat > /etc/systemd/system/crm-backup.timer <<U
[Unit]
Description=Nightly CRM backup
[Timer]
OnCalendar=*-*-* 02:15
Persistent=true
RandomizedDelaySec=300
[Install]
WantedBy=timers.target
U
cat > /etc/systemd/system/crm-secrets-backup.service <<U
[Unit]
Description=CRM encrypted secrets backup (MASTER_KEY etc.)
[Service]
Type=oneshot
ExecStart=$D/backup-secrets.sh
U
cat > /etc/systemd/system/crm-secrets-backup.path <<U
[Unit]
Description=Back up CRM secrets whenever /data/crm.env changes
[Path]
PathChanged=/data/crm.env
Unit=crm-secrets-backup.service
[Install]
WantedBy=multi-user.target
U
cat > /etc/systemd/system/crm-secrets-backup.timer <<U
[Unit]
Description=Daily CRM secrets backup check
[Timer]
OnCalendar=*-*-* 02:40
Persistent=true
[Install]
WantedBy=timers.target
U
systemctl daemon-reload
systemctl enable --now crm-backup.timer crm-secrets-backup.path crm-secrets-backup.timer >/dev/null
systemctl list-timers 'crm-*' --no-pager
