import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createAppServer, StoreManager, uuidv7, type EventHandler, type KeyInput, type StoreResolver } from '@crm/app-sdk';
import { manifest } from './manifest.js';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
export const UI_DIR = fileURLToPath(new URL('../ui', import.meta.url));

const newGreeting = z.object({ name: z.string().trim().min(1).max(80) });

/** greeting.created -> count per name. Portable upsert: update, insert if nothing was updated. */
const countGreeting: EventHandler = async ({ db, table }, e) => {
  const { name } = e.payload as { name: string };
  const n = await db.execute(`UPDATE ${table('greeting_stats')} SET count = count + 1 WHERE name = $1`, [name]);
  if (n === 0) await db.execute(`INSERT INTO ${table('greeting_stats')} (name, count) VALUES ($1, 1)`, [name]);
};

export function buildStores(resolver: StoreResolver, maxStores?: number): StoreManager {
  return new StoreManager({ manifest, resolver, migrationsDir: MIGRATIONS_DIR, maxStores });
}

export function buildHelloApp(o: { corePublicKey: KeyInput; stores: StoreManager; logger?: boolean }) {
  return createAppServer({
    manifest, corePublicKey: o.corePublicKey, stores: o.stores, logger: o.logger, uiDir: UI_DIR,
    events: { 'greeting.created': countGreeting },
    routes: (app) => {
      app.post('/greetings', async (req, reply) => {
        const { name } = newGreeting.parse(req.body);
        const store = await req.store();
        const g = { id: uuidv7(), name, message: `Hello, ${name}!`, createdAt: new Date().toISOString() };
        await store.tx(async ({ db, table, publish }) => {
          await db.execute(`INSERT INTO ${table('greetings')} (id, name, message, created_at) VALUES ($1, $2, $3, $4)`, [g.id, g.name, g.message, g.createdAt]);
          await publish('greeting.created', { id: g.id, name: g.name });
        });
        return reply.code(201).send(g);
      });

      app.get('/greetings', async (req) => {
        const store = await req.store();
        const rows = await store.tx(({ db, table }) =>
          db.query<{ id: string; name: string; message: string; created_at: Date }>(`SELECT id, name, message, created_at FROM ${table('greetings')} ORDER BY created_at DESC, id DESC LIMIT 100`));
        return { items: rows.map((r) => ({ id: r.id, name: r.name, message: r.message, createdAt: new Date(r.created_at).toISOString() })) };
      });

      app.get('/stats', async (req) => {
        const store = await req.store();
        const rows = await store.tx(({ db, table }) => db.query<{ name: string; count: number }>(`SELECT name, count FROM ${table('greeting_stats')} ORDER BY name`));
        return { items: rows };
      });
    }
  });
}
