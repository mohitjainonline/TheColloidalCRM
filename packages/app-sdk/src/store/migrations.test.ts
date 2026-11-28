import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPrefixes, loadMigrations } from './migrations.js';

const m = (sql: string) => ({ version: 1, name: '001_x.sql', sql });

test('migrations: prefixed tables, indexes and own references pass', () => {
  checkPrefixes(m(`
    -- create table customers (this comment must not count)
    CREATE TABLE IF NOT EXISTS ord_orders (id uuid PRIMARY KEY, customer_id uuid NOT NULL);
    CREATE TABLE ord_lines (id uuid PRIMARY KEY, order_id uuid REFERENCES ord_orders (id) ON DELETE CASCADE);
    CREATE UNIQUE INDEX ord_lines_order ON ord_lines (order_id);
    ALTER TABLE ord_orders ADD COLUMN note text;`), 'ord_');
});

test('migrations: unprefixed objects and references into another app are refused', () => {
  assert.throws(() => checkPrefixes(m('CREATE TABLE orders (id uuid)'), 'ord_'), /orders/);
  assert.throws(() => checkPrefixes(m('CREATE INDEX ord_x ON cus_customers (name)'), 'ord_'), /cus_customers/);
  assert.throws(() => checkPrefixes(m('CREATE INDEX lines_idx ON ord_lines (id)'), 'ord_'), /lines_idx/);
  assert.throws(() => checkPrefixes(m('CREATE TABLE ord_o (c uuid REFERENCES cus_customers (id))'), 'ord_'), /cus_customers/);
  assert.throws(() => checkPrefixes(m('DROP TABLE IF EXISTS invoices'), 'ord_'), /invoices/);
});

test('migrations: files load in order and gaps in numbering are refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-mig-'));
  try {
    await mkdir(join(dir, 'postgres'));
    await writeFile(join(dir, 'postgres', '001_a.sql'), 'SELECT 1');
    await writeFile(join(dir, 'postgres', '002_b.sql'), 'SELECT 2');
    await writeFile(join(dir, 'postgres', 'README.md'), 'ignored');
    assert.deepEqual((await loadMigrations(dir, 'postgres')).map((x) => x.name), ['001_a.sql', '002_b.sql']);
    assert.deepEqual(await loadMigrations(dir, 'mysql'), []);
    await writeFile(join(dir, 'postgres', '004_d.sql'), 'SELECT 4');
    await assert.rejects(loadMigrations(dir, 'postgres'), /without gaps/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
