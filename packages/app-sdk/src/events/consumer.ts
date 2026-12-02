import type { RecordsTx, TenantStore, Tx } from '../store/manager.js';

export interface IncomingEvent { eventId: string; tenantId: string; type: string; payload: unknown; source: string }
export type EventHandler = (t: Tx, e: IncomingEvent) => Promise<void>;
/** An event handler of a records app (portable: every engine). */
export type RecordsEventHandler = (r: RecordsTx, e: IncomingEvent) => Promise<void>;

/** consumeOnce for records apps: the event id is recorded in the same records transaction as the handler's changes. */
export async function consumeOnceRecords(store: TenantStore, e: IncomingEvent, handler: RecordsEventHandler): Promise<'processed' | 'duplicate'> {
  return store.records(async (r) => {
    if (!(await r.rec.insertIfAbsent('processed_events', { event_id: e.eventId, event_type: e.type, processed_at: new Date() }))) return 'duplicate' as const;
    await handler(r, e);
    return 'processed' as const;
  });
}

/**
 * Runs the handler and records the event id in the SAME transaction, so a redelivered event is skipped and a handler
 * that fails leaves no trace (core retries it).
 */
export async function consumeOnce(store: TenantStore, e: IncomingEvent, handler: EventHandler): Promise<'processed' | 'duplicate'> {
  const table = store.table('processed_events');
  const seen = async () => store.tx(async ({ db }) => (await db.query(`SELECT 1 AS x FROM ${table} WHERE event_id = $1`, [e.eventId])).length > 0);
  try {
    return await store.tx(async (t) => {
      if ((await t.db.query(`SELECT 1 AS x FROM ${table} WHERE event_id = $1`, [e.eventId])).length) return 'duplicate' as const;
      await handler(t, e);
      await t.db.execute(`INSERT INTO ${table} (event_id, event_type) VALUES ($1, $2)`, [e.eventId, e.type]);
      return 'processed' as const;
    });
  } catch (err) {
    // two deliveries raced: the loser hits the primary key. Any other unique violation is the handler's own error.
    if (store.adapter.isUniqueViolation(err) && (await seen())) return 'duplicate';
    throw err;
  }
}
