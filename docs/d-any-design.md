# D-Any: one workspace = one database (design)

Status: phase 1 built 2026-12-29 (branch, not live). Owner's ask (2026-12-29): a subscriber picks ONE place for the whole
workspace (hosted by One by default, or their own PostgreSQL, MySQL 8, Google Sheet; MSSQL and MongoDB later), and all
business data (Customers, Products, price lists, pricing inputs, notes, tags, every app) lives there. Platform data
(login, sessions, team/roles, billing, coupons, audit, vault keys, tenants, app registry, data_stores) stays in our
PostgreSQL, always.

Read with: `byodb-design.md` (BYODB, security rules for customer databases), `customers-products-apps-plan.md` (N2),
`apps-architecture.md` (§5 stores), `architecture.md`.

## 1. What exists already (2026-12-29)

| Piece | Where | Engines |
|---|---|---|
| Records contract (get/find/count/sum/insert/update/delete/claim/lock), one test suite for all engines | `packages/app-sdk/src/records/*` (`contract.ts`, `sql.ts`, `sheets.ts`) | PostgreSQL, MySQL 8, Google Sheets |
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
2. **Workspace Google Sheet:** Google consent flow keyed on the workspace (today keyed on an app slug), add `sheets` to
   034's check, row limits warning (byodb-design §9).
3. **"Move everything":** loop the existing per-app move over every subscribed app (hosted → new place), verify each,
   then switch the workspace row in one transaction; old copy kept. Then drop the `hosted_has_data` refusal.
4. **Search pushdown** (`contains` in the records contract, per-engine as in §6).
5. **MSSQL** adapter (2019+, Azure SQL) and **MongoDB** (replica set / Atlas) for the records contract; each passes
   `recordsContract` unchanged.
6. Retire core's legacy customer/product SQL after every workspace is in the apps (N2 step 6, owner's yes).

## 9. Risks

| Risk | Handling |
|---|---|
| Subscriber disconnects the workspace MySQL | Same as PG today: apps fall back to hosted (empty); data stays in their MySQL; UI warns. Later: refuse disconnect while apps have data there unless "Move everything" first |
| Their MySQL is down | 503 `datastore_unavailable` per request, other workspaces unaffected (small capped pools) |
| Search in app memory on big data | Fine up to a few thousand rows; phase 4 pushes it down |
| An app that cannot run on the chosen engine | Falls back to hosted (shown in Settings > Where my data is kept) |
| Migration 034 before 033 | The runner applies files by name and tracks each; 033 (N9) applies later without conflict |
