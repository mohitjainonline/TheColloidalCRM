-- fixture app "tst_" used by the SDK's own tests
CREATE TABLE tst_items (id uuid PRIMARY KEY, sku text NOT NULL, qty int NOT NULL CHECK (qty >= 0));
CREATE UNIQUE INDEX tst_items_sku ON tst_items (sku);
