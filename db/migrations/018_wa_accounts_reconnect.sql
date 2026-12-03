-- P33: a WhatsApp number can be connected again after it was disconnected (also from another workspace).
-- "One number -> one workspace" now holds for ACTIVE rows only; disconnecting a number marks its row inactive
-- (the row stays, for the audit trail and old references).
ALTER TABLE wa_accounts ADD COLUMN active boolean NOT NULL DEFAULT true;
UPDATE wa_accounts wa SET active = false FROM connections c WHERE c.id = wa.connection_id AND c.status = 'disconnected';
ALTER TABLE wa_accounts DROP CONSTRAINT wa_accounts_phone_number_id_key;
CREATE UNIQUE INDEX wa_accounts_active_number ON wa_accounts (phone_number_id) WHERE active;
