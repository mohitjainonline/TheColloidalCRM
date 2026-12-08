// The records contract on Postgres (R1): each case on a fresh scratch database, migrated from the schema by the SDK.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { hasDatabase, scratchDatabase } from '../testing/index.js';
import { StoreManager, staticResolver } from '../store/manager.js';
import { contractSchema, recordsContract } from './contract.js';
import { defineSchema } from './schema.js';
import { postgresDialect, schemaMigrations } from './sql.js';

const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const manifest = { slug: 'rct', tablePrefix: 'rct_', engines: ['postgres' as const], events: { emits: [], consumes: [] } };

for (const c of recordsContract) {
  test(`records on postgres: ${c.name}`, { skip: !hasDatabase }, async () => {
    const d = await scratchDatabase('rct'); cleanup.push(d.drop);
    const stores = new StoreManager({ manifest, schema: contractSchema, migrationsDir: '/nonexistent', resolver: staticResolver(() => ({ id: d.url, engine: 'postgres', connection: d.url })) });
    cleanup.push(() => stores.close());
    const s = await stores.forTenant('T1');
    await c.run((fn) => s.records(({ rec }) => fn(rec)));
  });
}

test('records schema: generated DDL carries the prefix, keys, unique keys, indexes and later columns (nullable)', () => {
  const m = schemaMigrations(contractSchema, postgresDialect);
  assert.deepEqual(m.map((x) => x.version), [1, 2, 3]);
  assert.match(m[0]!.sql, /CREATE TABLE "rct_items" \("id" uuid NOT NULL, "sku" text NOT NULL, "qty" integer NOT NULL, "price" numeric\(18,2\) NOT NULL, "active" boolean NOT NULL, "data" jsonb, "created_at" timestamptz NOT NULL, "note" text, PRIMARY KEY \("id"\)\)/);
  assert.match(m[0]!.sql, /CREATE UNIQUE INDEX "rct_items__sku_uq" ON "rct_items" \("sku"\)/);
  assert.match(m[1]!.sql, /ALTER TABLE "rct_items" ADD COLUMN "color" text;/);
  assert.throws(() => defineSchema('rct_', [{ version: 2, tables: {} }]), /without gaps/);
  assert.throws(() => defineSchema('rct_', [{ version: 1, tables: { x: { key: 'id', columns: { id: 'uuid', y: 'float' as never } } } }]), /unknown type/);
  assert.throws(() => defineSchema('rct_', [{ version: 1, tables: { x: { key: 'nope', columns: { id: 'uuid' } } } }]), /no column "x.nope"/);
  assert.throws(() => defineSchema('rct_', [{ version: 1, tables: { x: { key: 'id', columns: { id: 'uuid' }, unique: [['zz']] } } }]), /no column "x.zz"/);
});
