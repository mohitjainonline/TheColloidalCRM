-- Product photos in the workspace's own Google Drive (2026-12-11): the same Google sign-in as Google Sheets (scope
-- drive.file, the same callback address), with what it is for. The Drive connection itself is a row in `connections`
-- (kind 'other', provider 'google_drive'; refresh token in the vault, the folder id in config). One keeps no photo itself.
ALTER TABLE oauth_states ADD COLUMN purpose text NOT NULL DEFAULT 'sheet' CHECK (purpose IN ('sheet', 'drive_photos'));
