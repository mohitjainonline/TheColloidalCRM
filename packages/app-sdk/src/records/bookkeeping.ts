import type { Column, ColType, Schema, Table } from './schema.js';

/**
 * The SDK's own tables, as records (R2): the outbox, processed events (dedupe), idempotency (once) and the store owner.
 * Same names and columns as the SQL bookkeeping the migrator creates (store/migrations.ts) and the Sheets tabs
 * (store/sheets-layout.ts), so the same records code works on every engine.
 */
const c = (name: string, type: ColType, nullable = false): Column => ({ name, type, nullable, scale: 0 });
export function bookkeepingTables(): Table[] {
  return [
    { name: 'outbox', key: 'id', columns: [c('id', 'uuid'), c('tenant_id', 'text'), c('event_type', 'text'), c('payload', 'json', true), c('created_at', 'timestamp'), c('published_at', 'timestamp', true)], unique: [], index: [] },
    { name: 'processed_events', key: 'event_id', columns: [c('event_id', 'text'), c('event_type', 'text'), c('processed_at', 'timestamp')], unique: [], index: [] },
    { name: 'idempotency', key: 'key', columns: [c('key', 'text'), c('result', 'json', true), c('created_at', 'timestamp')], unique: [], index: [] },
    { name: 'store_owner', key: 'tenant_id', columns: [c('tenant_id', 'text')], unique: [], index: [] }
  ];
}

/** The app's schema plus the bookkeeping tables, for data access (migrations use the app's steps only). */
export function withBookkeeping(schema: Schema): Schema {
  const tables = new Map(schema.tables);
  for (const t of bookkeepingTables()) {
    if (tables.has(t.name)) throw new Error(`the table name "${t.name}" is reserved by the SDK`);
    tables.set(t.name, t);
  }
  return { ...schema, tables };
}
