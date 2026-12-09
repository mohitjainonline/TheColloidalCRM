# BYODB design: customer data lives in the customer's own database

Status: proposal (nothing here is built yet). Written against the code as of migration 007.

> **Update 2026-11-28:** the product is now a free core plus paid apps, one container per app. See [`apps-architecture.md`](apps-architecture.md). What changes here: the data store is chosen **per (tenant, app)**, not only per tenant (§5 there); the single `UnitOfWork` spanning all modules (§3 below) becomes one `TenantStore` per app, each app migrating only its own prefixed tables; cross-app writes use a saga instead of one transaction (§6 there). Engines, safety rules, portability rules, Sheets mode and the hosted add-on below still apply.

## 1. Principle

The platform runs the **application** and holds the **control plane** only. All business records (customers, products, stock, orders, invoices, payments, ledger, conversations) live in a database the **customer** owns and connects. Customers who do not have one can buy a **hosted database** from us as a paid add-on.

```mermaid
flowchart LR
  subgraph Platform["Platform server (ours)"]
    UI[Web UI] --> API
    API --> CP[(Control plane DB\nPostgres)]
    API --> DAL[Data access layer\nTenantStore + adapters]
    WK[Worker\nwebhook buffer, retries]
    WK --> CP
    WK --> DAL
  end
  WA[WhatsApp / Razorpay\nwebhooks] --> API
  DAL -- TLS, allow-listed IP --> T1[(Customer A\nPostgres)]
  DAL -- TLS --> T2[(Customer B\nMySQL)]
  DAL -- TLS --> T3[(Customer C\nMSSQL)]
  DAL --> H[(Hosted DB\npaid add-on)]
```

## 2. What stays on the platform (control plane) and what moves

| Stays on the platform | Why |
|---|---|
| `users`, `tenants`, `memberships`, `roles`, `sessions`, `otp_challenges` | login and access control |
| `plans`, `subscriptions`, `saas_invoices` | our own billing |
| `connections` (+ vault-encrypted secrets) | AI keys, gateway keys, **database credentials** |
| `wa_accounts` | phone-number-id to tenant routing for inbound WhatsApp |
| `webhook_endpoints` (config only) | the tenant's outbound webhook settings |
| `ai_usage_log` | metering and limits; counts only, never content (already true) |
| `plugins`, `plugin_installs`, `wa_templates` (config) | catalogue and settings |
| `audit_log` (platform scope) | logins, connection and role changes, DB connect/disconnect |
| **new:** `inbound_buffer` | short-lived encrypted holding area for webhooks when the tenant DB is down (section 7) |
| **new:** `data_stores` | per-tenant DB engine, host, status, schema version, last health check |

| Moves to the tenant database (data plane) | |
|---|---|
| `customer_groups`, `customers`, `customer_contacts`, `customer_addresses`, `consents`, `customer_notes`, `vendors` | |
| `products`, `product_files`, `stock_levels`, `stock_movements` | |
| `price_lists`, `price_list_items`, `customer_product_prices` | |
| `orders`, `order_lines`, `order_status_history` | |
| `invoices`, `invoice_lines`, `payments`, `payment_allocations`, `ledger_entries`, `payment_requests` | |
| `conversations`, `messages` | WhatsApp transcripts are customer data |
| `number_sequences`, `idempotency_keys`, `processed_events`, `outbox_events` | must commit in the same transaction as the business change |
| `ai_proposals`, `workflow_runs`, tenant-scope `audit_log` | contain customer names and item text |
| `files` (metadata) | see PDFs below |

Consequences already visible in the code:

- `webhook_deliveries` payloads contain order and invoice data. Keep a payload only until the delivery reaches a final state, then blank it (keep status, time, HTTP code). Hard cap 72 h.
- **Invoice PDFs** are rendered on demand and not cached on the platform (the current cache in storage goes away). Optional later: BYO S3 bucket.
- AI requests already send only the user's own text; results come from the tenant DB at request time. No change needed there.

## 3. Data access layer

Do **not** build a generic "run this SQL on any database" layer. SQL differs too much (see section 5). Build **domain repositories** and let each adapter implement them natively:

```ts
interface TenantStore {
  engine: 'postgres' | 'mysql' | 'mssql' | 'mongo';
  tx<T>(fn: (u: UnitOfWork) => Promise<T>): Promise<T>;   // one atomic transaction
  health(): Promise<{ ok: boolean; latencyMs: number }>;
}
interface UnitOfWork {
  customers: CustomerRepo;  products: ProductRepo;  stock: StockRepo;
  orders: OrderRepo;  invoices: InvoiceRepo;  payments: PaymentRepo;
  ledger: LedgerRepo;  conversations: ConversationRepo;
  sequences: SequenceRepo;  idempotency: IdempotencyRepo;  events: EventRepo;
}
```

Services (`createOrder`, `changeStatus`, `recordPayment`, `quoteLine`, the AI assistant tools) keep their business rules but stop writing SQL. They receive a `UnitOfWork`. The pricing engine is already pure (it takes data in, returns a quote) and carries over unchanged.

The atomic operations the rules depend on, and how each engine provides them:

| Need | Postgres | MySQL 8 | MSSQL | Mongo |
|---|---|---|---|---|
| Reserve stock only if available | `UPDATE … WHERE on_hand-reserved >= $n` | same | same | `findOneAndUpdate` with a filter |
| Lock invoice rows before payment | `SELECT … FOR UPDATE` | `FOR UPDATE` (InnoDB) | `WITH (UPDLOCK, ROWLOCK)` | needs a replica set and transactions, or a version field with retry |
| Next number without gaps or races | row-locked counter | same | same | `$inc` |
| Duplicate request protection | unique index + `ON CONFLICT DO NOTHING` | unique index + `INSERT IGNORE` | unique index + catch error 2627 | unique index |
| Business invariants (paid <= total) | `CHECK` | `CHECK` (8.0.16+) | `CHECK` | app-level only |

**Capability tiers**

- **Tier A, full support:** Postgres, MySQL 8, MSSQL. Real transactions, constraints, locks.
- **Tier B, later and conditional:** MongoDB, only as a replica set (transactions required). Invariants enforced in code. Probably last.
- **Tier C, limited:** Google Sheets as a single-writer starter store, with hard size limits. See section 9.

## 4. Schema portability rules for the data-plane schema

These make one logical schema work on every Tier A engine:

1. **No `tenant_id` and no row-level security in the data plane.** A tenant database belongs to exactly one tenant. Hosted DBs get one database (or schema) and one DB user per tenant.
2. **IDs are generated in the app** (UUID v7), never by a database default. Stored as `uuid` / `CHAR(36)` / `UNIQUEIDENTIFIER`.
3. **Money stays `DECIMAL(14,2)`** and is handled as strings and BigInt in the app (already done). Never floats.
4. **Timestamps are UTC**, `timestamptz` / `DATETIME(3)` / `DATETIMEOFFSET`.
5. **JSON columns are written and read whole** (`calc_details`, `attributes`, `payload`); never queried inside. `jsonb` / `JSON` / `NVARCHAR(MAX)`.
6. **Fuzzy product and customer matching moves to the app.** Today it uses `pg_trgm similarity()`. Portable version: fetch candidates with a `LIKE` on tokens, score them in Node.
7. **No `RETURNING`.** MySQL lacks it. Use the generated ID (known in the app) and re-select when needed.
8. One migration folder per dialect: `db/data/<engine>/NNN_name.sql`, same numbering, same logical content.

Size of the change in today's code (counted in `apps/api/src`, excluding tests): about 70 `::text`/`::uuid` casts, 52 `RETURNING`, 10 `FOR UPDATE`, 8 `ON CONFLICT`, 6 `similarity()`. Every module that touches business data (`crm`, `catalog`, `pricing`, `inventory`, `orders`, `billing`, `whatsapp`, `ai/assistant`) is touched.

## 5. Connecting a customer database

**Setup flow (UI: Settings, Data store)**

1. Choose the engine. Enter host, port, database name, user, password. Choose TLS mode (default: required, verify the certificate).
2. The platform has a **static egress IP**; it is not shown in the app (owner, 2026-12-09) and is given to a customer on request for their firewall allow-list.
3. **Test:** DNS and public-address check, TLS, login, can create a table, latency.
4. **Install schema:** runs the engine's migrations. This needs DDL rights. Recommended: the customer creates two users: `crm_migrator` (DDL, used only for install and upgrades and **not stored** by default, entered again per upgrade) and `crm_runtime` (DML only, stored in the vault).
5. Store the connection in the vault (AAD is `tenantId:storeId`, as for other secrets). Mark the store `active`.

**Safety**

- Host must resolve to **public addresses only** (reuse `webhooks/safety.ts`: private, loopback, link-local, metadata ranges refused, with DNS pinning at connect time). This stops a tenant pointing "their database" at our own Postgres or an internal service.
- Port allow-list per engine (default port plus a documented range); no redirects or proxies.
- Connect timeout 5 s, statement timeout 15 s, per-query row caps.
- Errors shown to the tenant are generic categories (`unreachable`, `auth_failed`, `tls_failed`, `schema_outdated`); driver messages are logged without credentials and never returned.
- **Pools on a 4 GB server:** max 2 connections per tenant, idle pools closed after 60 s, at most 50 live pools (LRU eviction). This bounds RAM no matter how many tenants.

**Schema upgrades:** `schema_version` table in the tenant DB. New releases need a version bump; tenants see "upgrade required" and run the migrator (with the `crm_migrator` credential). The API refuses to run on an outdated schema with a clear error, rather than risk half-working behaviour.

## 6. Request flow

1. Auth and permissions: control plane (unchanged).
2. Resolve the tenant's `data_store`, get a pooled `TenantStore` (circuit breaker per tenant).
3. `store.tx(u => createOrder(u, …))`. Idempotency, order, lines, stock reservation, ledger entry and outbox event commit atomically **in the tenant DB**, exactly as they do now in one Postgres.
4. Outbox events are read from the tenant DB by the worker (per active tenant, round-robin, small batches) and turned into webhook deliveries.

If the tenant DB is unreachable the API returns `503 data_store_unavailable` with a plain message. There is no silent fallback to platform storage.

## 7. Inbound webhooks when the customer DB is down

WhatsApp, Razorpay and similar services will not wait for us. Flow:

1. Verify the signature at the platform (as now).
2. Try to apply it to the tenant DB immediately.
3. On failure, store the raw event in `inbound_buffer` (**encrypted with a key derived for that tenant**, TTL 72 h, hard cap per tenant) and acknowledge the sender.
4. The worker retries with backoff. Processing is idempotent (`processed_events` lives in the tenant DB).
5. After success, or after 72 h, the buffered row is deleted. After 72 h the tenant is told which events were dropped.

This is the only place the platform holds transactional content, and only transiently. It must appear in the privacy policy.

## 8. Data inventory (for the privacy policy; not legal advice)

| Data | Where | Retention |
|---|---|---|
| Account, login, subscription | platform | until account deletion |
| DB credentials, AI keys, gateway keys | platform vault, encrypted | until disconnected (then destroyed) |
| Messages and payloads in transit | memory; `inbound_buffer` only if DB down | max 72 h, encrypted |
| Webhook delivery payloads | platform until final status | blanked at completion, max 72 h |
| AI request content | not stored (metadata only) | n/a |
| Business records | tenant DB | tenant's responsibility |

The platform remains responsible for credential security and for data while it transits our servers. Saying "no responsibility" in the terms will not remove that. Get terms, a DPA and a privacy policy reviewed by a lawyer (India: DPDP Act) before onboarding paying users.

## 9. Google Sheets as the primary store (decided: option B, "small-shop mode")

Decision: Sheets can be a customer's primary store. It cannot give database guarantees, so this mode is built around **one writer at a time, one atomic write per transaction, hard size limits, and a clear exit path to a real database.** It is labelled in the product as "Starter: for small shops".

Facts checked in Google's docs (verify again before launch, quotas change): read and write quotas are **300 requests/min per project and 60 requests/min per user per project**; exceeded requests get HTTP 429 and must back off exponentially; payloads should stay under about 2 MB; and *"All Sheets requests are applied atomically"* for `spreadsheets.batchUpdate` (if one request fails none of the changes are written). The page does not say the same about `spreadsheets.values.batchUpdate`, so **all writes use `spreadsheets.batchUpdate` (`updateCells` / `appendCells`), never `values.batchUpdate`.**

### How a transaction works
1. Take the tenant's **write lock** (a Postgres advisory lock in the control plane, keyed by tenant, so API and worker never write the same sheet at once).
2. Read what the rule needs. Customers, products, stock and the last N orders are served from a **per-tenant in-memory cache** that is coherent because only the lock holder writes; cache is rebuilt from the sheet after a restart. Nothing is persisted on the platform.
3. Apply the business rules in memory (the same services as for SQL engines; the Sheets adapter implements the same repositories).
4. Send **one** `spreadsheets.batchUpdate` containing every change (order, lines, stock, ledger, counter, idempotency key, event). One call means all-or-nothing.
5. On success update the cache, release the lock. On a 429 or error, the transaction fails cleanly and the cache is dropped.

This gives serialisable behaviour per tenant: no overselling, no duplicate payments, gap-free numbers, **as long as the app is the only writer.**

### Limits that come with it (enforced, not advisory)
- **Quota maths:** with one write call per transaction a tenant tops out near 60 transactions a minute on their own Google token; the platform shares 300/min across all Sheets tenants unless Google raises the quota. So Sheets tenants must authorise with **their own Google account (OAuth), not one shared service account** (a shared account would share a single 60/min limit across everyone). Request a quota increase before onboarding many Sheets tenants.
- **Size caps:** about 2,000 products, 2,000 customers, 200 orders a day, and Google's 10 million cells per spreadsheet. The app warns at 70% and blocks growth at 100% with an "upgrade to a database" prompt. A Sheets-to-database copy tool ships with the feature.
- **Throughput:** writes from different users of the same shop queue behind the lock (about 1 to 3 seconds each).
- **Manual edits:** people can edit a sheet by hand, which breaks the single-writer assumption. System tabs are protected ranges (editable only by the app's grant) and carry a visible "do not edit" header; each transaction checks a version cell in its read. A hand edit can still land between read and write, so this is **best effort, not a guarantee.** Reports go on separate, unprotected tabs that the app fills.
- **Unsupported on Sheets:** bulk CSV import above a few thousand rows, ageing reports across years of ledger, AI queries over large histories, search ranking beyond simple matching.
- **Constraints** (unique SKU, paid <= total, stock >= 0) are checked in code, not by the store.
- **OAuth:** least scope (`drive.file`, the app sees only the spreadsheet it creates or the user picks). Refresh tokens go in the vault, like other secrets. Disconnecting destroys the token and the sheet stays with the customer.
- **Outage:** if Google or the token is unavailable the API returns `503 data_store_unavailable`; inbound webhooks use the same 72 h encrypted buffer (section 7).

### What the repository layer must therefore avoid
Repository methods are key lookups, appends and small filtered lists. Anything shaped like a join or a large aggregate (ageing, ledger statements) is written once as a method that each adapter implements, so on Sheets it runs over the in-memory cache.

## 10. Hosted database (paid add-on)

- Engine: Postgres first (cheapest, already running), MySQL later. One **database and one DB user per tenant** on a shared server; the `data_stores` row points at it exactly like a customer-owned DB.
- Provisioning is automatic on purchase; billing is an add-on line on the existing `subscriptions`.
- **Here responsibility comes back to us:** nightly backup, point-in-time recovery if affordable, restore drill, size limits and monitoring. Price must cover that. "Export everything" and "move to my own database" (a copy tool) ship with it; that is also the exit path for customers.
- Separate machine from the app server once there is more than a handful of tenants.

## 11. Containers for MySQL, MSSQL and Mongo

Needed for **developing and testing adapters** and (later) the hosted tier. Not for the production app server today.

| Engine | Image | Memory (practical minimum) | Notes |
|---|---|---|---|
| MySQL 8 | `mysql:8` | ~512 MB | fine for tests |
| MSSQL | `mcr.microsoft.com/mssql/server` | **2 GB** (it will not start with less) | Express edition is free, 10 GB cap; hosting it for customers needs a paid licence |
| Mongo | `mongo:7` as a one-node replica set | ~512 MB | transactions need the replica set |

The server has 4 GB and the live stack already uses about 2.3 GB, so these go in `deploy/docker-compose.dev-dbs.yml` with profiles, started one at a time for test runs, or on a bigger machine.

## 12. Build plan

| Phase | Deliverable | Done when |
|---|---|---|
| 0 | `data_stores` table, vault entry, "Data store" settings screen, connection tester with the safety rules | a Postgres can be connected and tested |
| 1A | **Postgres BYODB by routing (built)**: a router sends each tenant's requests to their own Postgres; data-plane schema generated from the migrations (`db/data/postgres`, `scripts/gen-data-schema.sh`); connect installs the schema; platform-only tables stay put; outbox, WhatsApp and webhooks work per tenant database | the 127 existing tests plus end-to-end BYODB tests pass; nothing business-related lands in the platform database |
| 1B | `TenantStore` / `UnitOfWork`, Postgres adapter, move `crm`, `catalog`, `pricing`, `inventory`, `orders`, `billing`, `whatsapp`, `ai/assistant` onto it; data-plane migrations; control-plane tables split out; `inbound_buffer`; payload purging | the full existing test suite (124 tests) passes against a separate tenant Postgres, with nothing business-related in the control-plane DB |
| 2 | **Google Sheets adapter (starter mode)**: OAuth, tab layout, write lock, cache, size caps, Sheets-to-database copy tool | the same suite passes on Sheets within its documented limits; concurrency tests show no oversell or duplicate payment |
| 3 | MySQL adapter and migrations | the **same** suite passes on MySQL |
| 3b | MSSQL adapter | same suite passes on MSSQL |
| 4 | Hosted Postgres add-on, backups, export, billing line | a tenant can buy it, use it, and export it |
| 5 | Mongo only if there is demand | |

The existing integration suite is the acceptance test: it is parameterised by engine and must pass unchanged on every adapter before that adapter is offered to customers.

Rough effort: phase 1 is the largest (it is a restructuring of every business module); each further SQL engine is smaller once the repository interfaces are stable.

## 13. Decisions (agreed)

1. **Sheets:** primary store in small-shop mode (section 9).
2. **Engines at launch:** Postgres and Google Sheets first; MySQL after; MSSQL and Mongo later.
3. **Hosted database:** after BYODB works (phase 4).
4. **Server:** keep everything on the current machine for now. Add a second machine for test databases and the hosted tier when MySQL/MSSQL work starts.
5. **Existing demo data** in the current platform database: discarded (migrations will split the control plane from the data plane; no migration of demo tenants).

Still open: pricing of the hosted add-on, the Google quota increase request, and the privacy policy / DPA wording (needs a lawyer).
