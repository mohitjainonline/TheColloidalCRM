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

Products and prices (P12) also stay in core: `client.products.list/get/create/update` (`core:products_read` / `core:products_write`; no stock columns) and `client.pricing.quote(tenantId, customerId, lines)` (`core:pricing_read`), which is the only trusted way to price an order line.

Customers (P11) stay in core: `client.customers.list(tenantId, { q, ids, whatsapp })`, `.get`, `.create`, `.update` with `core:customers_read` / `core:customers_write` in `permissions`. Listen to `customer.created/updated/deleted` to keep a local copy.

Talking to other apps (P8):

- Calling: `client.call('inventory', '/reserve', { tenantId, method: 'POST', body })`. Core checks that your `permissions` include the target's scope for that operation.
- Serving: list the operation in `provides` (`{ name, scope, write }`) and pass `api: { reserve: async (req) => ... }` to `createAppServer`.
- Idempotent operations: `store.once('reserve:' + orderId, async (t) => ...)` gives a repeat the first result.
- Events: `t.publish(type, payload)` inside the transaction. Run an `OutboxPoller` with `send: (ev) => client.publishEvents(ev)`. Handle incoming events with `events: { 'order.cancelled': async (t, e) => ... }`.
- Sagas: `startSaga(t, 'place-order', orderId, data)` in the business transaction, `runner.run(store, orderId)` right after commit, and `runner.start()` for retries. See `src/saga/saga.ts`.

UI (P9): pass `uiDir` to `createAppServer` and list `ui: { bundle: '/ui/app.js', nav: [...] }` in the manifest. The bundle runs in the shell's sandboxed frame and talks only through `window.crm` (see `apps/web/lib/appFrame.ts`).

Engines: Postgres today. MySQL (P26) and Google Sheets (P23) adapters implement the same `EngineAdapter`.
