-- N13 (2026-12-18, autopilot #2): what each off-server upload to the owner's Google Drive was — the daily database set,
-- the one-time archive of all server backups, or one day's cleaned + encrypted logs — and the separate Drive folder
-- "One Logs (encrypted)". Only adds; nothing existing changes meaning (old runs are daily / weekly database sets).
ALTER TABLE platform_backup_runs ADD COLUMN kind text NOT NULL DEFAULT 'backup' CHECK (kind IN ('backup', 'archive', 'logs'));
CREATE INDEX platform_backup_runs_kind ON platform_backup_runs (kind, set_name);
ALTER TABLE platform_drive ADD COLUMN logs_folder_id text;
ALTER TABLE platform_drive ADD COLUMN logs_folder_url text;
