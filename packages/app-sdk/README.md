# @crm/app-sdk

Everything an app container needs: manifest validation, core-signed token checks, tenant context, per-tenant stores with
migrations, the outbox and event consumer, and the client for core's internal API. Design: [`docs/apps-architecture.md`](../../docs/apps-architecture.md).
Folder layout and the rules for an app: section 8 there. The sample app is [`apps/hello`](../../apps/hello).

```ts
const stores = new StoreManager({ manifest, resolver, migrationsDir });
const app = await createAppServer({ manifest, corePublicKey, stores, events: { 'stock.reserved': onReserved }, routes: (app) => {
  app.post('/orders', async (req) => {
    const store = await req.store();                         // this tenant's store for this app, migrated on first use
    return store.tx(async ({ db, table, publish }) => {      // one transaction
      await db.execute(`INSERT INTO ${table('orders')} (id, ...) VALUES ($1, ...)`, [uuidv7(), ...]);
      await publish('order.created', { ... });               // delivered only if the transaction commits
    });
  });
} });
```

Rules the SDK enforces:

- Requests without a core token for this app (`aud` = slug, `iss` = core) get 401. `req.ctx.tenantId` comes only from that token.
- `read_only` entitlement: anything but GET/HEAD gets 403 `app_read_only`.
- Every table, index and reference in a migration must use the app's `tablePrefix`, so foreign keys into another app are refused.
- One store belongs to one tenant (`<prefix>store_owner`).
- `publish()` only accepts events listed in `events.emits`. `/_events` only runs handlers for `events.consumes`, and only for deliveries from core.

SQL uses `$1, $2` placeholders on every engine. Keep it portable: generate IDs in the app with `uuidv7()`, no `RETURNING`, no `similarity()`, read and write JSON whole.

Engines: Postgres today. MySQL (P26) and Google Sheets (P23) adapters implement the same `EngineAdapter`.
