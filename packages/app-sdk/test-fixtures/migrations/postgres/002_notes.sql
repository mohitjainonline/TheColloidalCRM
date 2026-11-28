CREATE TABLE tst_notes (id uuid PRIMARY KEY, item_id uuid NOT NULL REFERENCES tst_items (id), body text NOT NULL);
