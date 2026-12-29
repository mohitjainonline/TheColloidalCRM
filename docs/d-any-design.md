# D-Any: one workspace = one database (design)

Status: phases 1-5 built 2026-12-29 (branch, not live): workspace MySQL, workspace Google Sheet, "Move everything", disconnect guard, `contains` search pushdown, SQL Server and MongoDB engines (phase 5). Owner's ask (2026-12-29): a subscriber picks ONE place for the whole
workspace (hosted by One by default, or their own PostgreSQL, MySQL 8, Google Sheet; MSSQL and MongoDB later), and all
business data (Customers, Products, price lists, pricing inputs, notes, tags, every app) lives there. Platform data
(login, sessions, team/roles, billing, coupons, audit, vault keys, tenants, app registry, data_stores) stays in our
PostgreSQL, always.

Read with: `byodb-design.md` (BYODB, security rules for customer databases), `customers-products-apps-plan.md` (N2),
`apps-architecture.md` (§5 stores), `architecture.md`.

## 1. What exists already (2026-12-29)

| Piece | Where | Engines |
|---|---|---|
| Records contract (get/find/count/sum/insert/update/delete/claim/lock), one test suite for all engines | `packages/app-sdk/src/records/*` (`contract.ts`, `sql.ts`, `sheets.ts`, `mongo.ts`) | PostgreSQL, MySQL 8, Google Sheets, SQL Server, MongoDB (phase 5) |
| App store resolver: app's own store, else workspace store, else hosted `ws_<id>` | `apps/api/src/modules/datastore/app-stores.ts` | per app: PG, MySQL, Sheets; workspace: PG only (before phase 1) |
| Move one app's data (copy, verify every row, switch) | `records/copy.ts`, `move.ts`, `/v1/data-stores/apps/:slug/move` | into PG / MySQL |
| Customers app, Products app (N2): customers, groups, notes, consents, vendors; products, price lists, customer prices, pricing engine | `apps/customers`, `apps/products` (records layer, `engines.test` on PG + MySQL + Sheets) | all three |
| Core's legacy customers / products / pricing (SQL on the platform DB with RLS, or a workspace PostgreSQL = BYODB, `DataRouter`) | `modules/crm`, `catalog`, `pricing`, `datastore/router.ts` | PostgreSQL only |
| Core forwards `/v1/customers…`, `/v1/products…`, `/internal/core/customers|products|pricing/quote` to the apps when `tenants.settings.customersIn/productsIn = 'app'` | `apps-clients/customers.ts`, `products.ts` | — |

So the "core business data behind the records contract" already exists: it is the Customers and Products apps. New
workspaces get them with `MASTER_DATA_IN_NEW=app`; existing ones move with `move-master-data.js` (N2 step 4).

## 2. Decision: no second copy of customers/products code inside core

The brief suggested a core `CustomerRepo`/`ProductRepo` with a PostgreSQL implementation and then a MySQL one. That
would be a third implementation of the same rules (core SQL, Customers app records, plus a core MySQL repo), each with
its own events, scope rule and tests. Instead (default taken, see `owner-decisions.md`):

- **Core's own SQL tables are the legacy path and stay PostgreSQL-only** (platform DB with RLS, or the workspace's own
  PostgreSQL through `DataRouter`). Zero change for existing workspaces.
- **Every non-PostgreSQL place goes through the Customers / Products apps**, which already run on the records adapters.
  The "repo interface" is the app operation interface core already calls (`CustomersPlace.op`, `ProductsPlace.op`) and
  `/internal/core/*` keeps forwarding to it: unchanged for Inventory, WhatsApp, Payments, AI, etc.
- A workspace can choose MySQL (and later Sheets / MSSQL / Mongo) for the **whole workspace** only when its master data
  is in the apps (`customersIn = productsIn = 'app'`); otherwise the API answers `409 master_data_in_core`
  ("move your customers and products to the apps first"). New workspaces qualify from day one.

## 3. Workspace-level store choice

- The choice is the workspace-level `data_stores` row (`app_slug IS NULL`, `kind = 'byodb'`). No row = **hosted by One**
  (the default; the hosted `ws_<id>` database is created on first need, as today).
- Migration **034** (`034_workspace_data_place.sql`; 033 is reserved for the paused N9 branch) allows exactly
  `postgres` or `mysql` for that row (`data_stores_workspace_engine` check). Sheets / MSSQL / Mongo are added to the
  check in their phases.
- `POST /v1/data-store` takes `engine: 'postgres' | 'mysql'`.
  - PostgreSQL: as before (core's schema provisioned there, `DataRouter` sends core's SQL there).
  - MySQL: connection test (same public-address / TLS / port rules as an app's MySQL), needs create-table rights,
    nothing provisioned by core (each app sets up its own prefixed tables on first use), `schema_version = 0`.
    `check` works for both; `upgrade` and `sync-profile` are PostgreSQL-only (404 otherwise).
- `DataRouter` (core's own SQL) only ever uses a **PostgreSQL** workspace row; for a MySQL workspace core's SQL keeps
  using the platform DB, which holds only platform rows for that workspace (customers/products live in the apps).

## 4. Apps default to the workspace choice

`resolveForApp` order is unchanged: app's own store (Advanced: per-app override, Settings > Where my data is kept) →
workspace store → hosted. New in phase 1: the workspace store may be MySQL; it is returned as
`{ engine: 'mysql', scope: 'workspace' }`. An app whose manifest does not list `mysql` falls back to the hosted store
(or `409 engine_not_supported` when hosting is off). Every container app today lists postgres, mysql and sheets.

## 5. Tenant isolation without RLS

- A customer's own database holds **one workspace only** (one data_stores row per workspace; credentials sealed with
  AAD `tenant:id`). Isolation is the database boundary plus the per-workspace credentials: an app's store handle is
  resolved per request from the workspace in the signed token, so code can never reach another tenant's store.
- Hosted: one database per workspace (`ws_<id>`) with its own runtime login (P21/P31).
- RLS remains only on the shared platform DB (legacy core tables).
- Never two workspaces in one MySQL database / one Sheet. The connect screen asks for an empty database.

## 6. Search per engine

| Engine | Today | Next step |
|---|---|---|
| PostgreSQL (core legacy) | `ILIKE` + `pg_trgm` similarity | unchanged |
| Records apps (all engines) | Customers app filters by name/code **in app memory** after a `find` (portable; fine for thousands of rows) | add a `contains` condition to the records contract: PG `ILIKE` (trigram index), MySQL `LIKE` on a `utf8mb4_0900_ai_ci` generated column, or `FULLTEXT ... WITH PARSER ngram` for big catalogues; Sheets: our-side cached index (already used for key lookups) |
| AI fuzzy match | `similarity()` in code (customers app) | unchanged |

## 7. Migration path for existing tenants

- Hosted / platform PostgreSQL stays the default: **no behaviour change** for workspaces that do nothing (tested: all
  existing datastore, crm, catalog tests pass unchanged except one assertion that expected MySQL to be refused).
- To use MySQL for the whole workspace an existing tenant goes: (1) N2 step 4 move (core → apps; already built),
  (2) "Move everything" (phase 4 below) from hosted into the new database, (3) switch the workspace row.
- Phase 1 refuses step 3 while a hosted store exists (`409 hosted_has_data`), so nothing is ever left behind unseen.
  Per-app moves (R9) remain available meanwhile.

## 8. Phases

1. **Done (2026-12-29):** migration 034; workspace MySQL connect/check; `DataRouter` PG-only; apps default to a MySQL
   workspace store (fallback to hosted for apps without MySQL); Settings > Your database offers PostgreSQL / MySQL 8;
   integration test `datastore/workspace-store.integration.test.ts` (customer, product, webhook rows land in the
   workspace MySQL, none in core; legacy workspace refused).
2. **Done (2026-12-29): Workspace Google Sheet.** Migration **035** adds `sheets` to `data_stores_workspace_engine`.
   `POST /v1/data-store/google` starts Google's consent with `oauth_states.app_slug = NULL` (purpose `sheet`); the
   callback creates one spreadsheet "One – all apps – <workspace>" and the workspace row (`engine 'sheets'`), then sends
   the person to `/app/settings?sheet=connected&scope=workspace#data`. `resolveForApp` gives Sheets apps
   `{ engine: 'sheets', scope: 'workspace' }` (each app keeps its own prefixed tabs in that sheet); an app without
   `sheets` in its engines falls back to hosted (or `409 engine_not_supported` when hosting is off), as for MySQL.
   Refused while customers/products are in core (`master_data_in_core`) and while One's hosted database already has
   data (`hosted_has_data`: data cannot be moved INTO a sheet). `GET /v1/data-store` returns `sheetsMaxRowsPerTab`
   (20,000, the SDK's cap); the UI says so. `check` refreshes the Google token; disconnect revokes it.
   Test: `datastore/workspace-sheets.integration.test.ts` (fake Google).
3. **Done (2026-12-29): "Move everything"** (`datastore/workspace-move.ts`, `POST /v1/data-store/move` (202),
   `GET /v1/data-store/move`). Table `workspace_moves` (035; `data_store_moves.workspace_move_id` ties each app's part).
   - Which apps: subscribed container apps that list the target engine and have data: tables in the hosted database
     (`<tablePrefix>schema_version`), a store of their own, or (from a workspace MySQL / Sheet) every such app.
   - Each app runs its normal R9 move (copy, then rows + checksum of every value per table) and keeps this workspace's
     requests waiting (503 `datastore_moving`) until the job ends, so nothing is written to the old place meanwhile.
   - When every app has verified: ONE transaction disconnects the old workspace row and the moved apps' own rows and
     inserts the new workspace row (id = job id; credentials sealed for it). Then apps are told `switched`.
   - Any failure (app unreachable, target not empty, copy/verify mismatch, timeout 6 h): nothing switches, the job is
     `failed` with "<App>: <reason>", per-app status in `apps`. The old copy is never deleted. Retry = a new empty
     database (apps refuse a database that already has their data). A job left `running` by a restarted server is
     closed as failed on the next status read (nothing was switched), so starting again is always safe.
   - Target: MySQL 8 (phase 5: also SQL Server and MongoDB) (`422 move_target_not_supported` for PostgreSQL: core's own SQL would also route
     there; for Sheets: apps cannot copy into a sheet). Source: hosted, workspace MySQL or workspace Sheet
     (`409 move_source_not_supported` from a workspace PostgreSQL).
   - Direct connect (`POST /v1/data-store` MySQL) still answers `409 hosted_has_data`, now pointing to Move everything.
   - Core master data: `master_data_in_core` stays (run N2 step 4 `move-master-data.js` first). Chaining both in one
     click is left open (gap): it needs the N2 pause/settle steps and core-row retention inside the same job.
   Test: `datastore/workspace-move.integration.test.ts` (hosted → MySQL; a failing app switches nothing; then success
   with per-table counts; hosted copy kept; disconnect guard).
   **Disconnect guard:** `DELETE /v1/data-store` answers `409 disconnect_needs_confirmation` unless
   `?confirm=start_empty`; the UI explains that apps go back to One's database without this data. "Move back to hosted"
   is not built (hosted may still hold the old copy, and the per-app copy refuses a non-empty target).
4. **Done (2026-12-29): Search pushdown.** Records condition `{ contains: text }` (any case, `%`/`_` literal): PostgreSQL
   `ILIKE`, MySQL `LOWER(col) LIKE` (tables are `utf8mb4_bin`), Sheets in memory; in `recordsContract` for all engines.
   Customers app search uses it (name contains, or code starts with: two finds merged). Indexes (pg_trgm GIN, MySQL
   ngram FULLTEXT) and Products search are next.
5. **Done (2026-12-29): SQL Server** adapter (2019+, Azure SQL) and **MongoDB** (replica set / Atlas) for the records
   contract; each passes `recordsContract` unchanged; workspace / app / move choices in core (migration 036). Detail below.
6. Retire core's legacy customer/product SQL after every workspace is in the apps (N2 step 6, owner's yes).

### Phase 5 detail (built 2026-12-29)

**SQL Server (2019+, Azure SQL)** — `store/mssql.ts` (`MssqlAdapter`, `mssql`/tedious driver) + `mssqlDialect` in `records/sql.ts`.
- Connection: core sends `{ host, pinAddress, port, user, password, database, tlsMode }`; the adapter connects to the pinned
  address and gives the name as `serverName` (TLS checks the certificate name). Encryption always on; `require` =
  `trustServerCertificate`. Same host rules as MySQL (public address, port ≥ 1024, test hooks only in tests).
- Transactions READ COMMITTED; statements of one transaction are queued (the driver allows one at a time); named locks =
  `sp_getapplock` owned by the transaction; breaker as MySQL. `$n` placeholders become `@pn`; Dates bound as DATETIME2.
- Migrations: the same pattern as every SQL engine — records apps get DDL generated from their schema
  (`schemaMigrations(schema, mssqlDialect)`); SQL-file apps would ship `migrations/mssql/NNN_*.sql` (loader per engine
  folder). Statements are separated by a `GO` line and run one by one inside the migration's transaction (SQL Server DDL is
  transactional). Bookkeeping tables use `IF OBJECT_ID(...) IS NULL CREATE TABLE`.
- Types: NVARCHAR with `Latin1_General_100_BIN2` (255 when indexed, else MAX), INT, DECIMAL(18,s) read back as text
  (exact), BIT, DATETIME2(3) UTC, DATE, JSON as NVARCHAR(MAX). Paging TOP / OFFSET-FETCH; locks are table hints
  (`UPDLOCK`, `READPAST` for claim); unique keys with a nullable column are filtered indexes; LIKE with `ESCAPE '\'` and
  `[` escaped. `contains` = `LOWER(col) LIKE`.

**MongoDB (replica set / Atlas)** — `records/mongo.ts` (`MongoStore`, `mongodb` driver 7; driver 8 needs Node 22.24+).
- One store = one database; table = collection `<prefix><table>`; key = `_id`; decimals Decimal128 (exact sums/inc, read
  back at scale); dates 'YYYY-MM-DD' text; JSON embedded.
- On connect (and in core's connection test) `hello` must show a replica set (`setName`) or mongos; a single server is
  refused: `422 mongodb_not_replica_set` / test category `needs_replica_set`, with how to fix it.
- Every records transaction is a MongoDB transaction (snapshot, majority); a `TransientTransactionError` (write conflict)
  re-runs the callback up to 5 times; `lock(name)` writes one document in `<prefix>_locks`, so two holders conflict and
  one waits by retrying. Unique values are checked before an insert (a duplicate-key error would end the transaction).
- Migrations ("schema/migrations equivalent"): per schema step create collections, unique indexes (partial for nullable
  columns) and indexes, then a `<prefix>schema_version` document `{ _id: version }`; owner in `<prefix>store_owner`.
- `contains` = case-insensitive regex of the escaped text; `startsWith` = anchored regex.
- Connection: core resolves the hosts itself (Atlas: SRV + TXT records, every member must be inside the cluster's
  domain), checks each is public and pins it; the driver's DNS lookup is replaced by that map (an unknown member is
  refused). TLS checks the member's name. Auth database `admin` unless the TXT record says otherwise.

**Core** — migration **036** (`036_more_engines.sql`) widens `data_stores_workspace_engine`, `data_stores_engine_check`,
`data_store_moves_engine_check`, `workspace_moves_engine_check` to `mssql` and `mongodb`. `POST /v1/data-store` (workspace),
`/v1/data-store/test`, `/v1/data-stores/apps/:slug` (+ `/move`) and `/v1/data-store/move` take `engine: 'mssql' | 'mongodb'`
(default ports 1433 / 27017). `resolveForApp` treats them like MySQL (apps that do not list the engine fall back to hosted,
or `409 engine_not_supported` when hosting is off). Move everything targets: MySQL 8, SQL Server, MongoDB.

**Apps** — all 12 container apps pass their `engines.test` on SQL Server and MongoDB and list both engines.
Tests: `records/mssql.records.test.ts`, `records/mongo.records.test.ts` (full contract + engine specifics),
`datastore/workspace-move-engines.integration.test.ts` (hosted → SQL Server, hosted → MongoDB).
Test servers: `crm-test-mssql` (SQL Server 2022 on x86; Azure SQL Edge, the same engine 15.x, on ARM hosts where no SQL
Server image exists) and `crm-test-mongo` (mongo:7, one-member replica set), started by `scripts/test-integration.sh`.

Open after phase 5: move back to hosted; moving FROM a workspace PostgreSQL; FULLTEXT / text indexes for big catalogues;
Azure SQL "redirect" connection policy (tedious follows the gateway's redirect to a host we did not pin; outside Azure the
default policy is proxy, so it does not apply — note for Azure-hosted customers); `apps/site` text when live.

## 9. Risks

| Risk | Handling |
|---|---|
| Subscriber disconnects the workspace store | Refused unless confirmed (`?confirm=start_empty`); apps then fall back to hosted; data stays in their database; UI warns. Move back: not yet |
| Their MySQL is down | 503 `datastore_unavailable` per request, other workspaces unaffected (small capped pools) |
| Search in app memory on big data | Fine up to a few thousand rows; phase 4 pushes it down |
| An app that cannot run on the chosen engine | Falls back to hosted (shown in Settings > Where my data is kept) |
| Migration 034 before 033 | The runner applies files by name and tracks each; 033 (N9) applies later without conflict |
