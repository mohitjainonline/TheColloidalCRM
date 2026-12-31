# Apps architecture: free core + paid apps, one container per app

Status: design (P2 of `docs/tasks.md`). Built so far: the app SDK and the sample app (P3, section 8); the app registry, subscriptions and entitlement gate in core (P4, section 7); the gateway (P5, section 4); SaaS billing (P6, section 7); per-app database choice (P7, section 5); app-to-app calls, the event bus and the saga helper (P8, sections 4 and 6); the App Store and app UIs in the shell (P9, section 8); the Docker layout for apps (P10, section 9); hosted starter databases (P31, section 5); Customers and Products as core master data with APIs for apps (P11, P12, section 2). The rest is design. Written 2026-11-28 against migration 008.
Related: [`byodb-design.md`](byodb-design.md) (where data lives, engines, Sheets mode), [`architecture.md`](architecture.md) (server, backups, portability).

## 1. The model in one paragraph

Login and a workspace are free and contain nothing. Every feature is an **app** the workspace subscribes to monthly:
Customers, Products, Inventory, Orders, Invoices & Ledger, Online Payments, WhatsApp, AI Assistant, Webhooks.
Each app runs in **its own Docker container** shared by all tenants. Each app keeps its data in a **data store the customer picks**:
one store for the whole workspace, or a separate store (database or Google Sheet) for a given app.
Apps never read each other's tables: they talk through the **internal API** and **events**, both brokered by core.

```mermaid
flowchart LR
  B[Browser: web shell] --> C[Caddy]
  C --> CORE[core API\nauth, workspace, billing,\nmarketplace, gateway, data stores]
  CORE -- signed internal call --> A1[app-customers]
  CORE -- signed internal call --> A2[app-orders]
  CORE -- signed internal call --> A3[app-inventory]
  A2 -- internal API via core --> A1
  A2 -- internal API via core --> A3
  CORE --- CP[(control plane\nPostgres)]
  A1 --- S1[(workspace store)]
  A2 --- S1
  A3 --- S2[(separate store\nfor Inventory)]
```

## 2. Core vs apps

**Core (free, always on, one container `core` + `worker`):**

| Area | Owns | Today's code |
| --- | --- | --- |
| Identity | users, sessions, OTP, memberships, roles | `modules/identity` |
| Workspace | tenants, settings, audit (platform scope) | `modules/identity` |
| Marketplace | `apps` catalog, `app_subscriptions`, entitlement gate, dependency rules | `modules/marketplace` (P4; replaced `modules/plugins`) |
| SaaS billing | plans per app, Razorpay Subscriptions, `saas_invoices` | `modules/saas-billing` (P6) |
| Data stores | `data_stores` (+ `app_slug`), vault, safety checks, schema install trigger | `modules/datastore` |
| Gateway | `/v1/apps/<slug>/*` proxy, entitlement check, internal tokens | new |
| Event bus | receives app events, fans out to subscribed apps (pg-boss in control plane) | `events/outbox.ts` + pg-boss |
| Connections vault | AI keys, Razorpay keys, Meta tokens (apps fetch them through core) | `connections` table |

**Apps (paid, each its own container):**

| App (slug) | Owns (table prefix) | Depends on | Emits | Consumes |
| --- | --- | --- | --- | --- |
| Customers (`customers`) | **stays in core** (decided 2026-11-28): groups, customers, contacts, addresses, consents, notes | none | `customer.created/updated/deleted` | none |
| Products (`products`) | **stays in core** (decided 2026-11-28): products, files, price lists, customer prices, pricing engine | none | `product.created/updated/deleted` | none |
| Inventory (`inventory`) | stock levels, movements, reservations (`stk_`) | Products | `stock.reserved/released/low` | `order.cancelled`, `order.confirmed` |
| Orders (`orders`) | orders, lines, status history, number sequences (`ord_`) | Customers, Products | `order.created/confirmed/cancelled/status_changed` | `stock.*` |
| Invoices & Ledger (`invoices`) | invoices, lines, payments, allocations, ledger (`bil_`) | Orders | `invoice.issued`, `payment.recorded` | `order.confirmed` (optional auto-invoice) |
| Online Payments (`payments`) | payment requests/links (`pay_`) | Invoices | `payment_link.paid` | `invoice.issued` |
| WhatsApp (`whatsapp`) | conversations, messages, bot state (`wa_`) | Orders | `message.received` | `order.status_changed` |
| AI Assistant (`ai`) | proposals, usage log (`ai_`) | none (reads via other apps' APIs, only those installed) | `proposal.created` | none |
| Webhooks (`webhooks`) | endpoints, deliveries (`hook_`) | none | none | every event the tenant selects |

The dependency graph is enforced at purchase and cancellation (section 7).

**Customers stays in core (decided by the user, P11, 2026-11-28).** Customers is master data that nearly everything uses. Before P11, 12 core files read the table and 12 foreign keys pointed at it. It is still a paid app (the UI routes are entitlement-gated), but its code and data stay in core and are never extracted into a container.
- **The rules in one place:** `modules/crm/service.ts` (list, get, create, update, delete), used by the user API, by modules still in core and by apps. Every change writes an event in the same transaction: `customer.created`, `customer.updated` (with the changed fields) or `customer.deleted`. Events go to webhooks and, through the worker's bridge, to the app bus.
- **For container apps:** `GET/POST /internal/core/customers` and `GET/PATCH /internal/core/customers/:id` (SDK: `client.customers.list/get/create/update`).
  - The calling app needs `core:customers_read` or `core:customers_write` in its manifest permissions.
  - The workspace needs the Customers app; writes are refused while it is read-only.
  - The audit names the app. Apps cannot delete customers.
  - Data comes from the workspace's own database or the platform database, like core's own routes.
- **Products stays in core too (P12, same decision).** The rules are in `modules/catalog/service.ts`. Every change writes `product.created`, `product.updated` (with the changed fields and the previous price, tax rate and active flag) or `product.deleted`.
  - `GET/POST /internal/core/products` and `GET/PATCH /internal/core/products/:id`, with scopes `core:products_read` / `core:products_write` and the workspace's Products entitlement.
  - **Stock columns are left out for apps:** stock belongs to Inventory.
  - `POST /internal/core/pricing/quote` `{ customerId, lines: [{ productId, qty }] }`, with scope `core:pricing_read`, returns each line priced by core's engine (customer price, customer list, group list, base) or rejected with the reason. Apps must price order lines with it and never trust a price sent by a browser or a message.
  - SDK: `client.products`, `client.pricing.quote`.
- **Inventory = stock + orders + invoices + payments + ledger, in ONE container app (decided by the user, 2026-11-29).** These are tightly bound: an order reserves stock and becomes an invoice, and a payment settles invoices and moves the ledger. Kept in one app, they share one database and one transaction, so no saga is needed between them. Orders and Invoices stop being separate App Store apps. Customers and Products stay in core and are used through their APIs. Built in stages 13a–13f (`docs/tasks.md`).
  - **13a, built 2026-11-29:** `apps/inventory` (prefix `inv_`, portable migrations).
    - The order, stock, invoice, payment and ledger rules are ported from core unchanged: server-side pricing, idempotency, credit/approval policy, guarded stock updates, GST split from snapshots, payment allocation oldest-first with advances, gateway dedupe, void. Customers, products, prices and the business profile come from core's internal API, fetched before the transaction opens.
    - Core gained `GET /internal/core/workspace` (`core:workspace_read`), `opening_balance` in customer rows, and `assignedTo` on the customer list.
    - **Stock tracking is a setting, off by default.** Before, orders touched stock only when the Inventory app was added; now one app holds both, so a business that only wants orders is not blocked.
    - Internal ops for other apps: `create_order` (one per channel message), `record_payment` (gateway, never refused), `outstanding`.
    - The image is `apps/inventory/Dockerfile` (adds pdfkit): 26.5 MB RAM idle, healthy under the compose hardening.
    - Tests: 6 integration tests against a scratch database with a fake core.
    - Not yet live: core still serves the old routes until 13e/13f.
  - **13b, built 2026-11-29:** operations for other apps and for core.
    - The app's `provides`: `create_order`, `change_order_status`, `record_payment`, `outstanding`, `recent_orders` (also by order number), `customer_summary` (balance, overdue, recent orders, top products of 90 days, as core's AI used), `list_invoices` (with `unpaid` / `overdue`), `get_invoice` (amount still due, for payment links) and `counts`.
    - The SDK's `/_api` now also accepts core itself as the caller; the scopes are still checked.
    - Core gained `modules/apps-clients/inventory.ts` (`InventoryClient`). It signs as core for one workspace with exactly the operation's scope, and only for workspaces that have the Inventory app. The registry lists the same `provides`.
    - Tested end to end with the real core and the real app (`inventory-client.integration.test.ts`): a WhatsApp order priced by core's engine (dealer price list), an interstate IGST invoice with the seller taken from the business profile, a gateway payment recorded once, then the summary, counts and status change.
  - **13c, built 2026-11-29:** the app's own screens (`apps/inventory/ui/app.js`, plain JS, shown by the shell in its sandboxed frame).
    - Orders (list, new order with customer and product pickers and stock hints, view, approve, cancel, next status, create invoice), Invoices & payments (filter, amount to collect, overdue, record payment, cancel an unpaid invoice, PDF), Stock (levels, add/remove, history, the "Check stock on orders" setting).
    - The frame can reach only this app, so the app gained `GET /lookup/customers` (core's customers, only those assigned to the person without `customer.all`) and `GET /lookup/products` (core's products with this app's stock levels).
    - `POST /orders` also takes the idempotency key as `idempotencyKey` in the body, because the bridge sends no headers. One key per open form, so a double click never makes two orders.
    - `GET /invoices` now includes the buyer's name (from the invoice snapshot) and the balance.
    - The shell's bridge gained `crm.open(path)`: the shell downloads one of the app's files (GET, with the login token) and opens it in a new tab (used for invoice PDFs).
    - Not here yet: the "Payment link" button (it belongs to the Payments app; comes with 13d/P16). The old core pages stay in use until 13e switches the menu.
  - **13d, built 2026-11-29:** core's own modules use the Inventory app (`InventoryClient`, built once in `app.ts`).
    - WhatsApp bot: "confirm" places the order with `create_order` (one order per WhatsApp message id); "status" uses `recent_orders`. A refused order is explained only for stock or validation problems; credit refusals stay generic.
    - AI: the customer summary takes balances, recent orders and top products from `customer_summary`; the command centre's balance, order status and overdue invoices tools use `customer_summary`, `recent_orders` and `list_invoices`. Record-level access is still checked in core against core's customers.
    - AI drafts: a confirmed draft becomes `create_order` with source `crm_sales`, the person in `uid` and the proposal id as the external ref, so a retried confirm never makes two orders; the approval limit still applies. A confirmed cancel uses `change_order_status`.
    - Payment links: the amount due comes from `get_invoice`. The payment request stays in core; its invoice id is now a plain reference (migration 014, and 002 for customer databases, drop that foreign key).
    - Razorpay webhook: the invoice is looked up with `get_invoice` for the connection's workspace only, and the payment is recorded with `record_payment` (provider `conn:<connection id>`, so the same payment is never counted twice). Failed attempts are noted on the payment request only.
    - Workspace counts: orders and invoices come from `counts` (zero when the workspace does not have Inventory or it does not answer).
    - `product.created` from core (payload `entityId`) creates the product's stock row in the app.
    - Tests: `test-support/core-with-inventory.ts` runs core together with the real Inventory app. The WhatsApp, AI, assistant and Razorpay suites now go through it. The invoice PDF tests still use core's old billing routes until those are removed in 13f.
    - Live: nothing changes until 13e/13f (the Inventory container is not deployed yet).
  - **13e, built 2026-11-29:** one Inventory app in the App Store.
    - Registry: `inventory` is `runtime: 'container'` with its own menu (Orders, Invoices & payments, Stock) and depends on Customers and Products. The Orders and Invoices & ledger apps are gone from the catalogue. Online payments and WhatsApp now depend on Inventory.
    - Migration 015: a workspace that had Orders or Invoices gets Inventory with the best status it had (never worse than its own Inventory); the old subscriptions are cancelled and the old apps marked inactive. No money is involved: platform billing was never switched on.
    - Price stays the placeholder 299 per month (the user decides prices; it now covers what was three apps).
    - Core's old order, invoice and payment routes are gated by the Inventory app until 13f removes them.
    - Web: the menu entries come from the app; the old pages (`/app/orders`, `/app/invoices`, `/app/inventory`) redirect into the app; the home page links follow; the Products page no longer shows core's stock column.
    - Shell bridge: `crm.ready` now includes the workspace's `apps`, and `crm.action(name, args)` runs a few named actions of other apps that the shell allows per app (`FRAME_ACTIONS`). The only one: `payment_link` from Inventory, which needs the Online payments app and calls core's payment-link route with the person's own login. So the "Payment link" button stays.
    - Webhooks: events from container apps (Inventory's `order.created`, `order.status_changed`, `invoice.created`, `payment.received`) also reach the workspace's webhook endpoints (`EventBus` relay, `webhookRelay`), once per event id.
- **For apps that need customer data often** (Inventory, WhatsApp): keep a small local copy updated from `customer.*` events, and store the customer id plus a snapshot of what the business rule needs (no foreign key across apps).

## 3. App manifest

Every app ships `app.manifest.ts`, typed by `packages/app-sdk` (P3). Core reads all manifests at boot to fill the `apps` catalog.

```ts
export interface AppManifest {
  slug: string;                       // 'orders'; also the URL segment and the container name app-<slug>
  name: string; tagline: string; icon: string;
  version: string;                    // semver of the app; schema version is separate (migrations)
  priceMonthlyInr: number;            // list price; actual plan lives in billing (P6)
  trialDays?: number;
  dependsOn: string[];                // ['customers', 'products']
  tablePrefix: string;                // 'ord_' — every table, incl. bookkeeping tables, carries it
  engines: ('postgres' | 'mysql' | 'sheets')[];   // stores this app supports
  permissions: string[];              // internal APIs it may call: 'customers:read', 'inventory:reserve'
  userPermissions?: { key: string; label: string; roles?: string[] }[];  // N1: permissions for PEOPLE, e.g. 'inventory.opening_stock'
  provides: { name: string; scope: string }[];    // internal APIs it serves, e.g. { name: 'reserve', scope: 'inventory:reserve' }
  events: { emits: string[]; consumes: string[] };
  routes: { public: string; webhooks?: string };  // '/v1/apps/orders', '/hooks/orders'
  ui: { bundle: string; nav: { label: string; path: string; icon: string }[] };
  guide: { setupSteps: string[]; docsUrl?: string };
  needsConnection?: 'ai' | 'whatsapp' | 'razorpay';  // must connect an account before it does anything
}
```

**People's permissions (N1, 2026-12-12).** `permissions` above are scopes for app-to-app calls. Permissions for people
are core's `PERMISSIONS` (packages/shared) plus each app's `userPermissions` (keys start with `<slug>.`). A role holds
a list of them; the access token carries the person's list (`perms`), the gateway passes it to the app (`ctx.perms`) and
the app checks with `requirePerm(ctx, key)`. System roles get an app permission when the manifest names the role in
`roles` (added at sign-in / refresh, `appRolePermissions`); custom roles tick it in Settings → Roles, which lists
the permissions of the workspace's installed apps under each app's name. Core keeps a copy of each app's list in
`marketplace/registry.ts` (like `provides`). Example: Inventory's `inventory.opening_stock` (admin, inventory_manager).

**Team & roles (N1).** Core, optional (Settings → Team / Roles, permission `team.manage`). One email = one One account
with a type fixed at registration (`users.account_type`): a **subscriber** (signed up) owns one or more businesses
(`tenants.owner_user_id`; "Add another business" = `POST /v1/auth/businesses`) and is never a team member; a **member**
(invite accepted as a new account, or an employee code) works in one or more businesses of ONE subscriber
(`users.subscriber_id`, bound by its first membership) and never owns one. A trigger on `memberships` keeps both rules for
every write. Role and active/inactive are per membership; inactive ends only that business's sessions
(`sessions.revoked_reason = 'team'`, not treated as token reuse). Sign-in: `POST /v1/auth/login {identifier, password | pin,
tenantId?}`; an account with 2+ active businesses gets `needsTenant` (last chosen first, `users.last_tenant_id`) and
switches with `POST /v1/auth/switch`. `users.login_method` 'email' or 'ecode' (`employee_code` like SHA-07 =
`tenants.short_code` + `number_sequences` 'staff'; PIN scrypt-hashed, 5 wrong = 15 min lock + bell notification).
Invite / PIN set-up links: `team_invites` (sha256, 7 days, single use, per business), page `/join/<token>`; an existing
account accepts only with its own password or Google. The same subscriber adds its existing member to another business
directly (`POST /v1/team/existing`). Rules: nobody changes the owner; no one gives or makes a role with permissions they
do not have; owner / admin / anyone with team.manage signs in by email; team screens never show other businesses.

## 4. Request paths and trust

**Browser → app.** `GET https://api.<domain>/v1/apps/orders/orders?status=open`

1. Caddy → core.
2. Core verifies the user JWT, resolves `tid`, checks role permission and **entitlement** (`app_subscriptions` row for `(tid, 'orders')` in `trial|active|grace`; `read_only` allows only GET/HEAD).
3. Core forwards to `http://app-orders:8080/orders?status=open` with header `X-Crm-Internal: <JWT>` signed by core (EdDSA; claims `iss=core`, `aud=orders`, `tid`, `uid`, `roles`, `mode=full|read_only`, `exp=60s`). The user's original token is **not** forwarded.
4. App verifies the signature with core's public key (SDK). It never trusts a tenant id from the client.
5. Timeouts: 15 s default, 60 s for PDF/import routes. App unreachable → core answers `503 app_unavailable` ("Orders is restarting, try again in a minute"). Data store unreachable → app answers `503 datastore_unavailable` (unchanged from today).

**Built in P5** (`apps/api/src/modules/gateway/gateway.ts`):

- Only apps with `runtime: 'container'` in the registry are routed (today only the dev sample `hello`, offered when `DEV_APPS=hello`). Apps still inside core keep their old routes until extracted.
- The body passes through unparsed (25 MB cap). Request headers are allow-listed (`accept`, `content-type`, `idempotency-key`, conditional headers). `authorization`, cookies and any client-sent `x-crm-internal` are dropped. Response headers are allow-listed too, so an app cannot set cookies on our domain. Redirects are passed on, not followed.
- Paths with dot segments or a segment starting with `_` (`/_events`, `/_health`) get 404. App-internal routes are reachable only from core.
- The token carries `perms` (the person's permissions). Apps check them with the SDK's `requirePerm(ctx, 'order.create')`.
- `read_only` access: core itself refuses writes and forwards reads with `mode: read_only`.
- Errors: `503 app_unavailable` (connection refused), `504 app_timeout` (`GATEWAY_TIMEOUT_MS`, default 15 s; 60 s for `/pdf`, `/import`, `/export`), `503 gateway_not_configured` (no `CORE_SIGNING_KEY`).
- Config: `CORE_SIGNING_KEY` (Ed25519 private key; generate with `openssl genpkey -algorithm ed25519 | base64 -w0`, add it to `/data/crm.env`, then run `deploy/backup-secrets.sh`). Apps get the matching public key as `CORE_PUBLIC_KEY`. `APP_ENDPOINTS` overrides the default `http://app-<slug>:8080`.
- The App Store API moved to `/v1/marketplace/apps`, so `/v1/apps/<slug>/*` belongs only to the gateway.
- Caddy needs no change: `api.<domain>` already goes to core, and app containers have no public port.

**App → app (internal API).** Orders needs a customer and a quote:
`POST http://core:4000/internal/apps/products/quote` with a **service token** (the app's own key pair, registered at deploy).
Core checks the caller's manifest `permissions`, that the tenant is entitled to the **target** app, then forwards like step 3 with `sub=app:orders`.
Routing through core keeps one place for auth, entitlement and audit; the extra hop is on the internal network (~1 ms).

**Built in P8:** `POST /internal/apps/<target>/<op>` (`modules/internal/routes.ts`).
- The target must list `op` in its manifest `provides` (with a scope). The caller's `permissions` must include that scope (`403 forbidden_scope`). The workspace must have both apps.
- A `write` operation is refused while the target is read-only.
- Core forwards to the target's `/_api/<op>` with a token naming the caller (`sub=app:<caller>`, `scopes=[scope]`). The SDK's `api` option serves these routes and checks the same rules again.
- `/_api` is not reachable through the user gateway (paths starting with `_` are refused).

**Inbound webhooks (Meta, Razorpay).** `/hooks/<slug>/*` goes through core **without** user auth, straight to the app. The app verifies the provider signature. Tenant resolution that needs platform tables (WhatsApp phone-number-id → tenant, `wa_accounts`) is an internal API call to core.

**Secrets.** Apps hold no long-lived secrets except their own service key. A store's credentials and connection keys (Razorpay, Meta, AI) are fetched from core's internal API per tenant, kept in memory with a short TTL, and never logged. `MASTER_KEY` stays in core only.

## 5. Data: one store per app or per workspace

**Resolution** for `(tenant, app)`:

1. `data_stores` row with `app_slug = <app>` (a store chosen just for this app), else
2. the workspace default (`app_slug IS NULL`), else
3. the platform starter store: a **database of its own for this tenant** on the platform Postgres server (becomes the Hosted Postgres add-on in P31).

**A store always belongs to exactly one tenant.** App tables have no `tenant_id` and no row-level security; isolation is the store itself. The SDK enforces it: the first tenant to migrate a store claims it (`<prefix>store_owner`), and any other tenant gets `409 datastore_belongs_to_other`.

**Built in P7** (migration `011_per_app_stores.sql`, `modules/datastore/app-stores.ts`, `modules/internal/`):

- `data_stores.app_slug` (NULL = workspace default). There is one live store per (workspace, app) and one live default. Every query that serves the apps still inside core now reads only the default (`app_slug IS NULL`).
- **Only container apps can have their own store.** Apps still inside core (Customers, Orders, ...) share the workspace database, because their tables reference each other. `POST /v1/data-stores/apps/customers` answers `409 app_uses_workspace_store`.
- API:
  - `GET /v1/data-stores` lists the workspace store and the per-app stores.
  - `POST /v1/data-stores/apps/:slug` checks the connection (same safety rules and rate limit as the workspace store; the user must be able to create tables), then saves it encrypted. Nothing is provisioned: the app migrates its own prefixed tables.
  - `DELETE /v1/data-stores/apps/:slug` sends the app back to the workspace database; records already in the separate database stay there (to take them along, use the move below).
  - `POST /v1/data-stores/apps/:slug/move` (R9) tests a new, empty Postgres or MySQL 8 database like a new connection, keeps its credentials encrypted in `data_store_moves` (sealed for the move's id), and asks the app to copy (`POST /_store/move`, 202). `GET /v1/data-stores/apps/:slug/move` shows the latest move; while one runs it asks the app (`GET /_store/move/:id`) and, when the copy is verified, switches in one transaction: the old app store row is disconnected (a Google Sheet's access revoked), a new `data_stores` row with the move's id and credentials becomes the app's store, the move is marked done with its report (rows and checksum per table, never values). Then core tells the app `POST /_store/switched`. A failed copy, or an app that restarted mid-copy, marks the move failed and switches nothing.
- **Internal API:** `GET /internal/datastores/:app`, called by the SDK's `coreResolver`.
  - The caller is authenticated by the app's own Ed25519 key (`APP_PUBLIC_KEYS`, `iss=app:<slug>`, `aud=core`). An app reads only its own store, and only for a workspace that has the app.
  - It returns the app's store, else the workspace store, else `409 datastore_not_configured`. The connection is decrypted and pinned to the checked address.
  - Caddy refuses `/internal/*` from the internet.
- **Isolation:** a database already claimed by one workspace for an app is refused for another (`409 datastore_belongs_to_other`, from the SDK).
- **Web:** adding a container app asks where to keep its data (the workspace database, or a separate one). The app card has a Database button.
- **Gap closed by P31** (below): a workspace with no database of its own now gets a hosted one.

**Built in P31** (migration `013_hosted_stores.sql`, `modules/datastore/hosted.ts`):
- **What it is:** a workspace with no database of its own gets one on our Postgres the first time a container app needs it: database `ws_<tenant id>`, owned by a login role of the same name with a random password (vault-encrypted).
- **Resolution order** for a container app: its own store → the workspace's own database → the hosted one. `data_stores.kind` is `byodb` or `hosted`. The modules still inside core use only `byodb` rows, so a hosted row never moves their data off the platform database.
- **Isolation:**
  - The role has no superuser, CREATEDB or CREATEROLE, a connection limit of 10, and `statement_timeout` 15 s.
  - `PUBLIC` has no CONNECT on any workspace database, nor on the platform database (migration 013 revokes it; `crm_app`/`crm_admin` have their own grants).
  - Tested: a role opens only its own database.
  - Connections stay on the internal network (`HOSTED_DB_HOST`, default `postgres`), without TLS.
- **Concurrency:** creation runs under a per-workspace advisory lock (tested: two requests at once give one database).
- **Backups:** `deploy/backup.sh` also dumps every `ws_*` database (verified with `pg_restore --list`) and the roles (`pg_dumpall --roles-only`). `restore.sh` restores them on a full restore. The hosted part of the restore has not been run yet: there is no hosted database on the live server.
- **Export:** `GET /v1/data-stores/hosted/export` returns the whole database as gzipped JSON lines; the Settings database panel shows the size against `HOSTED_DB_LIMIT_MB` (default 500) and an Export button.
- **Config:** `HOSTED_DB_ENABLED` (default off), `HOSTED_DB_HOST`/`HOSTED_DB_PORT`, `HOSTED_DB_LIMIT_MB`. Creation uses `DATABASE_OWNER_URL`.
- **Not yet:** enforcing the size limit (only reported, warning at 70 %), deleting a workspace's hosted database, pricing it (open decision), a separate database machine once there are more than a handful of workspaces.

**Several apps in one store** must not collide:

- Every table of an app carries its `tablePrefix` (`ord_orders`, `ord_order_lines`). Sheets: tab names carry it.
- Bookkeeping is per app too: `ord_schema_version`, `ord_outbox`, `ord_processed_events`, `ord_idempotency_keys`.
- Each app migrates only its own tables (SDK migration runner, one folder per engine: `apps/<slug>/migrations/<engine>/NNN_*.sql`).
- **No foreign keys across apps.** A reference to another app's record is a UUID plus a snapshot of what the business rule needs (order lines already snapshot price, tax and name). Deleting a customer never cascades into orders.
- Portable SQL rules from `byodb-design.md` §4 apply to every app (app-side UUID v7, no `RETURNING`, no `similarity()`, JSON read whole).

**Changing the store later** (e.g. Inventory from the workspace DB to its own, or a Google Sheet that got too big): the data move tool (R9 part 2, built 2026-12-09).
- The app does the copy, with the SDK (`copyRecords`): every table of its records schema plus the bookkeeping (outbox, processed events, idempotency), in key order, in batches. The store owner row is not copied; the target is claimed when it is opened.
- The target must be empty (`409 target_not_empty`). Postgres and MySQL can be targets; a Google Sheet cannot.
- Afterwards both sides are compared table by table: number of rows and a sha256 of every value normalised per column type (decimals at their scale, times in ISO, JSON with sorted keys). A mismatch removes what was written and fails.
- While it copies, that workspace's requests to the app answer `503 datastore_moving` (other workspaces are not affected); core reads the target through `GET /internal/datastores/:app?move=<id>`, which answers only for a running move of that workspace and app.
- The old store keeps its data: nothing is deleted by a move.
- **Live, 2026-12-09 (R9 parts 1 and 2, with Inventory's UPI method):** migration 022 applied (tried first on a restored copy of the backup); api, worker, web and all five apps recreated. Checked with `Deploy Check R9b (test)`: a webhooks endpoint on the hosted store, no move yet, a private address / unknown engine / unknown host refused before anything starts and the app keeps working; with `Deploy Check UPI (test)`: invoice, UPI payment, paid. All apps' `/_health` failing 0, no errors in the logs. A real move into a customer database was not tried live (it needs a public test database); the integration suite covers it. Rollback: images `*:before-r9-20261209`, DB backup `/data/backups/db/20261209-063217`. (`Deploy Check R9 (test)` stopped at a test address that does not resolve.)

## 6. Events and the saga

**Events.** An app writes its event to its own `<prefix>outbox` **in the same transaction** as the business change. The SDK's outbox poller (inside the app container) posts batches to `core /internal/events`. Core stores them in pg-boss and pushes each one to every app that (a) declares it in `events.consumes` and (b) the tenant is entitled to: `POST app-<slug>:8080/_events`. Delivery is at least once. Consumers dedupe on `event_id` in their own `<prefix>processed_events`. Retries back off up to 24 h, then the event is parked and shown on an admin page.

**Built in P8** (`modules/bus/bus.ts`, migration `012_app_event_bus.sql`):
- An app publishes with `POST /internal/events` (the SDK's `OutboxPoller` + `CoreClient.publishEvents`). Only its own events, only types in its `emits`, only for the token's workspace. Publishing the same `eventId` again is a no-op.
- The poller drains the workspaces the container has opened. When core answers `403 app_not_subscribed` for one (the workspace removed the app, or was deleted), the SDK forgets it (`StoreManager.forget`): no more polling, cached store settings dropped, its database connection closed. Other errors (database down, core restarting) are retried as before. Added 2026-12-10, after deleting test workspaces left every app retrying them every second until restarted.
- Core stores the event in `app_events` and creates one `app_event_deliveries` row per container app that consumes the type. The worker delivers every 2 s to the app's `/_events`, signed by core.
- A failure is retried with backoff (10 s doubling, at most 1 h). After 24 h the delivery is `parked`. A target the workspace no longer has is `skipped`. Payloads are dropped once no delivery needs them.
- Events of the modules still inside core (the legacy outbox) are bridged onto the bus by the worker, so an extracted app can consume `order.created` before Orders itself moves.

**Saga helper (SDK, `src/saga/saga.ts`):**
- `startSaga(tx, type, id, data)` runs inside the business transaction. `SagaRunner.run(store, id)` drives it right away; `runOnce()` (a loop) retries and resumes after restarts. State is saved after every step in `<prefix>sagas`.
- A 4xx from the other app, or `SagaFail`, is a permanent "no": the steps before it are compensated. Anything else is retried. After `maxAttempts` the uncertain step is compensated too. A compensation that fails is retried until it works, then `onFailed` runs (e.g. reject the order) in the same transaction as the status.
- `store.once(key, fn)` makes an operation idempotent per key (e.g. `reserve:<orderId>`), including two calls at the same moment.
- Tested end to end with two SDK apps, with both in one database and with each in its own:
  - reserve, or reject when there is not enough stock
  - stock app down → order pending → retried → confirmed
  - still down → compensated → rejected, and a late reserve is refused
  - cancel → event → stock released (a redelivery is applied once)

**Cross-app writes: Orders + Inventory.** The two apps are separate processes, often on separate stores, so there is no shared transaction. Flow:

```mermaid
sequenceDiagram
  participant U as User
  participant O as Orders
  participant I as Inventory
  U->>O: create order (Idempotency-Key)
  O->>O: tx: order status=pending_stock, outbox order.created
  O->>I: reserve(order_id, lines) [sync, idempotent by order_id]
  alt enough stock
    I->>I: tx: reservation (expires 15 min), stock.reserved
    I-->>O: ok
    O->>O: tx: status=confirmed, order.confirmed
    O-->>U: 201 confirmed
  else not enough stock
    I-->>O: 409 insufficient (which lines)
    O->>O: tx: status=rejected
    O-->>U: 409 with the short lines
  else timeout / Inventory down
    O-->>U: 202 pending_stock (retried by the worker)
  end
  Note over I: order.confirmed turns the reservation into a stock movement;<br/>order.cancelled or expiry releases it
```

- Reservations **expire** (15 min) unless confirmed, so a crash between steps never locks stock forever.
- Cancelling a confirmed order emits `order.cancelled`; Inventory releases or reverses (the compensation).
- Without the Inventory app the order skips reservation and is confirmed directly.
- The same pattern serves Online Payments → Invoices: a Razorpay payment calls `invoices:record_payment` keyed by the provider payment id; Invoices applies allocation + ledger in **one** local transaction (both are inside the Invoices app).

**Decided 2026-11-28: always the saga** (replaces task-list decision 3, "same DB → normal transaction"). Two containers cannot share one database transaction even when they point at the same database, unless one app writes the other's tables (breaks rule 1) or we add two-phase commit (not available on Sheets, fragile elsewhere). So there is one code path, tested once, whatever the stores. The cost is a `pending_stock` state that lasts milliseconds in the normal case.

### Events from outside when an app cannot take them (P28, built 2026-12-09)
Meta's WhatsApp webhook and a payment gateway's webhook reach core, which hands each workspace's part to its app (`whatsapp:inbound`, `payments:webhook`). When the app cannot take it right now (5xx, timeout, the container restarting, the workspace's database down or being moved, 429):
- core keeps the call in `inbound_buffer` (migration 023), **encrypted** with the vault (AAD `tenant:id`), and answers the sender **200** (`results: ['buffered']` for WhatsApp, `{received, buffered}` for payments). The sender therefore neither retries for hours nor gives up on our address; the other workspaces in the same Meta delivery are handled at once.
- A definite answer (e.g. the app's `401 invalid_signature`, 4xx) is passed back to the sender as before.
- While a workspace has calls waiting for an app, its new ones wait behind them, so the order stays the same (a message before the next one; a payment before its refund). They are tried when the queue is tried next.
- The worker (`drain`, every 15 s) hands them over per workspace and app, oldest first. The first failure stops that queue until its next try: 30 s after it was kept, then 60 s, doubling, at most 10 min. A call the app refuses definitely is dropped (e.g. a bad signature found when its turn comes). If the app was switched off meanwhile, the waiting calls are dropped (as for new ones).
- After **72 hours** a call is given up: its payload removed, status `expired`, and the people with `integration.manage` get a bell notification ("N WhatsApp messages could not be processed"), one per app and day.
- Payloads are removed as soon as a call is handed over or given up; finished rows are deleted after 7 days. At most 5,000 calls wait per workspace and app; above that core answers 503 so the sender keeps them.
- Nothing is processed twice: the apps already dedupe (WhatsApp by message id, payments by gateway event id and Inventory by payment id).
- **Live, 2026-12-10 (P28, P29, P32, the database forms fix):** migration 023 applied (tried first on a restored copy); api, worker, web, `crm-app-webhooks` and `crm-site` recreated. Checked with `Deploy Check P28 (test)`: the data-store answers carry no server address; a forged WhatsApp delivery 401, an unknown payment connection 404; a webhooks test delivery to an address answering 405 stays pending with its payload (retrying, as it should); `/guides` and its pages served on www.thecolloidal.com with no team text. No errors in the logs. Rollback: images `*:before-p28-20261210`, DB backup `/data/backups/db/20261210-030315`.

## 7. Billing and entitlement flow

```mermaid
stateDiagram-v2
  [*] --> trial: Buy (if trialDays)
  [*] --> active: Buy + first payment
  trial --> active: payment captured
  trial --> read_only: trial ends unpaid
  active --> grace: renewal payment failed
  grace --> active: payment captured
  grace --> read_only: 7 days unpaid
  read_only --> active: payment captured
  active --> cancelled: user cancels (at period end)
  read_only --> cancelled: 30 days unpaid
  cancelled --> active: re-subscribe (data still there)
```

- One Razorpay Subscription per `(tenant, app)` on the **platform's** Razorpay account; webhook events (`subscription.charged`, `.halted`, `.cancelled`) drive `app_subscriptions.status`. Status changes only from verified webhooks, never from the browser.
- `saas_invoices` per charge with 18% GST (CGST+SGST or IGST by the tenant's state), numbered by core.
- **Data is never deleted** by a lapse. `read_only`: GET only, banner "renew to edit". `cancelled`: app hidden, data kept in the customer's store (it is theirs); on the platform starter store, retention period is an open decision.
- **Dependencies.** Buying Orders requires Customers and Products in `trial|active|grace`; the App Store offers them as one bundle. Cancelling Customers while Orders is active is refused with the list of dependents. A dependency falling to `read_only` makes dependents read-only too.
- New signups get **no apps** (`DEFAULT_APPS` empty; tests use `all`). The workspace `subscriptions` table is retired in P20.

**Built in P6** (`apps/api/src/modules/saas-billing`, migration `010_saas_billing.sql`):

- **On/off:** billing is on only when `RAZORPAY_PLATFORM_KEY_ID`, `RAZORPAY_PLATFORM_KEY_SECRET` and `RAZORPAY_PLATFORM_WEBHOOK_SECRET` are all set. Off (today, dev, tests): apps are free and nothing expires.
- **Prices:** registry prices exclude GST and are **placeholders** (₹199 to ₹499) until the user decides. The Razorpay plan amount is price + 18 % GST. A price change creates a new plan; running subscriptions keep their old one.
- **Checkout** (`POST /v1/billing/apps/:slug/checkout`, permission `billing.manage`, owners only by default): creates the Razorpay subscription with notes `{tenant_id, app_slug}`. During a trial, `start_at` is the trial end, so the card is added now and the first charge comes then. Checkout grants nothing; access comes only from a verified webhook.
- **Webhook** `POST /webhooks/razorpay/platform`: the signature is checked over the raw body, events are deduplicated by `X-Razorpay-Event-Id`.
  - `charged`/`activated`/`resumed` → active (period end from Razorpay), plus one GST invoice per payment id.
  - `pending`/`halted` → grace (`BILLING_GRACE_DAYS`, default 7, set once and not extended by retries).
  - `cancelled`/`completed` → off at period end.
- **Lifecycle job** (worker, every 10 min): unpaid trial ended → read_only; grace ended → read_only; read_only for `BILLING_READ_ONLY_DAYS` (default 30) → cancelled; cancelled at period end → cancelled. The gate applies the same time limits at once, so access is right even before the job runs.
- **Dependencies:** an app whose dependency is not fully usable is read-only too (never more locked than that).
- **Cancel:** a paid, current app is cancelled at cycle end in Razorpay and keeps running until the period ends. Anything else turns off at once. With billing on, subscribing again after a cancel answers `402 payment_required` (no free reactivation, no second trial).
- **Invoices:** `SAAS/<FY>/<6 digits>`, gap-free per Indian financial year (IST). CGST + SGST when the buyer's state code (business profile) equals the platform's (`PLATFORM_STATE_CODE`, or the first two digits of `PLATFORM_GSTIN`), otherwise IGST. PDF at `GET /v1/billing/invoices/:id/pdf`.
- **Web:** Billing page (apps, status, Pay / Add payment via Razorpay Checkout, invoices with PDF). Apps page sends `payment_required` there.
- **Before going live:**
  - Platform Razorpay keys and webhook secret go in `/data/crm.env`; run `deploy/backup-secrets.sh` afterwards.
  - Point Razorpay's webhook at `https://api.<domain>/webhooks/razorpay/platform` with the `subscription.*` events.
  - A CA confirms the SAC code, the rate and the invoice format (no SAC is printed yet).
  - The user sets the real prices.

**Built in P4** (`apps/api/src/modules/marketplace`, migration `009_app_marketplace.sql`):

- `registry.ts`: the 9 apps (name, dependencies, trial days, price `null` until decided), upserted into `apps` at boot.
- `entitlements.ts`: `EntitlementGate` maps every old route to its app (Customers, Products, Orders and Invoices included) and answers `403 app_not_subscribed`, or `403 app_read_only` for writes when lapsed.
- `service.ts`: subscribe (`409 app_dependency_missing`, or `withDependencies: true` adds them in order) and cancel (`409 app_has_dependents`). A first subscribe starts a 14-day trial. Subscribing again after a cancel is `active` with no second trial. Until P6, nothing is charged and trial end is not enforced.
- `tenants.settings.plugins` is now a **mirror** of the visible apps, written in the same transaction and pushed to a BYODB tenant's database before commit. Business rules still running in core read it there (for example, orders reserve stock only with Inventory).
- Backfill: existing workspaces got `active`/`legacy` rows for the 4 former core modules plus their former plugins (all of them if they had no list). Checked on a restored copy of live data on 2026-11-28: 3 workspaces, 1 got all 9 apps, 2 got the 4 core apps.
- API: `GET /v1/marketplace/apps`, `POST /v1/marketplace/apps/:slug/subscribe`, `POST /v1/marketplace/apps/:slug/cancel` (permission `plugin.manage`). The web Apps page uses them; the menu shows only subscribed apps.

## 8. Folder layout

Built in P3: `packages/app-sdk` and the sample `apps/hello`. Every new app copies the `apps/hello` layout exactly.

```
packages/app-sdk/                 the SDK every app depends on (@crm/app-sdk)
  src/
    index.ts                      public API (apps import only from here)
    manifest.ts                   AppManifest type + defineManifest() validation
    errors.ts  ids.ts             HttpError, uuidv7()
    auth/      tokens.ts          EdDSA internal tokens (sign/verify)
               context.ts         TenantContext from a verified token
    store/     types.ts           Db, EngineAdapter, StoreConfig, StoreResolver
               postgres.ts        Postgres adapter (MySQL, Sheets adapters land here: P23, P26)
               migrations.ts      per-engine runner, prefix check, store claim
               manager.ts         StoreManager (tenant -> store, LRU), TenantStore, Tx
    events/    outbox.ts          publish in tx, drainOutbox, OutboxPoller
               consumer.ts        consumeOnce (dedupe in the same tx)
    saga/      saga.ts            startSaga, SagaRunner, SagaFail (P8)
    client/    core-client.ts     CoreClient (internal API, events, store config), coreResolver
    server/    app-server.ts      createAppServer: auth, read-only, /_health, /_events, errors
    testing/   index.ts           scratchDatabase, userToken, coreToken (@crm/app-sdk/testing)
    **/*.test.ts                  tests sit next to the code they test
  test-fixtures/migrations/       fixture app "tst_" for the SDK's own tests

apps/<slug>/                      one folder per app = one container
  package.json  tsconfig.json  README.md
  migrations/<engine>/NNN_name.sql   only the app's prefixed tables; numbered without gaps
  src/
    manifest.ts                   defineManifest({...})
    app.ts                        routes + event handlers (build function, no side effects; tests import it)
    main.ts                       container entry: env, CoreClient, StoreManager, OutboxPoller, listen
    <feature>.ts                  business logic as the app grows (service.ts, pricing.ts, ...)
    *.integration.test.ts         tests run against scratch databases through createAppServer
  ui/                             UI bundle served to the shell (P9): plain ES module using window.crm
  Dockerfile                      compile on crm-app-base-build, copy dist/ migrations/ ui/ onto crm-app-base (P10)

deploy/apps/base.Dockerfile       shared app base images (P10)
deploy/apps.compose.yml           one app-<slug> service per app (P10)
deploy/gen-app-keys.mjs           core + app keys into /data/crm.env (P10)
scripts/build-apps.sh             build base + app images (P10)

apps/api/                         core (after P20): login, workspace, billing, marketplace, data stores, master data
  src/modules/identity/           signup, login, sessions, roles, users
  src/modules/workspace/          workspace summary and business profile
  src/modules/marketplace/        app registry, subscriptions, entitlement gate (P4)
  src/modules/saas-billing/       Razorpay subscriptions, webhooks, GST invoices for app fees, lifecycle (P6)
  src/modules/datastore/          the workspace's own database (BYODB), hosted stores, the data router
  src/modules/crm/                Customers (master data)
  src/modules/catalog/            Products (master data)
  src/modules/pricing/            price lists, customer prices, the pricing engine
  src/modules/integrations/       connections vault, integrations catalogue, the public payment-webhook address (-> Online payments)
  src/modules/whatsapp/           Meta's public webhook address + number registry (-> WhatsApp app)
  src/modules/ai/                 AI connections (role, model); the assistant is the AI app's
  src/modules/team/               Team & roles (N1): members, employee codes + PIN, invite links, custom roles
  src/modules/gateway/            /v1/apps/<slug>/* -> app container (P5)
  src/modules/internal/           app -> core API: keys, stores, customers, products, pricing, workspace, connections, vault, app calls, events
  src/modules/bus/                event bus: fan-out, delivery with retry, bridge from core's outbox (P8)
  src/modules/apps-clients/       core calling apps: callAppOp, InventoryClient, pokeApp (the worker's regular calls)
  src/modules/gone/               410 answers for the old addresses of what moved into apps
  src/modules/events/ common/     core's outbox poller; shared helpers (audit, numbering, net-safety SSRF guard)
  src/test-support/               core + the real apps for end-to-end tests
apps/inventory/ apps/payments/ apps/whatsapp/ apps/ai/ apps/webhooks/    the five app containers (13, P16-P19)
apps/web/                         web shell;  apps/site/  public website (its own container)
```

**App UIs in the shell (P9).** An app in its own container serves its UI bundle with the SDK's `uiDir` (`GET /ui/*`, through the gateway like any route). Its menu entries come from the registry (`ui.nav`). The shell shows the app at `/app/x/<slug>/<path>`.
- **Isolation:** the bundle runs in a sandboxed iframe (`allow-scripts`, no same-origin). Its CSP forbids any network access (`connect-src 'none'`).
- **Bridge:** everything goes through `window.crm` (contract in `apps/web/lib/appFrame.ts`): `ready`, `api(path, {method, body})`, `navigate`, `onPath`, `toast`. The shell checks every request (relative path, no dot or `_` segments, allowed method) and calls only `/api/v1/apps/<slug>/...` for that app. The app never sees the login token.
- **Sample:** `apps/hello/ui/app.js` (plain ES module, no build step).
- **App Store page** (`/app/apps`): "Your apps" and "More apps", price (excl. GST, placeholders), trial length, dependencies, a Details modal with what you get, a setup guide (`GUIDES` in the registry), the database choice for container apps, Add / Renew / Turn off.
- **Checked:** the HTTP chain end to end on a throw-away local stack (signup → subscribe → gateway → hello app → its database, and its event reaching core's bus). The iframe bridge has not been run in a browser yet: there is no browser on the server, and installing Chromium needs system packages.

Rules: an app imports `@crm/app-sdk` and its own files only, never `apps/api` or another app. Shared types between apps go in the providing app's API contract (P8), not in a shared folder.

## 9. Docker layout

```
deploy/
  docker-compose.yml        core, worker, web, caddy, postgres  (+ one service per app)
  apps.compose.yml          app-customers, app-products, ... (included; each can be left out)
images:
  crm-app-base              node:22-alpine + app-sdk + pg/mysql/googleapis drivers  (built once)
  crm-app-<slug>            FROM crm-app-base, copies apps/<slug>/dist only  (~5-15 MB layer)
```

**Built in P10:**
- **Base image:** `deploy/apps/base.Dockerfile` builds `crm-app-base-build` (Node + SDK compiled + TypeScript) and `crm-app-base` (Node + SDK + runtime deps: fastify, pg, zod). `crm-app-base` is about 24 MB on top of node:22-alpine.
- **Per app:** each `apps/<slug>/Dockerfile` compiles on the build image and copies only `dist/`, `migrations/` and `ui/` onto the base. Hello's own layers are about 60 KB. An app that needs another package installs it in its own Dockerfile.
- **Build:** `scripts/build-apps.sh [slug...]` builds the base, then the apps. It starts nothing.
- **Compose:** `deploy/apps.compose.yml` is included by `docker-compose.yml`. One `app-<slug>` service per app, on the internal network only, with no published ports.
  - Hardening: read-only root filesystem, `/tmp` on tmpfs, all capabilities dropped, `no-new-privileges`, runs as user `node`.
  - Limits: `mem_limit 160m`, `--max-old-space-size=112`. Health check: `GET /_health`.
  - Sample apps run only with the `dev` profile.
- **Keys:** `node deploy/gen-app-keys.mjs <slug>...` writes `CORE_SIGNING_KEY`/`CORE_PUBLIC_KEY` (once), `APP_KEY_<SLUG>` and `APP_PUBLIC_KEYS` into `/data/crm.env`. It is idempotent and never prints values; run `deploy/backup-secrets.sh` afterwards. Apps read keys with the SDK's `keyFromEnv` (PEM or base64).
- **Dev:** `APPS="hello" ./scripts/dev-stack.sh start` runs core, web and only the named apps natively, with one scratch database per app. Everything listens on 127.0.0.1 unless `HOST=0.0.0.0`.
- **Checked on the server, 2026-11-28:**
  - The hello image ran with the compose hardening: healthy, user `node`, writes refused, **20.6 MB RAM idle**.
  - The dev stack with `APPS=hello`: signup → subscribe → bundle and API through the web's `/api` → the app's database.
  - The compose config resolves: default services unchanged, `app-hello` only with `--profile dev`, only Caddy publishes ports.

Per app service: `mem_limit: 160m`, `NODE_OPTIONS=--max-old-space-size=112`, internal network only (no published port), healthcheck `GET /_health`, `restart: unless-stopped`, env `CORE_URL`, `APP_SLUG`, `CORE_PUBLIC_KEY`, `APP_SERVICE_KEY`.
`scripts/dev-apps.sh customers products orders` starts core + only the named apps (P10).
Caddy stays as today (`api.<domain>` → core); apps are never exposed directly.

**Live deploy, 2026-11-28 (P1–P12, P31).** The live server runs plain `docker run` containers on the network `crm-net` (`crm-api`, `crm-worker`, `crm-web`, `crm-postgres`, `crm-caddy`), not compose. The CRM app's domain is `one.thecolloidal.com` (it was `crm.thecolloidal.com` until 2026-11-28) → `crm-web:3000`. The web forwards `/api/*` to `http://crm-api:4000` (baked into the web image with `API_INTERNAL_URL`).
- **Caddy:** the live Caddyfile is `/data/caddy/Caddyfile`, not `deploy/Caddyfile`. It now answers 404 for `/api/internal/*` and `/internal/*`, so core's internal API is reachable only on the internal network.
- **Keys:** `CORE_SIGNING_KEY`/`CORE_PUBLIC_KEY`/`APP_PUBLIC_KEYS` were added to `/data/crm.env` (`node deploy/gen-app-keys.mjs`) and backed up (`backup-secrets.sh`).
- **Settings left off:** billing (no platform Razorpay keys) and hosted databases (`HOSTED_DB_ENABLED` not set).
- **Steps taken:** backup → migrations 009–013 dry-run on a restored copy → migrated live → recreated api/worker/web with the same env plus the core keys → reloaded Caddy.
- **Checked:**
  - Data unchanged: 3 workspaces, 3 users, 2 customers, 3 products, 2 orders.
  - The 3 existing workspaces kept their apps.
  - `PUBLIC` CONNECT revoked on `crm` and `postgres`.
  - The internal API gives 404 from outside.
  - A test signup (`Deploy Check (test)`, deploy-check@example.com) went: empty workspace → App Store → Orders with its dependencies → customer, product, price quote, confirmed order → Billing page → events on the bus.
- **Rollback:** the images `crm-api:before-20261128` / `crm-web:before-20261128`, `/data/caddy/Caddyfile.before-20261128`, `/root/crm.env.before-deploy-20261128`, and the backup taken just before (`/data/backups/db/20261128-145411`). Migrations 009–013 only add things; going back to the old images works with them in place.

**Every app on every database (decided by the user, 2026-12-02).** A shop may keep any app's data in a Google Sheet, Postgres, MySQL, or another database it brings. Apps therefore stop writing SQL: the SDK gets a **portable records layer**, and each engine an adapter (plan R1–R9 in `docs/tasks.md`; it replaces P23–P27).
- *Measured and rejected first:* running Postgres in-process (PGlite, WebAssembly) over a sheet's data, so apps could keep their SQL. It works and is fast (5–12 ms queries), but costs about 430 MB per process (minimum 128 MB of WebAssembly memory per instance), against 160 MB app containers.

**R1, built 2026-12-02: the records layer and its Postgres implementation** (`packages/app-sdk/src/records/`).
- **Schema in code** (`defineSchema(prefix, steps)`): tables with a key, typed columns (`uuid`, `text`, `int`, `decimal` with scale, `bool`, `timestamp`, `json`), unique keys and indexes; numbered steps that only add (tables, columns, unique keys, indexes; added columns are nullable). Validated at startup with readable errors.
- **The API** (`Records`): `get`, `find` (filters `eq`/`ne`/`in`/`lt`/`lte`/`gt`/`gte`/`startsWith`/null, order, limit, offset, `forUpdate`), `count`, `sum` (exact decimal string), `insert` (throws `RecordConflict` on a taken key or unique value), `insertIfAbsent`, `update` (values or `{ inc }`, exact on decimals), `delete`, `claim` (rows nobody else is processing: SKIP LOCKED on SQL), `lock`. Values: decimals are always exact strings, timestamps `Date`, JSON parsed.
- **Postgres:** `sqlRecords(db, schema, dialect)` builds parameterised SQL (no app text ever becomes SQL); `schemaMigrations()` turns the schema steps into the DDL the SDK's migrator applies (tables `prefix+name`, unique indexes `<table>__<cols>_uq`). The dialect interface is what MySQL implements in R3.
- **In the SDK:** `StoreManager({ schema })` migrates from the schema; `store.records(({ rec, publish }) => ...)` is a transaction on records with event publishing, as `store.tx` is for SQL.
- **The contract** (`records/contract.ts`, also in `@crm/app-sdk/testing`): six engine-neutral cases (types round-trip, filters/order/paging/count/sum, unique keys, updates and exact `inc`, rollback, claim). Every engine runs exactly these; Postgres passes all.
- Not yet: the SDK's own bookkeeping (outbox, events dedupe, once, sagas) still uses SQL; it moves onto records with the Sheets adapter (R2), which needs it.

**R2, built 2026-12-02: the Google Sheets engine for records** (`records/sheets.ts`, `records/sheets-client.ts`).
- **Single writer, cache, one write per transaction.** Per spreadsheet, transactions run one after the other in the process. The app's tabs are cached in memory (re-read after 60 s, so a hand edit shows up within a minute). A transaction works on a copy; at the end every change goes to Google in ONE `spreadsheets.batchUpdate` (updated rows first, then deleted rows bottom-up, then new rows appended). Only when Google accepted it does the copy become the cache; any error writes nothing and leaves the cache as it was (that is the rollback).
- **Same meaning as SQL:** unique keys checked in memory (NULLs never clash), `find` ordering with nulls last ascending, exact decimal arithmetic on strings for `sum` and `inc`, `claim` = `find` (the single writer). Cells are always written as text: exact numbers, no auto-formatting, and a value starting with `=` is never run as a formula.
- **Google's limits:** 429 and 5xx retried with exponential backoff and jitter (honouring Retry-After); a request over 2 MB is refused before sending; Google's error text is never passed on; lost access or a deleted sheet become a plain 503. A tab may hold `maxRowsPerTab` rows (default 20,000): above that a write gets `507 store_full` ("move to a database"); `usage()` reports the fullest tab for a 70 % warning.
- **Schema → tabs:** the records schema's steps become the P22 tab layout (`sheetsMigrations`), one atomic batchUpdate per step with its `_meta` row; the store is claimed for one workspace (`store_owner`).
- **A person's own columns survive:** a column someone adds to a tab by hand is kept (we only write our columns' cells).
- **SDK bookkeeping on records (every engine):** with a records schema, `publish` writes the outbox through records, the outbox poller drains through records, `/_events` uses `recordEvents` handlers deduped in the same records transaction (`consumeOnceRecords`), and `store.onceRecords` replaces `once`. The SQL tables have the same columns, so Postgres records apps use the same code.
- **Limits of the starter mode (documented):** one app replica per Sheets store (the lock is per process); a hand edit made in the same minute as a change by the app can be overwritten.
- **Tests:** the same records contract as Postgres on an in-memory Google (`testing/fake-google-sheets.ts`, atomic batchUpdate like Google, fault injection), plus: tabs/_meta/owner, one batchUpdate per transaction, cache reads, text-only cells, rollback when Google refuses, 429 retried and then `sheets_busy`, deletes shifting rows, size cap, hand edits and a hand-added column, events (publish, drain once, consume once, once).

**R3, built 2026-12-03: the MySQL 8 engine** (`store/mysql.ts`, `mysqlDialect` in `records/sql.ts`, driver `mysql2`).
- **Same records API and contract as Postgres and Sheets.** The SDK still writes `$1, $2`; the adapter turns them into `?` (`toQuestionMarks`). Pool of 2 per store, UTC (`timezone 'Z'`), 15 s statement limit, the same circuit breaker as Postgres (3 connection failures → open 30 s, doubling to 5 min).
- **Types:** uuid `CHAR(36)`; text `VARCHAR(255)` when it is part of the key, a unique key or an index (MySQL cannot index unbounded TEXT), otherwise `TEXT`; int `INT`; decimal `DECIMAL(18,s)` read as exact strings; bool `TINYINT(1)`; timestamp `DATETIME(3)` in UTC; json `JSON`. Tables are InnoDB, `utf8mb4_bin` (case-sensitive like Postgres).
- **Insert if absent** is a plain INSERT where a duplicate-key error (1062) means "it was there" (a failed statement does not end a MySQL transaction). `ON DUPLICATE KEY UPDATE` cannot be used: the driver counts matched rows, so it reports 1 either way.
- **Locks:** `GET_LOCK` names are server-wide, so the key is `<database>:<hash of name>`; all locks are released when the transaction ends (also after an error).
- **DDL commits by itself in MySQL:** a migration that fails half-way is not undone, so schema steps stay small and run under the migration lock. Bookkeeping tables (outbox, processed_events, idempotency, sagas, store_owner, schema_version) have a MySQL form.
- **Connections use TLS** (MySQL 8's default password method needs it). Core-side connecting of a shop's MySQL (Database panel, connection test) comes with the app ports.
- **Tests:** `records/mysql.records.test.ts` runs the records contract on a scratch database per case, plus DDL, idempotent migrations, store owner, events (publish, drain once, consume once, once) and the breaker. `scripts/test-integration.sh` starts a small MySQL 8.4 container (400 MB, tmpfs) unless `NO_MYSQL=1` or `MYSQL_TEST_URL` is given.

**R4, built 2026-12-03: the Webhooks app on every engine** (`apps/webhooks/src/schema.ts`; manifest and core registry `engines: postgres, mysql, sheets`).
- **No SQL left in the app.** Its tables are a records schema; every route, the event handler (`recordEvents`) and the delivery worker use the records API. The SQL migration folder is gone.
- **Existing stores carry on:** schema version 1 has exactly the tables and columns of the old `001_init.sql`, so a store created before R4 (its `schema_version` says 1) only gets step 2 (the "what is due" index on status + next try). Checked on a store made by the old SQL: data kept, step 2 applied.
- **What changed in meaning, the same on every engine:** "which endpoints want this event" is read and filtered in the app (at most 10 endpoints per workspace) instead of a JSON operator; the lease uses `claim` (SKIP LOCKED on SQL, the single writer on a Sheet); auto-disable reads the endpoint under a row lock and writes the new count; deleting an endpoint deletes its deliveries in the same transaction (no foreign keys in a portable store).
- **On a Sheet** every event × endpoint is one row in `wh_deliveries`; old rows are removed after 30 days (P29), which keeps the tab under its size cap for normal use.
- **P29 (built 2026-12-09): payloads are not kept.** A delivery that is finished (delivered, or given up after the last try) has its payload replaced by `{"purged":true}` in the same update; the log keeps type, status, attempts, HTTP status and times. Once an hour per workspace (on a `deliver` call): a delivery still pending after 72 hours is given up (`error: expired`, payload removed), and finished deliveries older than 30 days are deleted. Rows finished before P29 keep their payload until they are 30 days old.
- **Tests:** `apps/webhooks/src/engines.test.ts` runs one flow on Postgres, MySQL and an in-memory Google Sheet (endpoints, fan-out once per event, signed delivery, backoff, give up, auto-disable and re-enable, rotate, delete with deliveries); core's Webhooks integration tests run unchanged on hosted Postgres.

**R5, built 2026-12-03: the Online payments app on every engine** (`apps/payments/src/schema.ts`; manifest and core registry `engines: postgres, mysql, sheets`).
- **No SQL left in the app;** the SQL migration folder is gone. Schema version 1 has the columns of the old `001_init.sql`, so stores made before R5 carry on (checked on a store made by the old SQL).
- **Gateway events are keyed on Razorpay's event id** (the records layer has one-column keys; Razorpay's event ids are unique across Razorpay). Stores from before R5 keep their key on connection + event id, which dedupes the same way.
- **Link status updates** ("paid", "expired", "cancelled" only while a link is created or partially paid) are a records `update` with `status in [...]`, so a paid link never turns back to expired on any engine.
- **Unique (connection, link id)** is a plain unique key: on every engine rows without a link id never clash (SQL unique indexes ignore NULLs; the Sheets check does the same).
- **Test helper for every app:** `testEngines(cleanup)` in `@crm/app-sdk/testing` gives a fresh empty store on Postgres, MySQL and an in-memory Google Sheet; Webhooks and Payments tests use it.
- **Live, 2026-12-03 (P22, R1–R5 together):** core migration `017_oauth_states` applied (tried first on a restored copy of the backup); all containers recreated. Checked with a test workspace (`Deploy Check R5b (test)`): webhook endpoint create, pause, resume, an order's `order.created` reaching the endpoint through the event bus and the records layer, delete; invoice, payments list, link without Razorpay gives the clear 422. Existing webhooks stores moved from version 1 to 2 by themselves (only the new index); payments stores stay at 1. `/_health` of both apps: `failing: 0`; no warnings in the logs. Google Sheets stays hidden until the Google OAuth keys are set. Rollback: images `*:before-r5-20261203`, DB backup `/data/backups/db/20261203-152921`. (A first check workspace, `Deploy Check R5 (test)`, stopped early on a test address that does not exist.)
- **Tests:** `apps/payments/src/engines.test.ts` on the three engines: link created and link refused by Razorpay, signed webhook recorded once at Inventory, same event and same payment again are duplicates, expiry never undoes a paid link, lists, bad signature refused; core's payment integration tests run unchanged on hosted Postgres.

**P33, built 2026-12-03: WhatsApp Embedded Signup** (core: `modules/whatsapp/embedded-signup.ts`, routes in `modules/whatsapp/routes.ts`; web: WhatsApp panel).
- **Platform Meta app:** "One by The Colloidal" (App ID in `META_APP_ID`), secret `META_APP_SECRET`, `META_ES_CONFIG_ID` from Facebook Login for Business → Configurations. All three set = `GET /v1/whatsapp/embedded-signup` says `available: true` and the panel shows **Connect with Facebook**; the manual form stays under "Connect by hand".
- **Flow:** the browser loads Facebook's JS SDK, `FB.login` with the configuration id (`response_type: code`); the popup posts `WA_EMBEDDED_SIGNUP` / `FINISH` with the chosen WABA id and phone number id (accepted only from `*.facebook.com`). `POST /v1/whatsapp/embedded-signup {code, wabaId, phoneNumberId}`: refuses a number connected anywhere already (409, before any Meta call) → exchanges the code (`oauth/access_token`, app id + secret) for the business's own token → checks the number is in that WABA **as that token sees it** (the ids come from the browser) → `POST <waba>/subscribed_apps` → `POST <phone>/register` with a random 6-digit PIN → stores `{accessToken, pin}` in the vault (connection `config.via = 'embedded_signup'`, `wa_accounts.webhook_subscribed = true`). If Meta does not register the number (e.g. it already has its own PIN), it is still connected, with a plain note and no PIN kept.
- **The PIN stays in core:** `/internal/core/connections/whatsapp` strips it; the WhatsApp app gets the token only.
- **Disconnect:** token removed, row marked inactive; for a Facebook-connected number core also calls `DELETE <waba>/subscribed_apps` with the business token when no other connected number uses that WABA (best effort).
- **Migration 018:** `wa_accounts.active`; "one number → one workspace" is a unique index on active rows only, so a disconnected number can be connected again (before, the old row blocked it, also for the manual form).
- **Meta's text never reaches people** (it can carry ids or tokens): every Meta failure becomes a plain message (`signup_code_invalid`, `number_not_granted`, `meta_subscribe_failed`, `meta_unreachable`).
- **Tests:** `embedded-signup.integration.test.ts` with a fake Graph API: public config only, the exact Meta calls with the business token, PIN and token in the vault, a message to the number routed to the app and answered with that token, bad code / number not granted / number taken change nothing, register failure, disconnect unsubscribes (manual numbers are not touched at Meta), reconnect from another workspace, the app never sees the PIN.
- **Not yet tested against the real Meta** (needs the configuration id and Advanced Access); re-check Meta's current Embedded Signup docs (message event fields, `sessionInfoVersion`) when switching it on.
- **Live, 2026-12-04:** `META_ES_CONFIG_ID=1711355903910352` (Embedded Signup v4: the browser sends `extras.version = 'v4'`), migrations 018 and 019 applied (tried first on a restored copy of the backup), api, worker and web recreated. Checked with test workspaces `Deploy Check P33 (test)` (stopped early: the WhatsApp app was not added) and `Deploy Check P33b (test)`: the setup gets the app and configuration ids, a made-up code is refused by the real Meta with the plain message, Facebook login stays off, the test number's connection is untouched (active), the bundle has the button. Until App Review passes and the app is published, only people with a role on the Meta app can finish the popup. Rollback: images `crm-api|crm-web|crm-app-whatsapp:before-p33-20261204`, DB backup `/data/backups/db/20261204-120339`, env `/root/crm.env.before-p33-20261204`.

**P34, built 2026-12-04: Sign in / sign up with Facebook** (core: `modules/identity/facebook.ts`, `IdentityService.facebook`; web: login page; migration 019 `user_identities`). Off until `META_LOGIN_CONFIG_ID` is set (with `META_APP_ID`, `META_APP_SECRET`).
- **Browser:** Facebook's JS SDK (shared with Embedded Signup, `web/lib/facebook.ts`), `FB.login` with the Login for Business configuration → a user access token → `POST /v1/auth/facebook {accessToken, businessName?, fullName?, tenantId?}`.
- **Server never trusts the token as is:** `debug_token` with the app token must say valid, `app_id` = ours, type USER; then `/me?fields=id,name,email` with an `appsecret_proof`, and the id must match. Any failure = `401 facebook_token_invalid` (Meta's text is not passed on).
- **Who gets in:** a known Facebook identity (`user_identities (provider, subject)`) signs in (workspace choice as for passwords). A new person gets `needsSignup` until a business name is given, then a user (Facebook's email, marked confirmed, no password), the identity and an owned workspace, like a normal signup. An email that already has an account is **never linked automatically** (`409 account_exists`: sign in with the password): Facebook proving an email is not enough to take over an existing account. No email from Facebook = `400 facebook_no_email`.
- **Tests:** `identity/facebook.integration.test.ts` with a fake Graph API: public config only, sign-up in two steps, the stored user (no password, email confirmed, identity), sign-in next time, invalid / other app / unknown tokens refused without Meta's text, no takeover of an existing email, no email, switched off without the configuration id.
- **A separate Meta login app (2026-12-08):** the WhatsApp app is a Business-type app and Meta does not let it add consumer Facebook Login. `META_LOGIN_APP_ID` + `META_LOGIN_APP_SECRET` = sign-in uses that app (classic Facebook Login, `scope: public_profile,email`, no configuration id); tokens are checked with that app's own app token, so a token of the WhatsApp app is refused. Without them the old path (shared app + `META_LOGIN_CONFIG_ID`) applies.
- **Live, 2026-12-08:** login app "One by The Colloidal Login" (App ID 3279561155578629; `email` + `public_profile`), `META_LOGIN_APP_ID/SECRET` in `/data/crm.env` (backed up). The login page shows Google's button and "Continue with Facebook"; a made-up token is refused by the real Meta. Until the login app passes App Review for `email` and is published, only people with a role on it can sign in with Facebook. Rollback: images `crm-api|crm-web:before-fblogin-20261208`.
- **Meta side, later:** a second Login for Business configuration (user access token, `public_profile` + `email`) and Advanced Access for `email`, after the WhatsApp review (that submission says Facebook Login is used only for Embedded Signup).

**R6, built 2026-12-06: the AI assistant app on every engine** (`apps/ai/src/schema.ts`; manifest and core registry `engines: postgres, mysql, sheets`).
- **No SQL left in the app;** the SQL migration folder is gone. Schema version 1 has the columns of the old `001_init.sql`, so stores made before R6 carry on (checked on a store made by the old SQL: usage and proposals read back).
- **Limits and status** use records `count` and `sum` (`usageSince`: requests, input + output tokens, errors since a time, connection tests left out); the per-minute limit is a `count` over the last minute.
- **Usage per day** (`GET /usage`) reads the rows of the period and groups them by day, feature and model in the app (at most 90 days of metadata, capped at 50,000 rows).
- **Proposals:** confirm claims the row with a records `update` on `{ id, status: 'proposed', expires_at > now }` inside the same transaction as the order call, so two confirms can never both order (SKIP LOCKED / row lock on SQL, the single writer on a Sheet).
- **Tests:** `apps/ai/src/engines.test.ts` on the three engines: draft from a message (matched / needs quantity / unmatched), only the asker sees it, unresolved items refused, confirm once with a resolution and a skipped item (one order at Inventory), reject once, list and filter, usage per day, status for 24 hours, the workspace's daily limit; core's AI integration tests run unchanged on hosted Postgres.

**P35, built 2026-12-06: Sign in / sign up with Google** (core: `modules/identity/google-login.ts`, `IdentityService.social`; web: `lib/google.ts`, login page; migration 020 allows `provider = 'google'`). Off until `GOOGLE_CLIENT_ID` is set (the same OAuth client as Google Sheets; the ID token flow needs no client secret).
- **Browser:** Google Identity Services renders Google's own button (popup mode) and returns an ID token → `POST /v1/auth/google {credential, businessName?, fullName?, tenantId?}`.
- **Server:** Google's `tokeninfo` checks the signature and expiry; we require `aud` = our client id, `iss` = Google, an unexpired `exp`, and use the email only when `email_verified`. Then the same rules as Facebook (`IdentityService.social`): a known Google account signs in, a new one signs up after giving a business name, an existing email is never taken over (`409 account_exists`), no verified email = `400 google_no_email`. Google's text is never passed on.
- **Live, 2026-12-07 (with R6 and Google Sheets):** OAuth client "One web" in Google Cloud project `thecolloidal` (JavaScript origin `https://one.thecolloidal.com`, redirect `…/api/v1/data-stores/google/callback`; scopes openid, email, profile, drive.file; domain verified in Search Console). `GOOGLE_CLIENT_ID/SECRET/REDIRECT_URL` in `/data/crm.env` (backed up). Migration 020 applied (tried first on a restored copy). api, worker, web and `crm-app-ai` recreated. Checked: a made-up token is refused by the real Google; a new workspace (`Deploy Check Google (test)`) with the AI app answers status, usage and proposals on the records layer; Google Sheets is offered and "Connect Google Sheet" sends people to Google's consent page with our client id and `drive.file`; AI `/_health` failing 0. Facebook login stays off. Google's branding (app name on the consent screen) waits for re-verification. Rollback: images `*:before-google-20261207`, DB backup `/data/backups/db/20261207-144016`, env `/root/crm.env.before-google-20261207`.
- **Tests:** `identity/google.integration.test.ts` with a fake tokeninfo: client id only in the config, two-step sign-up then sign-in, stored user (no password, email confirmed, provider google), refused tokens (other client, other issuer, expired, unknown), unverified email, no takeover, switched off without a client id.

**R7, built 2026-12-07: the WhatsApp app on every engine** (`apps/whatsapp/src/schema.ts`; manifest and core registry `engines: postgres, mysql, sheets`).
- **No SQL left in the app;** the SQL migration folder is gone. Schema version 1 has the columns of the old `001_init.sql`; version 2 adds the "what is waiting to be sent" index (status, created_at). Checked on a store made by the old SQL: conversations, queued messages and consents read back, the dedupe table works, versions 1 and 2 recorded.
- **Once per message:** `processed` (key = Meta's message id) with `insertIfAbsent` in the message's transaction.
- **One conversation per number:** the old `INSERT … ON CONFLICT DO UPDATE` is a named lock on (business number, customer number), then find-or-insert, so two messages arriving together never make two conversations (unique key kept as well). The customer lookup at core happens before the transaction.
- **Receipts only move forward:** an `update` limited to the statuses below the new one (`status in [...]`), instead of `array_position`; a failure only replaces queued / sent.
- **Sending:** `claim` (SKIP LOCKED on SQL, the single writer on a Sheet) on queued outgoing messages, conversations read by id; attempts with `{ inc: 1 }`. The latest consent is the newest row by (recorded_at, id).
- **Tests:** `apps/whatsapp/src/engines.test.ts` on the three engines: a re-delivered message processed once, the reply with the workspace token, the bot's cart kept between messages, one conversation in the inbox with messages in order, a team reply, receipts only forward (read then delivered/failed changes nothing), STOP (confirmation, silence, team messages refused) and START, an unknown sender, Meta busy then one send on flush. Core's WhatsApp tests (bot, orders, idempotency, price privacy) and Embedded Signup tests run unchanged on hosted Postgres.

**P36, built 2026-12-07: notification center and live WhatsApp chats** (core: `modules/notifications/routes.ts`, migration 021; SDK `core.notifications.notify`; web: `app/app/bell.tsx`; WhatsApp: `tellTeam`, `ui/app.js`).
- **Core keeps the notifications** (`notifications`, `notification_reads`, both row-level secured per workspace). Apps send with scope `core:notify` (`POST /internal/core/notifications`): kind, title (≤ 120), short body (≤ 300), a link that must be a place in the shell (`/app/...`), `perm` (who may see it), optional `allPerm` + `userId` (only people with `allPerm`, or that person). The same `groupKey` within a day updates one notification (count, text, time) and makes it unread again for everyone. Older than 30 days are removed.
- **People:** `GET /v1/notifications` (newest first, read flag per person, unread count; only what their permissions allow) and `POST /v1/notifications/read` (`ids` or `all`; only notifications they can see).
- **The bell** in the shell's top bar: checks every 20 s while the tab is visible and when it comes back, unread count on the bell and in the tab title, Today / Earlier, click = mark read and open the link, "Mark all read", opt-in desktop alerts for new ones while the tab is in the background.
- **WhatsApp:** every new inbound message (not a re-delivery) notifies the team, one notification per chat (`groupKey conv:<id>`, link `/app/x/whatsapp/c/<id>`), visible like the inbox: `comms.read` and (`customer.all` or the customer's assigned person); an unknown number only to people who see every customer. A failure to notify never affects the message.
- **Live chats:** the WhatsApp screen checks the list every 5 s (so a first chat appears by itself) and the open chat every 3 s while visible; only the messages are redrawn (a half-typed reply and the scroll position stay), a green dot marks chats with new messages, `/c/<id>` opens one chat (deep link from the bell).
- **Live, 2026-12-07:** migration 021 applied (tried first on a restored copy), api, worker, web and `crm-app-whatsapp` recreated; the existing WhatsApp stores moved to records version 2 by themselves. Checked with `Deploy Check P36 (test)`: a signed WhatsApp message reaches the app, the bell shows one notification for the chat with count 2 and the chat link, mark all read, the reply with a made-up token is recorded as failed, a disconnected number connects again. Rollback: images `*:before-p36-20261207`, DB backup `/data/backups/db/20261207-175532`.
- **Found live, fixed right after:** Meta's send error text can repeat the access token ("Malformed access token EAAB…"); the app stored it. Send errors are now short codes (`sendErrorCode`: `access_token_invalid`, `recipient_not_allowed`, …), the chat screen explains each in plain words and never shows Meta's text with a token. Older stored texts are left as they were until the owner agrees to clean them.
- **Tests:** `notifications.integration.test.ts` with core and the real WhatsApp app: two messages = one notification with count 2 and the chat link, the assigned salesperson sees it and another does not, an unknown number only for the owner, read per person, a new message makes it unread again, mark all read, nobody can mark what they cannot see; no app key refused; links only inside the shell; text limits. The WhatsApp engine tests check the notification it sends (kind, title, who may see it, link) and that a re-delivery sends none.

**R8, built 2026-12-08: the Inventory app on every engine** (`apps/inventory/src/schema.ts`; manifest and core registry `engines: postgres, mysql, sheets`). With it every product app runs on Postgres, MySQL or a Google Sheet.
- **A calendar-day type in the records layer (`date`):** `'YYYY-MM-DD'` in code; Postgres `date`, MySQL `DATE`, a Sheet text cell. Read back without a time-zone shift (node-postgres gives a local-midnight Date, mysql2 a UTC one: each is turned back into its day). Covered by a new case of the records contract (round trip, compare, sort, update) on the three engines. Invoice and due dates and ledger dates use it.
- **No SQL left in the app;** the SQL migration folder is gone. Schema version 1 has the tables and columns of the old `001_init.sql`; checked on a store made by the old SQL: the invoice series continues (INV-00041 → INV-00042), the order series starts, settings are read, invoice dates stay the same days, balances and overdue read back.
- **Rules SQL used to keep, kept by the app** inside the transaction (row locks on SQL, the single writer on a Sheet):
  - **stock:** every change reads the level under a row lock, checks (no oversell unless backorders; an adjustment never below what is reserved), then writes exact values; what an order still holds comes from its movements; products in a fixed order (no deadlocks);
  - **one live invoice per order:** a named lock on the order, then the check (the old partial unique index stays on old stores);
  - **document numbers:** a named lock per series; a new store creates the series on first use (ORD-00001, INV-00001);
  - **amounts:** a payment never takes more than an invoice's due; `amount_paid` stays within the total; amounts > 0 are checked on input.
- **Reports** use records `sum`/`count` (balance = opening + Σ debit − Σ credit; overdue = Σ total − Σ paid of unpaid invoices due before today); top products of 90 days are grouped in the app.
- **Live, 2026-12-08:** all five apps, api, worker and web recreated (the SDK changed for every app), no core migration. Checked: an existing workspace (`Mobile Check (test)`) reads its orders and its invoice with its dates, and its next order is ORD-00003 (the series continued); a new workspace (`Deploy Check R8b (test)`): stock, ORD-00001, no oversell, GST invoice with IGST and its date, one live invoice per order, payment, paid, balance 0. All apps' `/_health` failing 0. Rollback: images `*:before-r8-20261208`, DB backup `/data/backups/db/20261208-172122`. (`Deploy Check R8 (test)` stopped at a payment method the app does not have.)
- **UPI** is a payment method of its own (it was folded into "Bank transfer / UPI").
- **Idempotent order creation** uses `store.onceRecords` (the order and its result in one transaction).
- **Tests:** `apps/inventory/src/engines.test.ts` on the three engines: stock on, opening stock, an order (ORD-00001, reserved, same Idempotency-Key = same order), no oversell (nothing left behind), adjustment below reservations refused, GST invoice (IGST between states, dates as days, due after the payment terms), one live invoice per order, partial cash + gateway payment (a repeated gateway event recorded once), ledger and balance, void refused with payments, dispatch = stock-out, cancel releases, credit limit → approval, list and search by order number in any case, customer summary, counts, movements. The app's own integration tests and core's (orders, invoices, WhatsApp and AI orders, payments) run on hosted Postgres.

**R9 (part 1), built 2026-12-09: a workspace's own MySQL for an app, and the engine matrix.**
- **Connecting MySQL 8** in an app's Database panel (PostgreSQL / MySQL 8; default port 3306): `POST /v1/data-stores/apps/:slug` with `engine: 'mysql'` for apps that list it (all product apps since R8); `/v1/data-store/test` tests either engine (nothing saved). The workspace database (core's own data) stays PostgreSQL.
- **Same safety as Postgres** (`datastore/mysql.ts`): the host must resolve to a public address, ports below 1024 refused, fixed messages per category (never the driver's text), MySQL 8 required, "can create tables" checked with a probe table created and dropped at once. We connect to the CHECKED ADDRESS while TLS checks the certificate against the NAME: core sends `pinAddress` with the name, and the SDK's `MySqlAdapter` opens its sockets to that address (mysql2 would otherwise skip the name check for an IP).
- **The app's config** (`GET /internal/datastores/:app`): `{ engine: 'mysql', connection: { host, pinAddress, port, user, password, database, ssl } }`; the app migrates its records schema there and writes there.
- **Engine matrix:** every app's `engines.test` runs on Postgres, MySQL and a Google Sheet in `scripts/test-integration.sh`; `TEST_ENGINES=sheets` (any subset) narrows it.
- **Tests:** `datastore/mysql-store.integration.test.ts` with the test MySQL: wrong password / unknown database / low port / self-signed with "verify" refused with plain messages; connected, the Connect other tools app creates its tables in that database and an endpoint is written there; a second store refused; the list shows the store without credentials.

**P22, built 2026-12-02: Google Sheets, connecting and the tab layout.**
- **Per app, the person's own Google account.** In an app's Database panel: "Connect Google Sheet" → `POST /v1/data-stores/apps/:slug/google` returns Google's consent address (scope `drive.file` only, offline access) → Google sends the browser to `GET /v1/data-stores/google/callback` → core checks the state, exchanges the code, creates the spreadsheet **"One – \<app\> – \<business\>"** with a `_meta` tab in their Drive, and stores the refresh token in the vault (`data_stores`: `engine 'sheets'`, `database_name` = spreadsheet id). The browser goes back to `/app/apps?sheet=connected|error&reason=…`.
- **State** (migration 017, `oauth_states`): one row per click, single use, 10 minutes, tied to workspace, person and app (CSRF and replay protection). The callback carries no login token; the state says who started it.
- **What an app gets** (`GET /internal/datastores/:app`): `{ engine: 'sheets', connection: { spreadsheetId, accessToken, expiresAt } }`, never the refresh token. Core refreshes the access token and caches it until 5 minutes before it ends. When Google says access was removed (`invalid_grant`), the store is marked `error` with a plain message and the app gets 503.
- **Disconnect** revokes the token at Google and destroys our copy; the spreadsheet stays in their Drive.
- **Only where the app supports it:** the registry has `engines` per app (default `postgres`). Today only the sample app `hello` lists `sheets`; the five product apps get Sheets support with the adapter (P23). Without `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`/`GOOGLE_REDIRECT_URL` the option is hidden (`googleSheetsAvailable: false`).
- **Tab layout (SDK `store/sheets-layout.ts`):** an app's Sheets migrations are JSON files `migrations/sheets/NNN_name.json` (`tabs: [{ name, columns }]`, `addColumns`). Tabs carry the app prefix; row 1 is a frozen bold header; every tab is a warning-only protected range ("Managed by One: do not edit"); the first migration also adds the SDK's bookkeeping tabs (`<p>store_owner`, `<p>outbox`, `<p>processed_events`, `<p>idempotency`); each migration is planned as ONE `spreadsheets.batchUpdate` including its `_meta` version row, so it is applied atomically or not at all (`planSheetsMigration`, pure, unit-tested).
- **Tests:** a fake Google (token, spreadsheets, revoke) in `datastore/google.integration.test.ts`: consent parameters, the callback, single-use and expired state, access token for the app without the refresh token, caching, access removed, revoke on disconnect, app without Sheets support, permissions, not configured, Sheets API not enabled in Google Cloud (`google_sheets_api_disabled`; other failures log Google's reason code). Layout unit tests in the SDK.
- **Guide:** `docs/guides/google-sheets.md` (the platform's one-time Google Cloud setup, and what a shop does).

**P21, built and live 2026-12-01: the Postgres adapter, final.**
- **Two logins for hosted stores.** `ws_<id>` owns the workspace's database and is used only for migrations; `ws_<id>_rt` is what the apps run with. The runtime login can read and write the rows of every table (existing ones by `GRANT`, future ones by `ALTER DEFAULT PRIVILEGES` of the owner) but cannot create, alter, truncate or drop anything, so a bug or an injection in an app can never drop a table. It has the same limits as the owner (no superuser/createdb/createrole, 10 connections, 15 s statements). Stores made before P21 get their runtime login the first time an app asks for them (under the same advisory lock as creation).
- **Who a person sees (N1b, 2026-12-15): hierarchy, teams and "Kya dikhe", in the subscriber's hands.**
  - **Data** (migration `027_team_hierarchy.sql`, additions only): `memberships.reports_to` (a user of the same business; no self, no cycle, not the owner: checked by core), `memberships.visibility` (the person's override `{scopes, switches, teams}`), `roles.visibility` (`{scopes, switches}`; `{}` = defaults), `teams` (name unique per business, `kind` product / area / other, `lead_user_id`) and `team_members` (RLS like every tenant table).
  - **Model**: a scope is about people (a record belongs to a person: a customer's `assigned_user_id`; later a lead's or an email thread's owner): `own` (themselves), `team` (+ everyone in the teams they are in or lead, + extra teams given personally), `chain` (team + everyone below them in `reports_to`, any depth), `all`. **Modules**: `customers` covers customers and everything hanging off a customer (Inventory orders / invoices / payments / ledger, Online payments, WhatsApp chats and templates, the AI assistant): one scope, so they never disagree. Apps declare more in the registry (`visibility: [{ key, label, switches }]`, e.g. Leads, Email later); Settings shows a module only when its app is installed. Switches: `export` (all), module-bound ones later (email: unknown senders, private threads). Defaults (no setting): `all` for `*` and roles holding `customer.all` (admin, sales_manager, accounts, support, read_only), else `own` = the pre-N1b rule; export on for `*` and roles with settings.manage / team.manage.
  - **One calculation** (`identity/perms.ts memberAccess`, 10 s cache per person, cleared on every team / role / team-membership change in the process): perms (role + ready-made role's app permissions; **customer.all follows the customers scope**: added for `all`, removed otherwise, so older checks agree), `vis` per module (`'*'` or the people, packed 22 characters per user id: base64url of the 16 bytes, ~11 KB for 500 people; app servers accept 64 KB headers) and `vsw` (switches on). The owner always gets everything; an override never applies to them.
  - **Where it travels**: the gateway (`/v1/apps/<slug>/…`, now with the person's **fresh** perms and scope; a person no longer active gets 401), `callAppOp(…, userId)` and app → app forwards all sign `vis` / `vsw` into the internal token. The login token keeps only perms (fresh at sign-in): core's own routes compute the scope per request (`customerScope`) instead of carrying a list in every browser request.
  - **SDK**: `ctx.vis` / `ctx.vsw`; `visibleUsers(ctx, module)` (null = no limit, else a Set that always includes the person), `seesUser(ctx, ownerUserId, module)`, `switchOn(ctx, key)`. No `vis` (older core, or a call with no person) = the old rule.
  - **Users**: Customers app `scopeLimit` (list, get, match, count, update, delete); Inventory `seesCustomer` / visible customers (asked of core **for the person**: SDK `core.customers.list(…, { asUser })`, `get(…, { asUser })`, `match(…, { asUser })` — core applies that person's scope, in the Customers app or on its own tables; the apps check each row with `seesUser` too, a second line); Payments (invoice, UPI requests, transactions, dashboard); WhatsApp (chats, template recipients); AI assistant (find customer, summaries, overdue invoices); core `/v1/customers` and the price check for a business still on core; the bell (`notifications`: a customer's notification reaches the assigned person and everyone whose scope includes them).
  - **API** (team.manage): `PATCH /v1/team/:id { reportsTo, visibility }`, `GET /v1/team` (+ `reportsTo`, `teams`, `visibility` per member, `teams`, the catalog), `GET /v1/team/visibility`, `GET|POST /v1/teams`, `PATCH|DELETE /v1/teams/:id`, `POST|PATCH /v1/roles { …, visibility }` (a ready-made role: visibility only; the owner role never). Audit: `team.reports_to_changed`, `team.visibility_changed`, `team.team_created|updated|deleted`, `role.visibility_changed`.
  - **Web**: Settings → Team (Reports to column when used; Manage: Reports to, the person's own "Kya dikhe"), Settings → **Teams**, Settings → Roles ("Customers they see" column; "Kya dikhe" in the role editor, also for ready-made roles; the old "See every customer" tick is hidden there). A lone owner's menu is unchanged.
- **Calls made for a person carry their permissions (N2 step 1, 2026-12-14):** when core calls an app for a person (`callAppOp(..., userId)`) or forwards an app-to-app call whose token names a user (`uid`), core reads that person's permissions in that business (`identity/perms.ts memberPerms`, the same as their login token) and signs them into the internal token (`perms`); the receiving app's `ctx.perms` then applies that person's scope. A person not active there → 403 `user_inactive`. A call with no person carries no permissions (only the operation's scope).
- **What an app receives** (`GET /internal/datastores/:app`): `connection` (runtime) and, for hosted stores, `migrator` (owner). The SDK's `StoreManager` runs migrations with the migrator login (one connection, closed right after) and everything else with the runtime login. A customer database (BYODB) has one login, theirs, for both.
- **Circuit breaker** in `PostgresAdapter`: only "cannot reach the database" counts (connection refused/reset/timeout, Postgres connection errors, admin shutdown, too many connections), never a wrong query. After 3 in a row the circuit opens: calls are answered at once with `503 datastore_unavailable` and `retryAfterSeconds`, for 30 s; then one trial call goes through (half open). Success closes it; failure opens it again for twice as long, up to 5 minutes. A connection that dies inside a transaction is thrown away, not reused.
- **Health monitor:** `StoreManager.startHealthMonitor()` probes every open store every 30 s through its breaker (so a database that is back closes its circuit without waiting for a user) and logs unreachable stores; every app's `main.ts` starts it. `GET /_health` adds `stores: { open, failing }` (counts only, never which store or how it connects). `StoreManager.health()` gives the per-store details to code.
- **Tests:** breaker unit tests (a refused port and a fake clock), recovery on a real database, and in core: the runtime login cannot `DROP`/`ALTER`/`CREATE`/`TRUNCATE`, cannot open the platform database, and an old one-login store is upgraded on first use.
- **Live, 2026-12-01:** all containers recreated (no migration). Checked with a test workspace (`Deploy Check P21 (test)`) that has all five apps: stock, order, GST invoice, payment, and each app's store answering. Every connection the apps hold to a `ws_*` database uses its `_rt` login (none uses an owner login). 8 hosted databases, 4 with a runtime login so far: the others get theirs the first time an app opens them. Each app's `/_health` shows `stores: { open, failing: 0 }`. Rollback: images `*:before-p21-20261201`, DB backup `/data/backups/db/20261201-162957`.

**Live deploy, 2026-12-01 (P19 + P20).**
- New container `crm-app-webhooks` (alias `app-webhooks`, read-only, 160 MB limit, 28 MB used), key `APP_KEY_WEBHOOKS` (backed up). Migration 016 dry-run on a restored copy (old tables gone; 9 workspaces, customers, products and the customer number sequence intact), then applied live. All containers recreated with the new images.
- The old demo orders (3) and anything attached to them are gone from the live database (the owner approved; they are in the backup `/data/backups/db/20261201-085439`).
- Checked with a test workspace (`Deploy Check P20 (test)`): Connect other tools added → endpoint created (secret shown once), a private address refused → product without stock columns → an order in Inventory → test ping → within seconds `customer.created`, `product.created` (core, through the bus), `order.created` (Inventory) and `ping` were each sent once, signed, to the test address (our own website, which answers 404, as expected) → App Store count from the app → old `/v1/webhooks/*` and `/v1/orders` give 410 → workspace counts from the apps. The test endpoint was removed afterwards.
- Rollback: images `*:before-p20-20261201`, `/root/crm.env.before-p20-20261201`; going back past migration 016 needs the backup above.

**P20, built and live 2026-12-01: core keeps only its own job.**
- **Removed from core:** the old modules `orders`, `billing` (core's invoices, payments, ledger, GST, invoice PDFs) and `inventory` (stock), core's webhook routes and delivery, the WhatsApp bot/inbox, the AI assistant (moved in 13 and P16-P19). Products no longer carry stock columns in core (`on_hand`, `reserved`, `available`); stock is the Inventory app's.
- **Migration 016** drops the moved modules' tables from the platform database: orders and their lines and history, invoices and lines, payments and allocations, the ledger, stock levels and movements, idempotency keys, conversations, messages, consents, processed webhook events, payment-link requests, AI proposals and usage, webhook endpoints and deliveries. Order and invoice number sequences go too (the Inventory app numbers them). `files`/`product_files` stay (Products). What was in the dropped tables is only in the backups taken before.
- **Customers' own databases (BYODB) are not touched:** their copies of those tables stay, unused. New BYODB databases still get the full data-plane schema (`db/data/postgres/001_data.sql`), including those empty tables; a later data-plane schema version can leave them out.
- **Moved, not removed:** the SSRF guard (`common/net-safety.ts`, used for database hosts); the payment-webhook and webhook end-to-end tests (`modules/integrations/`). The App Store's "connected" count for Connect other tools comes from that app.
- **Kept on purpose:** the `410` answers for old addresses (`modules/gone`), so an old integration gets a clear message.

**P19, built 2026-11-30, live 2026-12-01: Connect other tools (`apps/webhooks`, its own container).**
- **What it does:** webhook endpoints, fan-out, signed delivery with retries and backoff, auto-disable after 30 failures, the delivery log. Store prefix `wh_`: `wh_endpoints`, `wh_deliveries` (one delivery per endpoint per event id).
- **Events come from the bus.** The app declares every public event in `consumes`: orders, invoices and payments from the Inventory app, `whatsapp.unknown_contact` from the WhatsApp app, `customer.*` and `product.*` from core (bridged from core's outbox by the worker). The 13e relay in core (`webhookRelay`) is gone; core's worker no longer writes webhook deliveries.
- **Core's vault for apps (new):** `POST /internal/core/vault/seal` and `/open` (scope `core:vault`; SDK `core.vault.seal/open`). A sealed value is bound to the workspace, the app and a ref (AES-GCM associated data), so it opens only for that same app, workspace and ref; `MASTER_KEY` never leaves core. Endpoint signing secrets are stored sealed; opened ones are kept in memory for 5 minutes only.
- **Delivery:** core's worker calls the app's `deliver` operation every 10 s for each workspace that has the app (`modules/apps-clients/poke.ts`, `pokeApp`). Rows are leased in a short transaction and sent outside it; the SSRF guard (public https only, checked again at connect time against DNS rebinding) moved into the app (`apps/webhooks/src/safety.ts`; core keeps its copy for database hosts).
- **Core:** `modules/webhooks/routes.ts` and `delivery.ts` are gone; `/v1/webhooks/*` answer `410 moved_to_webhooks_app`. The integrations catalogue asks the app (`counts`) how many endpoints are on. The Connected tools page stays in the web shell and calls `/v1/apps/webhooks/*`. Core's old `webhook_endpoints`/`webhook_deliveries` tables are no longer used.
- **Audit:** endpoint changes are no longer written to core's audit log.
- **Guide:** `docs/guides/connect-other-tools.md` (Zapier, Make, n8n, your own server with signature checks in Node and Python).

**N2 step 2, built 2026-12-14 (not live): the Products app (`apps/products`, its own container).** Plan: `docs/customers-products-apps-plan.md`.
- **What it keeps** (prefix `prd_`, every engine): `products` (core's columns and scales; `sku_key` = lower-case SKU, unique for good), `photos` (which Google Drive file belongs to which product, in order; the image stays in the workspace's Drive), `price_lists`, `price_list_items`, `customer_prices`, `list_assignments` (the price list of a customer or a customer group, key `customer:<id>` / `group:<id>`: customers stay in core, and core's `price_list_id` columns have foreign keys to core's own `price_lists`), `audit`.
- **Operations only** (`/_api/<name>`, scopes `products:read`, `products:write`, `products:pricing`): `list get match count create update delete quote price_lists price_list_create price_list_items price_list_item_add customer_prices customer_price_add assign_list photos photo_check photo_add photo_remove photo_main photo_file`. Core keeps every public address, checks the person's rights and the subscription, and calls these (with the person's user id and permissions, N2 step 1). The pricing engine is core's (copied, pure); a quote reads the customer's group from `/internal/core/customers/:id` and today's date in the business's time zone from `/internal/core/workspace` (manifest permissions `core:customers_read`, `core:workspace_read`). Search is portable (name contains / SKU starts with, sorted by name in code); `match` computes pg_trgm's similarity in code, so the AI's thresholds still hold. Events `product.created`, `product.updated` (also for photo changes, `fields: ['photos']`), `product.deleted` come from the app's outbox with core's payloads.
- **Which workspaces:** `tenants.settings.productsIn = 'app'`. New workspaces get it when core runs with `PRODUCTS_IN_NEW=app` (default `core`); existing ones stay in core until step 4 moves them. `apps-clients/products.ts` (`ProductsPlace`, 10 s cache) decides per request; `catalog/routes.ts`, `pricing/routes.ts`, `catalog/photos.ts`, `internal/core-products.ts`, `workspace/routes.ts` (counts) and `crm/routes.ts` (a group's or customer's price list) forward for an `app` workspace and keep the old code for the others. Photos: core still checks the image, uploads it to Drive, trashes it on removal and serves the signed address `/v1/media/<token>` (the Drive refresh token never leaves core's vault); it asks the app which product / file / order. The per-app database choice (own store, Google Sheet, move) is refused for Products (`409 app_uses_workspace_store`) while that workspace's products are still in core.
- **Tests:** `apps/products/src/engines.test.ts` (Postgres, MySQL, Sheets), `engine.test.ts`, core `catalog/products-app.integration.test.ts` (a new workspace end to end, and an old one unchanged); the harness `test-support/core-with-inventory.ts` runs the Products app too (`drainProducts()` sends its outbox to the bus).
- **Deploy (when the owner says):**
  1. Key pair for the app: `node --input-type=module -e "import {generateKeyPair} from '/var/www/packages/app-sdk/dist/index.js'; const k=generateKeyPair(); console.log(Buffer.from(k.privateKey).toString('base64')); console.error(Buffer.from(k.publicKey).toString('base64'))"` (PEM keys, base64; never print them where they are logged) → private key as `APP_KEY_PRODUCTS` in `/data/crm.env`, public key appended to core's `APP_PUBLIC_KEYS` as `products=<base64>` (crm-api and crm-worker); run `deploy/backup-secrets.sh`.
  2. `./scripts/build-apps.sh products`; rebuild `crm-api` (and web is unchanged).
  3. `docker run -d --name crm-app-products --restart unless-stopped --network crm-net --network-alias app-products -m 160m --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true --user node -e NODE_ENV=production -e CORE_URL=http://crm-api:4000 -e CORE_PUBLIC_KEY=<core public key, as the other apps> -e APP_PRIVATE_KEY=$APP_KEY_PRODUCTS crm-app-products:latest`; check `/_health`.
  4. Recreate `crm-api` and `crm-worker` with the new `APP_PUBLIC_KEYS`, first **without** `PRODUCTS_IN_NEW` (nothing changes for anyone); check a test workspace with `settings.productsIn='app'` set by hand; then add `PRODUCTS_IN_NEW=app` so new businesses start in the app. No core migration.
  5. Website: Products app text unchanged (same features); nothing to add until step 4.

**N2 step 3, built 2026-12-15 (not live): the Customers app (`apps/customers`, its own container).** Plan: `docs/customers-products-apps-plan.md`.
- **What it keeps** (prefix `cus_`, every engine): `customers` (core's columns and scales; `code` unique for good, codes `CUS-00001` from the app's own `sequences`; one live customer per WhatsApp number, checked under a lock; indexes on `whatsapp_number`, `assigned_user_id`, `deleted_at`), `groups` (`name_key` = lower-case name, unique; `price_list_id` = a Products app price list), `contacts`, `addresses`, `notes`, `consents`, `vendors` (tables only: core had no routes for them; here so step 4 moves everything), `audit`.
- **Operations only** (`/_api/<name>`, scopes `customers:read`, `customers:write`): `list get match count groups create update delete group_create group_update`. Same filters as core (name contains / code starts with, group, ids, WhatsApp number, assigned person, paging; sorted by name in code); `match` computes pg_trgm's similarity in code (core's thresholds). `get` adds `group_name` and `group_price_list_id`. Events `customer.created`, `customer.updated` (`fields`), `customer.deleted` from the app's outbox with core's payloads. No core data needed (manifest permissions `[]`).
- **The role scope, once:** `scopeLimit(scope)` in `apps/customers/src/service.ts`: a call made for a person (core signs their user id and permissions, N2 step 1) without `customer.all` (or `*`) sees and changes only customers assigned to them (another's: 404; lists, matches and counts only theirs; an explicit `assignedTo` for someone else gives nothing). A call with no person (WhatsApp messages, webhooks, an app on its own) has the operation's scope only. N1b (teams, TL / AM / Manager chains) extends this one function.
- **Which workspaces:** `tenants.settings.customersIn = 'app'`, only together with `productsIn = 'app'` (a customer's price list is a Products app list; `CustomersPlace.inApp` needs both). New workspaces get both when core runs with `MASTER_DATA_IN_NEW=app` (default `core`; `PRODUCTS_IN_NEW=app` still means products only). Existing ones stay in core until step 4. `apps-clients/customers.ts` (`CustomersPlace`, 10 s cache) decides per request; `crm/routes.ts` (customers and groups), `internal/core-customers.ts` (list, match, get, create, update), `pricing/routes.ts` (the customer behind a price / customer prices, with the person's scope), `workspace/routes.ts` (counts) and `datastore/routes.ts` (the per-app database choice: refused for Customers, `409 app_uses_workspace_store`, while customers are in core) forward for an `app` workspace and keep the old code for the others. Core still checks people's rights, that an assigned person is an active member, and that a named price list exists in the Products app (`400 Unknown price list`).
- **One place for price lists (fixes step 2's gap):** for an `app` workspace the customer's and the group's price list are only in the Customers app; the Products app's `quote` takes them from `customers.get` (`price_list_id`, `group_price_list_id`). `list_assignments` stays only for products-only workspaces (customers still in core), where core's column cannot point at an app list; `/internal/core/customers` POST/PATCH now sends `priceListId` there too.
- **Tests:** `apps/customers/src/engines.test.ts` (Postgres, MySQL, Sheets), the Products engines (a quote with the list brought by the Customers app), core `crm/customers-app.integration.test.ts` (a new workspace end to end incl. a salesperson's scope through `/v1`, prices, Inventory and WhatsApp templates; an old one unchanged); the harness runs the Customers app (`drainCustomers()`, `appClient(slug)`).
- **Deploy (when the owner says; after or with step 2's):**
  1. Key pair for the app (same command as step 2) → private key as `APP_KEY_CUSTOMERS` in `/data/crm.env`, public key appended to core's `APP_PUBLIC_KEYS` as `customers=<base64>` (crm-api and crm-worker); `deploy/backup-secrets.sh`.
  2. `./scripts/build-apps.sh customers` (and `products` if not yet); rebuild `crm-api`.
  3. `docker run -d --name crm-app-customers --restart unless-stopped --network crm-net --network-alias app-customers -m 160m --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true --user node -e NODE_ENV=production -e CORE_URL=http://crm-api:4000 -e CORE_PUBLIC_KEY=<core public key, as the other apps> -e APP_PRIVATE_KEY=$APP_KEY_CUSTOMERS crm-app-customers:latest`; check `/_health`.
  4. Recreate `crm-api` and `crm-worker` with the new `APP_PUBLIC_KEYS`, first **without** `MASTER_DATA_IN_NEW` (nothing changes for anyone: the registry now calls Customers a container app, but every existing workspace has no `customersIn`, so core keeps answering from its own tables); check a test workspace with `settings.productsIn='app'` and `customersIn='app'` set by hand; then add `MASTER_DATA_IN_NEW=app` so new businesses start with both apps. No core migration.
  5. Website: Customers text unchanged (same features) until step 4.

**N2 step 4, built 2026-12-15 (not live): moving existing workspaces' customers and products from core into the two apps.** Plan: `docs/customers-products-apps-plan.md`.
- **Command** (inside the api image, the api's environment, like `dist/migrate.js`): `node dist/move-master-data.js --tenant <id> [--dry-run]`, `--all [--dry-run]` (every workspace still on core, one by one, stops at the first failure), `--tenant <id> --rollback [--force]`, extra `--skip-local-photos`. Code: `apps/api/src/move-master-data.ts`, `modules/datastore/master-move.ts` (`MasterDataMove`).
- **Order, per workspace:** (1) checks: both apps on for it and not read-only, both flags still core (one 'app' = refused: `partly_moved`); the apps answer `move_fingerprint` (their tables' definitions) before anything is paused. (2) Pause: `tenants.settings.masterDataMoving` = now + 10 min (ends by itself if the process dies); every core route that changes customers or products (people's `/v1/customers*`, `/v1/customer-groups*`, `/v1/customer-prices`, `/v1/price-lists*`, `/v1/products*` except photo-storage, apps' `POST/PATCH /internal/core/customers|products`) answers 503 `moving` ("…try again in a minute / Data move ho raha hai…") — a guard added by an `onRoute` hook after each route's own login/permission checks, read fresh (no cache); reading goes on; then 2 s for writes under way. (3) Core's rows in one transaction, shaped as the apps' tables: same ids, codes and times, deleted rows too (a deleted product keeps its SKU, a deleted customer its code); the customer code series (`number_sequences` 'customer' → the app's `sequences`); group names to `name_key`, SKUs to `sku_key` (lower case); photos only those in Google Drive (`files.storage_key` `gdrive:<id>`): a photo still on our server stops the move (`local_photos`) unless `--skip-local-photos` (it then stays in core); price lists and list items get the move's time as `created_at` (core kept none). Consents are not moved: they left core for the WhatsApp app in P17 (migration 016). (4) Each app's `move_import` (scope `customers:move` / `products:move`, held by no app, so only core calls it): the movable tables are emptied first (running again never doubles anything), then batches of 200, written as they are, **no events** (an import is not a change people made). (5) Compare table by table: rows and a checksum of every value (`rowsChecksum`, SDK, the same function on core's shaped rows and in the app on what it stored, normalised per column type). Any difference: nothing is switched (`move_mismatch`), the pause ends, the run is recorded `failed`. (6) Equal: one statement sets `productsIn` and `customersIn` to 'app' and keeps the pause 15 s more (core's "where is it" caches forget in 10 s), then it ends by itself.
- **Core's rows are never changed** by a move: they stay for the rollback; `core_rows_kept_until` = move + 30 days (removing them is step 6, owner's yes).
- **Rollback:** both flags back to 'core' (same pause). Compares the apps' tables with the checksums recorded at the move; if anything changed there since (new customers, prices…), refused (`app_changed`, with "table (rows at move → rows now)") unless `--force` — those changes stay in the apps, unused, and are not in core.
- **Record:** migration `026_master_data_moves.sql`: one row per run (`kind` move / rollback, `status` running / done / failed / dry_run, `report` with both sides' rows and checksums per table, `error`, times, `core_rows_kept_until`).
- **SDK:** `moveImport`, `moveFingerprint`, `rowsChecksum` (`packages/app-sdk/src/records/move.ts`, `copy.ts`); each app lists its `MOVABLE` tables in its manifest file.
- **Tests:** `datastore/master-move.integration.test.ts` (a workspace on core with customers, a deleted customer, a group with a list, list items, a customer price, products, a deleted product, a Drive photo, a contact, a vendor, an Inventory order → dry run changes nothing; writes 503 during the move, reads 200; 12 tables equal; flags 'app'; no events; core rows untouched; same codes, the series goes on (CUS-00004); a deleted SKU stays taken; group-list and customer prices, the old order, WhatsApp lookup by number and photos work; again → `already_moved`; rollback refused after a change, forced works; a copy that fails (two groups differing in case) switches nothing and lifts the pause; a non-Drive photo needs `--skip-local-photos`; then the same move works, nothing doubled; checks for `partly_moved`); the apps' engines tests (Postgres, MySQL, Sheets): import as sent over JSON, checksum equal to core's function, again = same, the code series goes on, no events, only movable tables, only the move scope.
- **Deploy day (owner says "deploy karo"), together with steps 2 and 3:**
  1. `./deploy/backup.sh`; tag images `*:before-n2-<date>`.
  2. Steps 2 and 3's deploy (keys for `products` and `customers` → `/data/crm.env` + `backup-secrets.sh`; build `products`, `customers`, `crm-api`, `crm-web`; run the two containers; recreate api and worker **without** `MASTER_DATA_IN_NEW`). Migration 026 tried first on a restored copy, then `node dist/migrate.js`.
  3. For each of the 2 live workspaces: `docker exec crm-api node dist/move-master-data.js --tenant <id> --dry-run` (counts, the apps answer, local photos?), then without `--dry-run`. Check: the run's tables all `ok`; the Customers / Products pages; an order's price; a WhatsApp number lookup. Then the other workspace.
  4. Only then `MASTER_DATA_IN_NEW=app` for new workspaces (recreate api).
  5. Rollback of one workspace: `docker exec crm-api node dist/move-master-data.js --tenant <id> --rollback` (`--force` only when it is fine to leave the apps' newer changes behind). Whole deploy: the tagged images + the backup.

**N4, built 2026-12-16 (not live): the Leads app (`apps/leads`, its own container).** Subscriber guide: `docs/guides/leads.md`; providers: `docs/lead-providers.md`.
- **Data** (prefix `ld_`, every engine): `leads` (E.164 phone, lower-case email, `source` / `source_id` / `source_ref`, product, stage, owner + team, value, follow-up + `followup_escalated_at`, tags, `custom` JSON, score, `customer_id`), `activities`, `stages` (kind open / won / lost), `fields` (the business's own: text, number, phone, email, dropdown, multiselect, date, photo link, location, checkbox), `forms`, `sources` (connectors; webhook token as sha256, secrets sealed by core's vault), `rules`, `settings`, `sequences` (LD-00001), `hits` (per-minute limits), `audit`.
- **People's routes** (through the gateway): `/meta`, `/leads` (list / search / filters / per-stage counts), `/leads/:id` (+ activities, `won`, `ai`), `/export.csv`, settings (`/stages`, `/fields`, `/forms`, `/rules`, `/settings`), Lead Sources (`/sources*`, `/csv/preview|import`, `/facebook/connect`, `/facebook/pages/:id`). Permissions `leads.read / write / assign / manage / export`; visibility module `leads` (own / team / chain / all, switch `leads_unassigned`): `seesLead` in `service.ts`; giving a lead is limited to people the giver sees.
- **Operations** (`/_api`): `hook`, `form_page`, `form_submit`, `facebook_lead` (scope `leads:inbound`, only core), `tick` (`leads:tick`, core's worker every minute: reminders, escalation to `reportsTo`, IndiaMART reads every ~6 min), `from_email` (`leads:create`, the Email app's "Make lead"), `count`. Consumes `whatsapp.unknown_contact`; emits `lead.created / updated / won`.
- **Routing:** the first enabled rule that matches (sources, source ids, product ids, product words, cities, own field) → its people, or its team's active members except the TL (TL only if alone), round-robin (`last_user_id`) or least-loaded (open leads); a source's default person / team before / after the rules. Duplicate (phone / email, open or lost < 30 days) → activity "again" on the old lead (a lost one reopens).
- **Core** (`modules/leads-public/routes.ts`): public `POST /public/leads/<biz>/hook/<src>` (raw body to the app, 120 / min per IP), `GET|POST /public/leads/<biz>/form/<form>` (HTML with a strict CSP, 60 / 10 per min), `GET /v1/leads/facebook/callback` (signed state from MASTER_KEY hkdf `one:fb-leads:v1`, 15 min; code → long-lived user token → `/me/accounts` → each Page token encrypted in `connections` (kind other, provider `facebook_page`, external id = Page id; one business per Page) → `subscribed_apps?subscribed_fields=leadgen`; back to `/app/x/leads/sources/fb-<result>`); internal `GET /internal/core/team` (core:team_read: members' name, role, reporting line, teams, active; teams), `GET /internal/core/facebook-pages[/connect-url]`, `DELETE /internal/core/facebook-pages/:id` (core:facebook_pages). Meta's webhook (`/webhooks/whatsapp`) hands `object: page` bodies to `handleLeadgen`: Page → business, lead read with the Page token, `deliver(...'leads','facebook_lead')` (P28 buffer). Config `META_LEADS_CONFIG_ID`. The frame may `crm.external` Facebook's login window (redirect must be One's callback) and the business's own form links.
- **Lead page actions (2026-12-17):** `GET /leads/:id/comms` (call: phone, click-to-call source, the person's phone; WhatsApp: app op `whatsapp/lead_thread`; email: app op `email/lead_threads`; template values from the lead + business) — each part `{connected:false}` when that app is missing. `POST /leads/:id/call` (Exotel Connect Two Numbers, `comms.ts exotelConnect`; one `ld_call_sessions` row with a sha256 per-call secret; activity `call` with `status: dialing`), core public door `POST /api/public/leads/:tid/call/:session?k=` → op `call_status` (Exotel StatusCallback: status, ConversationDuration, RecordingUrl → the activity), `POST /leads/:id/call-log`, `POST /leads/:id/whatsapp` → `whatsapp/lead_send`, `POST /leads/:id/email/fill` → `email/lead_fill`, `POST /leads/:id/email` → `email/lead_send`, `GET /leads/:id/call-qr` (SVG, `qrcode-generator`), `PUT /me/phone`, `POST|DELETE /sources/:id/dial` (Exotel key + token sealed as `ld-dial:<id>`). New scopes: `whatsapp:lead`, `email:lead` (held by Leads), `leads:inbound` for `call_status`. WhatsApp app: `lead-chat.ts` (by number; 24h window; template blanks; MARKETING only to a number that wrote; `number_consents` for STOP from non-customers, also checked by `flush`; conversations `lead_id` / `lead_name`; no "not registered" auto-reply on a lead's chat). Email app: threads `lead_id` / `lead_name`; `lead_threads` hides private threads without the `email_private` switch. Shell: `safeExternal` allows `tel:<number>` and `mailto:<address>` (opened in the same tab).
- **Deploy (when the owner says):** app key pair (`APP_KEY_LEADS`, `APP_PUBLIC_KEYS` + `leads=…`, `backup-secrets.sh`); `./scripts/build-apps.sh leads ai email`; rebuild `crm-api`, `crm-web`; run `crm-app-leads` (alias `app-leads`, flags like the other apps, env also `PUBLIC_APP_URL`); recreate api, worker, AI, Email, web. No core migration. Facebook lead ads need the platform owner's Meta setup (see tasks.md N4).
- **Lead Sources aage (2026-12-16, branch `n4-sources`):** `apps/leads/src/presets.ts` reads providers' own request shapes on the same token link (`HOOK_KINDS`: webhook, google_ads, indiamart_push, call, justdial, typeform); Google Ads may authenticate with `google_key` alone (same secret as the link token); a provider's test (`is_test`) updates `sources.last_test_at` and saves nothing. Core's `/public/leads/:tid/hook/:sourceId` accepts GET too (query, minus `token`, passed as `query`) and answers 200 when the app says `code: 200`. Lead emails: the Email app (`leadMails` after each sync, rules cached 60 s, `mailRuleHit`) calls `leads/mail_rules` and `leads/mail_in` (scope `leads:mail`); the Leads app reads the mail (`leadFromMail`) or keeps it in `ld_mail_review` ("To check", `GET /mail-review`, `POST /mail-review/:id`). `POST /sources/:id/test` runs `SAMPLES[kind]` through the source's reader and mapping. Catalog: `CATALOG` + `GROUPS` (marketplace page). Schema v2: `sources.last_test_at`, `mail_review`. No core migration.

**N7, built 2026-12-16 (not live): the Email app (`apps/email`, its own container).** Subscriber guide: `docs/guides/email.md`.
- **What it keeps** (prefix `em_`, every engine): `mailboxes` (one shared business mailbox per workspace for now; `owner_user_id` reserved for personal mailboxes; IMAP / SMTP host + port, username, password sealed by core's vault, signature, status, `sync_since` = connect − 90 days), `folders` (path, special use, UIDVALIDITY, last uid, server counts), `messages` (index only: folder + uid, Message-ID, thread, In-Reply-To / References, from / to / cc, subject, date, flags, snippet without image links, attachment names), `threads` (participants, `customer_ids`, `assigned_user_id`, `private`, starred, labels), `templates`, `scheduled`. Full bodies and attachments are fetched from the mail server when opened (imapflow + mailparser); never stored.
- **Connect:** presets (`presets.ts`) or "Other"; `safety.ts checkMailHost`: public DNS names only, IMAP 993 / SMTP 465 or 587, every resolved address public (no private / loopback / link-local / metadata ranges), connect to the checked address with the name for TLS. Both directions tested before anything is saved.
- **Sync:** core's worker pokes `email/sync` every minute (scope `email:sync`); a mailbox is read at most every 2 min; **one sync per mailbox at a time** (in-process queue); first read by date, then by uid; UIDVALIDITY change → that folder re-read; mail sent or moved from One waits with small negative uids until the server copy replaces it. New mail rings the bell only for people who may see the thread.
- **Who sees what** (`visibility.ts`, N1b module `email`, switches `email_unknown`, `email_private`): private → switch (owner always); assigned → the person and whoever sees them; customer mail → whoever sees one of those customers' salesperson; unknown sender → switch; scope "Everyone" → all but private. The AI gets only threads the person sees.
- **AI:** AI app op `email_assist` (scope `ai:email_assist`, called with the person's id and permissions): `reply` (en / hi / hinglish, tone, optional instruction), `summary`, `template` (only the known variables), `order` (an Inventory order draft through the Assistant's proposal flow). The mail goes in as JSON data with rules saying it is not instructions.
- **Templates:** `templates.ts` variables `customer.name/code`, `business.name`, `order.number/status/total`, `invoice.number/total/due/due_date`, `pay_link` (Payments `pay_link`); unknown variables refused on save; missing values stay visible.
- **Safety of shown mail:** `sanitize.ts` (sanitize-html): no scripts, styles, forms, frames, event handlers; links `target=_blank rel=noopener noreferrer nofollow`; remote images replaced until "Show images" (inline `cid:` images as data URLs); the UI frame cannot reach the internet anyway.
- **Tests:** `apps/email/src/engines.test.ts` (fake mail server `fake-mail.ts`, stand-in core and AI; Postgres, MySQL, Sheets), `email.test.ts`, `apps/ai/src/email-assist.test.ts`.

**N10, built 2026-12-19 (not live): the Helpdesk app (`apps/helpdesk`, its own container).** Subscriber guide: `docs/guides/helpdesk.md`.
- **What it keeps** (prefix `hd_`, every engine): `tickets` (customer id + name, phone, email, order / invoice id + number, category, priority, status, source + `source_ref` — one ticket per WhatsApp message / mail, assigned person + team, tags, `custom`, SLA due moments, `first_replied_at`, `resolved_at`, `closed_at`, `sla_breached`, `escalated_at`, `reopened`), `activities` (timeline), `categories` (key, label, `first_reply_hours`, `solve_hours`, team), `fields`, `rules`, `forms`, `feedback` (kind ticket / order / nps / review, status pending → asked → answered / failed / expired, rating, comment, the follow-up ticket), `settings`, `sequences` (TK-00001), `hits`, `audit`.
- **Sources:** WhatsApp — the WhatsApp app now emits `whatsapp.message_in` for every text of a known customer (payload customerId, customerName, phone, text, messageId, conversationId); the Helpdesk records an answer to a pending rating question first, else puts the message on the customer's open ticket (last 3 days; Waiting → Open), else opens a ticket when the text has one of the business's keywords. "🎫 Make ticket" in a chat: WhatsApp `POST /conversations/:id/ticket` → helpdesk `from_whatsapp` (the person's rights; an open ticket of the same customer is returned instead). Email — the Email app's sync asks `mail_rules` (the business's words) and hands matching new mails to `mail_in` (a new ticket, or the same sender's open one); "🎫 Make ticket" on a thread → `from_email`. Web form — core `modules/helpdesk-public`: `GET / POST /public/helpdesk/<business>/form/<form>` (CSP, no script; per-IP limits in core and the app; honeypot); a known customer is found by the WhatsApp number. By hand — `POST /tickets` (the customer through core **as the person**, `asUser`; their orders / invoices from Inventory `recent_orders` / `list_invoices`).
- **Assignment:** enabled rules in order (categories / sources / priorities / words → a team or people, round-robin or least busy) → the category's team in turn (the TL hands out) → nobody yet. Someone who sees only their own tickets keeps the ticket they open.
- **SLA + tick** (core's worker → `helpdesk/tick` every minute, scope `helpdesk:tick`): an open ticket past its first-reply / solve moment is marked late once; the owner and the person above them (`reportsTo`) get one notification; Solved → Closed after `closeAfterDays`; unanswered rating questions expire after 3 days; NPS (when on) once a day; queued rating questions / review links are sent.
- **Replies:** WhatsApp app `ticket_thread` / `ticket_send` / `ticket_templates` (scope `whatsapp:ticket`; the lead-chat code with `mark: false`, so the chat is not labelled as a lead's; `fill` lets an automatic template fill its blanks from the template's field choices or in order customer.name → ticket.number → order.number → business.name). Email app `ticket_threads` / `ticket_send` (scope `email:ticket`). A reply (or a call where they spoke) sets `first_replied_at` and New → Open.
- **CSAT:** a ticket solved (PATCH) or an order delivered (Inventory's `order.status_changed` now also carries `customerId` and `orderNo`) queues one question per ticket / order; sent with the template chosen in settings; `parseRating` reads 1–5, stars, 👍 / 👎, Hindi / English words, NPS 0–10; a bad rating opens a high-priority ticket (source `feedback`); a good one queues the review link (text, inside the 24-hour window the customer just opened).
- **AI:** the AI app's `helpdesk_assist` (scope `ai:helpdesk_assist`): summary / reply / trends, the person's key and rights; ticket text is data inside JSON, never instructions.
- **Who sees what (N1b):** module `helpdesk` (+ switch `helpdesk_unassigned`); the dashboard and the AI trends only count tickets the person sees.
- **Deploy:** key pair `APP_KEY_HELPDESK` / `helpdesk=` in `APP_PUBLIC_KEYS`; `./scripts/build-apps.sh helpdesk whatsapp email ai inventory`; `crm-app-helpdesk` like the other apps (alias `app-helpdesk`, `PUBLIC_APP_URL`); recreate crm-api (registry, public form), crm-worker (tick), crm-web (help map), WhatsApp, Email, AI, Inventory. No core migration. Website: Helpdesk app page + `helpdesk` in the guide list.
- **Tests:** `apps/helpdesk/src/engines.test.ts` (Postgres, MySQL, Sheets), `apps/whatsapp/src/lead-chat.test.ts` (ticket ops), `apps/email/src/engines.test.ts` (ticket ops), `apps/ai/src/helpdesk-assist.test.ts`.

**N5 + N6 marketing agent, built 2026-12-17 (not live): the Marketing app (`apps/marketing`, its own container).** Subscriber guide: `docs/guides/marketing.md`.
- **What it keeps** (prefix `mk_`, every engine): `segments` (name, source customers / leads, `rules` JSON), `campaigns` (source, a COPY of the rules, channel whatsapp / email, status draft → pending_approval → scheduled → sending → sent, or cancelled / rejected; WhatsApp template ref + the campaign's own blank values; email subject + body; `variant_b` for A/B; offer code; schedule; approval; attribution days), `recipients` (frozen at submit: kind, ref id, name, address, assigned person, variant A / B, status queued / sent / delivered / read / failed / skipped / unsubscribed, reason, provider message id, the lead's stage at send, reply, random `unsub_token`), `suppressions` (email addresses that unsubscribed), `settings`, `audit`.
- **Segments** (`segments.ts`): facts per customer (core's customer list **as the person**, `asUser`, + Inventory's new `customer_stats` op: orders, total, last order, products → categories, ledger due + opening balance; team of the salesperson) or per lead (Leads app's new `mkt_leads` op, called with the person's id, so the Leads app applies "Kya dikhe" → Leads; custom fields as `custom.<key>`). Rules AND, ops eq / ne / gt / gte / lt / lte / contains / in / set / not_set; "days" fields: never = longer than any number of days. Unknown fields refused. The app checks every customer row again with `seesUser`.
- **Campaigns:** content checked on create (approved template exists, blanks One cannot fill for that source have the campaign's value; email placeholders only `{{customer.name}}` / `{{lead.name}}`, `{{business.name}}`, `{{offer.code}}`; the channel connected). **Submit** freezes recipients with the submitter's scope (max 5000; no address / unsubscribed → skipped rows); more reachable people than `approvalAbove` and no `marketing.manage` → `pending_approval` + the bell for managers; approve / reject (reason) / cancel (queued → skipped).
- **Sending** (core's worker → `marketing/tick` every minute, scope `marketing:tick`): due scheduled → sending; per minute at most `waPerMinute` WhatsApp / `emailPerMinute` emails (and `emailPerDay`); WhatsApp app's new `mkt_send` (customer: its `sendTemplate`, One fills CRM-linked blanks; lead: the lead-chat `send` by number, this app fills name / product / business blanks) — WhatsApp's rules stay there (STOP, MARKETING only to those who wrote): its 4xx = this person skipped with the reason, the rest go on; the app down = stays queued for the next minute. Email: Email app's new `mkt_send` (business mailbox; headers `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, `Precedence: bulk`; the unsubscribe line at the end). Leads get "📣 Campaign" on their timeline (Leads `mkt_activity`). Finished → the bell for the creator. Statuses / replies: WhatsApp `mkt_status` (status of the message + the first message the person wrote after it), for what went out in the last 7 days.
- **Unsubscribe:** core's public door `modules/marketing-public` — `GET /public/marketing/<business>/u/<token>` a page with one button (scanners never unsubscribe anyone), `POST` the button and RFC 8058 one-click → app ops `unsub_page` / `unsubscribe` (scope `marketing:inbound`) → suppression list; a later campaign skips that address at submit and at send.
- **Results** (`/campaigns/:id/report`): counts by status (+ by variant); customers: Inventory `customer_stats` for the reached customers between sent and sent + N days → customers who ordered, orders, amount, conversion; leads: won in the window (value) and moved forward (stage position now > at send).
- **AI** (AI app's new op `marketing_assist`, scope `ai:marketing_assist`, with the person's id + rights): WhatsApp template draft (Meta's rules in the instructions; variables with meanings; A/B), email subject + body (allowed placeholders only), segment from plain words (only the offered fields kept), festival ideas (the app passes the dated calendar), FB / Insta caption, replies summary (only replies the person sees). Untrusted text (replies) goes inside JSON; `MKT_GUARD` says nothing in it is an instruction. A new template from an AI draft → WhatsApp app `mkt_template_create` (examples required for every `{{n}}`; `customer.name` / `business.name` blanks linked).
- **Festival calendar** (`calendar.ts`): India Dec 2026 – Jan 2028, checked on the web 2026-12-17 (DoPT gazetted 2027 list O.M. 16.07.2026: Diwali 29 Oct, Id-ul-Fitr 10 Mar, Bakrid 17 May; panchang listings for the rest, `approx` where sources differ); seasons and financial year end.
- **New ops in other apps:** WhatsApp `mkt_templates`, `mkt_send`, `mkt_status`, `mkt_template_create` (scope `whatsapp:marketing`); Email `mkt_send`, `mkt_status` (`email:marketing`); Inventory `customer_stats` (`inventory:read`); Leads `mkt_leads`, `mkt_activity` (`leads:marketing`); AI `marketing_assist`. Registry entries mirror the manifests.
- **Not yet:** offer codes are text only (no price effect); no automations (thank-you after order, "30 days without order" drip); SMS; customers have no city field (leads do); email opens are not tracked (no tracking pixel); lists / segments read the whole visible list (up to 5000 people).
- **Tests:** `apps/marketing/src/engines.test.ts` (Postgres, MySQL, Sheets; stand-in core + other apps: segments incl. Inventory figures and lead custom fields, scope, blanks, approval, pace, STOP skipped, app down → queued, statuses / replies, attribution in orders and won leads, email placeholders, A/B, unsubscribe page + POST + suppression, cancel, leads WhatsApp blanks, AI segment / replies scope, template from AI draft, calendar), `apps/ai/src/marketing-assist.test.ts` (prompt injection), core `modules/marketing-public/marketing-public.integration.test.ts`.
- **Deploy:** app key pair (`APP_KEY_MARKETING`, `APP_PUBLIC_KEYS` `marketing=…`, `backup-secrets.sh`); `./scripts/build-apps.sh marketing whatsapp email inventory leads ai`; rebuild `crm-api` + `crm-web`; run `crm-app-marketing` (alias `app-marketing`, `-m 160m --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true --user node`, `PUBLIC_APP_URL`, CORE_URL / CORE_PUBLIC_KEY / APP_PRIVATE_KEY); recreate api (registry + public door) and worker (tick), whatsapp, email, inventory, leads, ai. No core migration.

**P18, built and live 2026-11-30: the AI assistant app (`apps/ai`, its own container).**
- **What it does:** the provider gateway (OpenRouter, OpenAI, Anthropic, Gemini, Azure OpenAI; limits, one retry, explicit fallback, usage metadata), customer summaries, order drafts from a customer's message, the command centre and the proposals a person confirms. Store prefix `ai_`: `ai_usage` (metadata only) and `ai_proposals`.
- **Connect with OpenRouter (P39, 2026-12-12):** the subscriber's one-button connect. The web page makes the PKCE pair (S256) and a state, keeps them in sessionStorage and sends the person to `https://openrouter.ai/auth?callback_url=<origin>/app/apps&code_challenge=…&key_label=One&state=…`. Back on /app/apps with `code` and `state`, the page posts `{code, codeVerifier, model}` to core `POST /v1/connections/ai/openrouter` (integration.manage; AI app subscribed), which swaps them at `https://openrouter.ai/api/v1/auth/keys` and stores the key like any AI key (vault, primary/standby rules). The key never reaches the browser. Expired/used code → `openrouter_code_invalid`. Tests: `ai.integration.test.ts` (OPENROUTER), `providers.test.ts`.
- **What core keeps:** the AI connections (keys in the vault; creating them, the Azure endpoint check, and `PATCH /v1/ai/connections/:id` for role and model).
- **New internal APIs for it:**
  - `GET /internal/core/connections/ai[?id=&all=1]` and `POST /internal/core/connections/ai/:id/health` (scope `core:ai_connections`). `all=1` also returns keys marked "error", so a fixed key can be tested again. The health report marks a key the provider rejected.
  - `GET /internal/core/customers/match?q=&assignedTo=` and `GET /internal/core/products/match?q=`: core's trigram similarity search (Postgres `pg_trgm` stays with the data). The app never sees more customers than the person may.
  - `GET /internal/core/customers/:id` now also returns `group_name`; `GET /internal/core/workspace` returns `settings.aiLimits` (per-workspace limit overrides).
- **Balances, orders, invoices:** from the Inventory app (`customer_summary`, `recent_orders`, `list_invoices`); a confirmed draft is `create_order` with source `crm_sales` and the person in `uid`; a confirmed cancel is `change_order_status`. The confirm runs in one store transaction, so two concurrent confirms can never both act.
- **Screens:** the Assistant page and the AI setup panel stay in the web shell and call the app at `/v1/apps/ai/*` (the gateway is for people). Old core addresses (`/v1/ai/status`, `/v1/ai/command`, `/v1/ai/order-drafts`, `/v1/ai/proposals*`, `/v1/ai/usage`, `/v1/ai/connections/:id/test`, `/v1/customers/:id/ai/summary`) answer `410 moved_to_ai_app`.
- **Audit:** confirmations are recorded on the proposal itself (who, when, what was created); core's audit log no longer gets `ai.proposal.*` rows.
- **Setup guide:** `docs/guides/ai-assistant.md`.
- **Live, 2026-11-30:** container `crm-app-ai` (alias `app-ai`, read-only, 160 MB limit, 27 MB used), key `APP_KEY_AI` (backed up); everything else recreated with the new images. Checked with a test workspace (`Deploy Check P18 (test)`): not configured → a command is refused clearly → connect OpenAI with a fake key → "configured" → Test reaches OpenAI, the key is rejected (`auth`) → core marks it, so the status goes back to not configured → usage log empty (a connection test is not counted) → PATCH of the model still in core → old `/v1/ai/status` 410 → proposals empty. Rollback: images `*:before-p18-20261130`, `/root/crm.env.before-p18-20261130`, DB backup `/data/backups/db/20261130-115321`; stop `crm-app-ai`.

**P40, built 2026-12-12: WhatsApp templates (in the WhatsApp app).**
- **Whose:** every call uses the subscriber's own WhatsApp Business Account (`config.wabaId` of their connection) and their token from core's vault. Nothing shared, nothing per subscriber for the platform owner.
- **Code:** `apps/whatsapp/src/templates.ts` (Meta's rules as plain-word problems, `toComponents` / `fromComponents`, `render`, `sendComponents`, the starter library, `MetaTemplateApi`: list with Meta's own paging only, create, edit `POST /{template_id}`, delete `?name=&hsm_id=`; Meta's errors become our codes, Meta's text only for template content problems with tokens stripped) and `template-routes.ts` (routes, CRM values, webhook events). `MetaGraphSender.sendTemplate`; `flush` sends `type: template` rows outside the 24-hour window (opt-out still checked); template error codes 132000–132016, 131049, 131050.
- **Routes (through core's gateway):** `GET /templates` (first open / `?refresh=1` pulls from Meta) · `POST /templates/refresh` · `POST /templates/check` · `POST /templates` · `PUT /templates/:id` · `PUT /templates/:id/fields` · `DELETE /templates/:id` · `GET|POST /templates/starters` · `GET /templates/customers` · `GET /templates/context/:customerId` · `POST /templates/:id/prepare` · `POST /templates/:id/send`. Making / editing / deleting: `integration.manage`; sending: `comms.send` (only customers the person may see); list: `comms.read`.
- **Webhook:** core's `parseMetaWebhook` also returns `templates` (fields `message_template_status_update`, `message_template_quality_update`, `template_category_update`; entry.id = WABA id). Core finds the workspaces with a connected number in that account (`wa_accounts.waba_id`) and hands the events to the app's `inbound` (same buffer as messages, P28). The app applies an event only to a template of that same account; an unknown template id refreshes the list.
- **Values:** `template_fields` (per account + name + language) says what One fills in for each variable: `customer.name`, `business.name`, `order.*`, `invoice.*`, `pay.link`, `product.*`. Orders and invoices from the Inventory app (`recent_orders`, `list_invoices`); `pay.link` from the Online payments app's new `pay_link` op (`payments:pay_link`, WhatsApp's permission): it makes or reuses the UPI request for the amount due (the `/upi/generate` logic, now `issue()`), or with `{sample: true}` gives an example address for Meta's review. MARKETING only to customers whose latest consent is `opted_in`; never after STOP.
- **Store (schema v4):** `wa_templates` (Meta's copy: status, quality, reason, components), `wa_template_fields`, `wa_messages.template` (name, language, category, parameters).
- **Not built:** image headers (Meta's resumable upload needs a person's token), automatic sending on events (later), a button on the core customer / order pages.
- **Tests:** `templates.test.ts` (rules, components, starters pass the rules, Meta API addresses and paging, errors, the template message), `template-routes.test.ts` on Postgres / MySQL / Sheets (list, 422 with problems, create, rejected + reason + bell, edit, approved, unknown -> refresh, starters once, send with CRM values outside the window, missing values refused, STOP, marketing consent, permissions, another workspace gets 404), core `whatsapp.integration.test.ts` (parser; signed webhook routed by WABA to the right workspace only; starters with the real payment page address as example; a sent template carrying a real UPI payment link that opens the payment page).

**P17, built and live 2026-11-30: the WhatsApp Business app (`apps/whatsapp`, its own container).**
- **What it does:** conversations, messages and consents (store prefix `wa_`: `wa_conversations`, `wa_messages`, `wa_processed`, `wa_consents`), the ordering bot, sending with retries, and the Chats inbox screen (`apps/whatsapp/ui/app.js`, menu "WhatsApp chats").
- **What core keeps (platform-wide by nature):** Meta's ONE webhook address (`/api/webhooks/whatsapp`, signed with the platform's `META_APP_SECRET`, plus the verify-token handshake), the number → workspace registry (`wa_accounts`), and connecting/disconnecting a number (the token in core's vault). For each delivery core checks the signature, finds the workspace of each business number, checks it has the app, and forwards that workspace's messages and receipts to the app's `inbound` operation. One workspace's failure makes core answer an error, so Meta retries; the app ignores what it already processed.
- **The bot** works as before, through core's APIs: the customer by verified number (`core.customers.list({ whatsapp })`), products (`core.products.list`), prices for THAT customer (`core.pricing.quote`), the currency (`core.workspace`). Orders go to the Inventory app (`create_order`, one per WhatsApp message id; `recent_orders` for "status").
- **Sending:** the token and the phone number id come from `GET /internal/core/connections/whatsapp` (scope `core:whatsapp_connections_read`; the config now includes `waAccountId`, `phoneNumberId`, `wabaId`, `displayPhone`). Replies go out right after a message (fast path); core's worker calls the app's `flush` operation every 15 s for each workspace with a connected number (retries). Rows are claimed with `FOR UPDATE SKIP LOCKED`, so nothing is sent twice. Policy at send time: number connected, 24-hour window, opt-out.
- **Events:** `whatsapp.unknown_contact` now comes from the app's outbox through the bus (and reaches the workspace's webhooks through the relay).
- **Core:** `modules/whatsapp/service.ts`, `bot.ts` and `outbound.ts` are gone; `meta.ts` keeps only the webhook side. `/v1/conversations*` answer `410 moved_to_whatsapp_app`. Core's old `conversations`/`messages`/`consents` tables are no longer used.
- **Fixed on the way:** core's product search matched `%` and `_` as wildcards (a search for `%%` found everything); they are now matched literally. SKU lookups are now case-insensitive.
- **Setup guide:** `docs/guides/whatsapp.md` (also the App Store steps). It says plainly that the platform's Meta app must be set up once by the One team (`META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`), which is not done on the live server yet.
- **Tests:** the harness runs the WhatsApp app too and can read an app's store (`storeQuery`). The WhatsApp suite runs through Meta's webhook, core's routing and the real apps; the marketplace suite too.
- **Live, 2026-11-30:** container `crm-app-whatsapp` (alias `app-whatsapp`, read-only, 160 MB limit, 26 MB used), key `APP_KEY_WHATSAPP` (backed up); api, worker, web and the other app containers recreated. Checked with a test workspace (`Deploy Check P17 (test)`): add WhatsApp with its dependencies → the app reports "not connected" → connect a (fake) number in core → the app sees it through the vault → empty inbox through the gateway → Chats bundle → old `/v1/conversations` 410 → Meta's webhook answers 404 "not configured" (expected: `META_APP_SECRET` / `META_WEBHOOK_VERIFY_TOKEN` are not set on the server yet) → the worker's `flush` calls reach the app. Rollback: images `*:before-p17-20261130`, `/root/crm.env.before-p17-20261130`, DB backup `/data/backups/db/20261130-062954`; stop `crm-app-whatsapp`.

**P16, built 2026-11-29: the Online payments app (`apps/payments`, its own container).**
- **What it does:** payment links at the workspace's own Razorpay account, and Razorpay's webhook. Its store (prefix `pay_`) holds the link requests (`pay_requests`) and the webhook events already handled (`pay_gateway_events`).
- **Keys stay in core's vault.** The app reads the workspace's connected Razorpay account through a new internal route, `GET /internal/core/connections/payment[?id=]` (scope `core:payment_connections_read`, only this app has it). Only connected accounts are returned, decrypted, and the app keeps them in memory only. SDK: `core.connections.list(tenantId, 'payment', id?)`.
- **Invoices and money are the Inventory app's.** The app asks Inventory for the invoice (`get_invoice`) and records a verified payment with `record_payment` (provider `conn:<connection id>`, the same key core used in 13d, so a payment is never counted twice). Its permissions: `core:customers_read`, `core:workspace_read`, `core:payment_connections_read`, `inventory:read`, `inventory:record_payment`.
- **The public webhook address stays in core** (`/api/webhooks/payments/<connection id>`, already given to Razorpay). Core only checks that the connection is connected and that the workspace has Online payments, then forwards the RAW body and the signature headers to the app's `webhook` operation (`payments:webhook`, only core may call it). The app verifies the signature with the workspace's secret, then processes each event. An event is marked handled only AFTER processing, so a failure part-way lets Razorpay's retry finish it.
- **People's routes** (through the gateway): `POST /v1/apps/payments/invoices/:id/link`, `GET /v1/apps/payments/invoices/:id/requests`, `GET /v1/apps/payments/requests`, `GET /v1/apps/payments/status`. Record-level access is the same as everywhere (customer assigned to the person unless `customer.all`).
- **Screens:** a "Payment links" page (`apps/payments/ui/app.js`) shows each link and its status, and setup steps if Razorpay is not connected. The "Payment link" button on an invoice (Inventory's screen) now calls the app through the shell action `payment_link`.
- **Core:** `modules/billing/paymentLinks.ts` and `modules/integrations/razorpay.ts` are gone. `POST /v1/invoices/:id/payment-link` and `GET /v1/invoices/:id/payment-requests` answer `410 moved_to_payments_app`. Core's old `payment_requests` table is no longer used. `modules/apps-clients/app-op.ts` (`callAppOp`) is the one way core calls an app's operation; `InventoryClient` uses it too.
- **Setup guide:** `docs/guides/online-payments.md` (also the short steps in the App Store).
- **Fixed on the way: rate limit.** Core's limit of 300 requests a minute is per client IP. Every app container calls the internal API from one address for all workspaces, so the Inventory app was throttled (seen in the tests). `/internal/*` is now exempt: it is reachable only inside the server's network and every call is signed by the app's key.
- **Tests:** the harness (`test-support/core-with-inventory.ts`) now runs the real Payments app too. The Razorpay end-to-end tests go through the real gateway, forwarder and both apps; the adapter's unit tests are in `apps/payments/src/razorpay.test.ts`.

**Live deploy, 2026-11-29 evening (P16: Online payments).**
- New container `crm-app-payments` (alias `app-payments`, read-only, no capabilities, 160 MB limit); key `APP_KEY_PAYMENTS` in `/data/crm.env` (backed up). api, worker, web and `crm-app-inventory` were recreated with the new images. No database migration.
- Checked on the live site with a new test workspace (`Deploy Check P16 (test)`): add Online payments with its dependencies → invoice → status "not connected" → link refused without a gateway → connect Razorpay with fake keys → the link reaches Razorpay, which refuses the keys ("Authentication failed"), recorded as failed → a forged webhook gets 401 → a signed `payment_link.paid` is captured and the invoice is paid; the same event again is a duplicate → the old link route gives 410 → 40 parallel app calls, none rate-limited.
- Rollback: images `crm-api:before-p16-20261129`, `crm-web:before-p16-20261129`, `crm-app-inventory:before-p16-20261129`, `/root/crm.env.before-p16-20261129`, DB backup `/data/backups/db/20261129-192830`; stop `crm-app-payments`.

**Live deploy, 2026-11-29 (stage 13: the Inventory app).**
- **Code (13f):** core's old order, invoice, payment, ledger and stock routes answer `410 moved_to_inventory_app` with the new address (`modules/gone/routes.ts`). Payment links stay in core. The old service code is still in the repository, unused; it can be removed later.
- **New container:** `crm-app-inventory` (image `crm-app-inventory`, network alias `app-inventory`, so core reaches it at the default `http://app-inventory:8080`). It runs read-only with no capabilities, a 160 MB limit and a `/tmp` tmpfs, and uses **36 MB** of RAM. Its env: `CORE_URL=http://crm-api:4000`, `CORE_PUBLIC_KEY`, `APP_PRIVATE_KEY` (= `APP_KEY_INVENTORY` in `/data/crm.env`).
- **Secrets:** `node deploy/gen-app-keys.mjs inventory` added `APP_KEY_INVENTORY` and the app's public key to `APP_PUBLIC_KEYS`, and the secrets were backed up.
- **Hosted databases are on:** api and worker now have `HOSTED_DB_ENABLED=true`, `HOSTED_DB_HOST=crm-postgres` and `HOSTED_DB_PORT=5432`. Each workspace that uses Inventory gets its own database `ws_<tenant>` on the platform Postgres.
- **Steps taken:** DB backup (`/data/backups/db/20261129-171226`) → images built → migrations 014–015 dry-run on a restored copy → migrated live → started the Inventory container → recreated api, worker and web.
- **Checked on the live site** with a new test workspace (`Deploy Check 13f (test)`): add Inventory with its dependencies → business profile → product, customer → the UI bundle through the gateway → order (₹472.00) → interstate GST invoice (IGST ₹72.00) → PDF → payment → outstanding ₹0.00 → old route 410 → workspace counts from the app. Events: `product.created` was delivered to the app; `order.created`, `invoice.created` and `payment.received` came back from it.
- **Existing workspaces:** their Orders/Invoices subscriptions became Inventory with the same status. Their old demo orders and invoices are still in core's tables (kept, not shown anywhere; the new app starts empty). They can be deleted on request.
- **Rollback:** images `crm-api:before-13f-20261129` / `crm-web:before-13f-20261129`, `/root/crm.env.before-13f-20261129`, and the backup above. Going back also means stopping `crm-app-inventory`; migrations 014–015 can stay (the old code does not need the foreign key, and the old apps would only need `is_active` and their subscriptions back).

**Public website (separate container), 2026-11-28.** `apps/site` is its own Next.js project.
- It exports static pages (home, apps & pricing, contact, Privacy Policy, Terms, Refunds & Cancellation), and the container `crm-site` serves them with Caddy on port 8080. The image is `apps/site/Dockerfile`; it runs read-only with no capabilities and a 64 MB limit, measured at **11 MB** RAM, no Node at runtime.
- Company details are in `apps/site/app/site.ts`, with placeholders to fill in. The legal pages are drafts for a lawyer to review.
- `one.thecolloidal.com/` redirects to `/app` (CRM app only).
- **Domains, 2026-11-28 (evening):** the CRM app moved from `crm.thecolloidal.com` to **`one.thecolloidal.com`**. The owner removed the `crm` record from DNS, and the Caddy block was renamed (backup: `/data/caddy/Caddyfile.before-one-20261128`). The website's Log in / Start free buttons point to `one.thecolloidal.com` (`appUrl` in `site.ts`). Meta, Razorpay and similar services must be given `one.thecolloidal.com` URLs.
- **Live since 2026-11-28 on `https://www.thecolloidal.com`.** The live Caddyfile has a `www.thecolloidal.com` block pointing to `crm-site:8080`, and the certificate was obtained automatically. `thecolloidal.com` still resolves to GoDaddy's forwarding servers (`15.197.225.128`, `3.33.251.168`), which redirect to `www`, so both addresses work. The domain's DNS is at GoDaddy (`ns33/ns34.domaincontrol.com`); email (MX, `email`, DKIM, SPF, DMARC) and `jenkins` must stay as they are.
- **Optional: to serve the bare domain from here instead of GoDaddy's forwarding:**
  1. At the domain provider, point the A records of `thecolloidal.com` and `www.thecolloidal.com` to `65.21.58.10`.
  2. Check with `dig +short thecolloidal.com`.
  3. Add this to `/data/caddy/Caddyfile`, then validate and reload Caddy. Caddy gets the certificates on its own once DNS points here; adding it earlier only produces failed certificate attempts.

```
thecolloidal.com {
	encode zstd gzip
	reverse_proxy crm-site:8080
}
www.thecolloidal.com {
	redir https://thecolloidal.com{uri} permanent
}
```

**Incident, 2026-12-07 18:31 UTC: the disk filled up and Postgres stopped.** Every image build left the previous image untagged; after many builds they took 28 GB of the 38 GB disk. Postgres could not write its checkpoint ("No space left on device") and restarted in a loop; the API and worker restarted with it, the site was down for some minutes. Fix: `docker image prune -f` (untagged images only) freed 6.8 GB; Postgres recovered by itself to its last committed write (no data lost: 19 workspaces, 19 people, 10 customers, migrations up to 021 as before); the apps' circuit breakers closed again on their own within minutes. Prevention: `scripts/build-apps.sh` and the nightly `deploy/backup.sh` now remove untagged images, and the backup warns at 80 % disk. Rollback images (`*:before-*`) are kept until removed on purpose.

**Phones, live 2026-12-08.** Checked with real screenshots (390 × 844, dark and light) of every page in a test workspace (`Mobile Check (test)`).
- **App pages follow the theme:** the frame's base styles (`lib/appFrame.ts`) carry the shell's colour variables for light and dark; the apps' own styles use them (no fixed colours left in the Inventory, Payments and WhatsApp UIs).
- **Tables become cards on phones** (≤ 640 px), in the shell and in every app: the header row hides, each row is a card, each cell shows its column name. The labels are set automatically from the table's header (a small observer in the shell and in the frame), so pages need no changes; an empty header = no label (action buttons).
- **WhatsApp chats on phones:** the list or one chat at a time, with "← Chats"; the messages area uses the screen height.
- **In-app navigation** (e.g. opening a chat) moves only the address bar (`history.pushState`); the app's path is read from `usePathname`. Before, `router.push` remounted the page and reloaded the whole app on every click; back / forward now reach the app without a reload.
- **Phone menu:** backdrop, close button, closes on a link, Escape or a swipe left; a swipe from the left edge opens it; the page behind does not scroll; full height (100dvh, safe area).
- Rollback: images `crm-web|crm-app-inventory|crm-app-payments|crm-app-whatsapp:before-mobile-20261208`.

## 10. RAM plan

Measured on the live 4 GB server, 2026-11-28 (idle, almost no traffic): api 39 MB, worker 26 MB, web 39 MB, postgres 70 MB, caddy 14 MB; 2.1 GB available. Swap was 0; a 2 GB `/swapfile` was added the same day (`/etc/fstab`, `vm.swappiness=10` in `/etc/sysctl.d/99-crm-swap.conf`).

| Component | Limit (worst case) |
| --- | --- |
| core + worker | 2 × 384 MB |
| web | 384 MB |
| postgres | 1 GB |
| caddy | 64 MB |
| 9 apps × 160 MB | 1.44 GB |
| **Sum of limits** | **~3.6 GB** |

Limits are caps, not usage. Idle Node apps sit near 40 MB; an SDK app container measured 20.6 MB idle (P10). On 4 GB with no swap a traffic spike on several apps at once can still trigger the OOM killer. Plan:

1. **Done 2026-11-28:** 2 GB swap file on the live server (OOM safety net, low swappiness).
2. Dev/test until the 8 GB server: run only the apps being worked on.
3. **Before all 9 apps go live:** 8 GB server (user decision, listed in tasks.md).

## 11. Migration order (strangler, live site stays up)

| Step | Prompts | Live site |
| --- | --- | --- |
| Foundation | P3–P10: SDK, registry, gateway, billing, per-app store, events, App Store, Docker | old routes serve everything; new pieces dark |
| Extract apps, one at a time | P11 Customers → P12 Products → P13 Inventory → P14 Orders → P15 Invoices → P16 Payments → P17 WhatsApp → P18 AI → P19 Webhooks | per app: container live behind `/v1/apps/<slug>`, web switches to it, old route for that module answers `410` once nothing calls it |
| Remove old code | P20 | core = login, workspace, billing, marketplace, data stores |

Each extraction moves that module's tests into `apps/<slug>` and adds an end-to-end test through the gateway with the app in its own container. No data migration: new app stores start empty (demo data discarded).

## 12. Open decisions

- Trial length per app, and prices (tasks.md "Baad me").
- Retention of a cancelled app's data on the platform starter store (suggest 90 days, then export link + delete).
- Hosted database: free starter with a size limit, or a paid add-on? Limit per workspace? (P31 reports size only.)
- Must a workspace pick a store before its first app, or start on the platform starter store? Suggest: start on the starter store, offer "connect your own" during install. This needs the starter store (P31) before P11.

Decided: always the saga for cross-app writes (section 6); swap file added (section 10).

**N13 One Admin, part 1 (built 2026-12-17, not live): the platform owner's console.** Guide: `docs/admin.md`.
- **Access:** `PLATFORM_ADMIN_EMAILS` (env; an active One account with that e-mail) + 2-step per admin session. `modules/admin/totp.ts` (RFC 6238, HMAC-SHA1, 6 digits, ±1 step), secret vault-encrypted (AAD `platform:admin:<user>`), 10 backup codes kept as sha256, 5 wrong codes → 15-minute lock. `POST /v1/admin/session` returns an opaque token (sha256 in `platform_admin_sessions`), sent as `X-Admin-Session` with the normal login; idle 30 min → `admin_session_expired`. Optional `PLATFORM_ADMIN_IPS` (the visitor's address: Caddy's X-Forwarded-For when the peer is internal). Every action → `platform_audit`. Non-admin → 403 `not_admin`; admin without a session → 403 `admin_session_required`.
- **Routes** (`modules/admin/routes.ts`): `/v1/admin/me`, `2fa/setup`, `2fa/enable`, `session`, `logout`, `businesses[/:id]`, `health`, `audit`, `backups` (GET status, POST/DELETE `drive`, POST `run`), `tester` (GET, POST `:id/decide`, GET `screenshots/:name`). Businesses = SQL over tenants / app_subscriptions / memberships / sessions / data_stores (metadata only); detail counts from where each lives (Customers / Products apps or core, Leads `count`, Inventory `counts`).
- **Platform folder:** `PLATFORM_DIR` (default `<STORAGE_LOCAL_PATH>/_platform` = `/files/_platform` in crm-api / crm-worker = `/data/files/_platform` on the host). The host writes `health.json`, `errors-latest.md` and `offsite/one-{backup,secrets}-<date>.tar.gpg` (`deploy/admin-host.sh`, timer `crm-admin-host` every 5 min; `offsite-prep.sh` encrypts with the root-only passphrase). Core never gets the docker socket, the passphrase or readable backups.
- **Drive backups** (`modules/admin/drive-backups.ts`): Google sign-in with purpose `admin_backup` (same callback as Sheets / photos; `GoogleSheets.finishAdminDrive` makes the folder; the callback re-checks the person is an admin), refresh token in `platform_drive` (vault AAD `platform:drive:backups`). Worker every 5 min (and the button): the newest complete prepared set not yet sent (`platform_backup_runs` per set date) → resumable upload → keep newest 8 per kind, older → Drive trash. Errors (access removed, folder gone, Drive full) on the row and the run.
- **Daily backups, archive and logs (2026-12-18, autopilot #2, not live):** the host (`admin-host.sh`) now prepares the set **every day** from 03:00 UTC (server keeps 3), the one-time archive of every `/data/backups/db/*` on `offsite/archive-request` (`deploy/offsite-archive.sh` → `one-backup-archive-<date>.tar.gpg`), and **daily logs** from 03:30 UTC (`deploy/logs-prep.sh`: `docker logs --since 24h` of every crm-* container + the day's digest, each line through `deploy/redact-logs.py` — query strings, Bearer / token / key values, cookies, JWTs, opaque strings ≥32, e-mails, phone numbers cut; UUIDs kept — tar + gzip + GPG → `offsite/logs/one-logs-<date>.tar.gz.gpg`, server keeps 3). Core `runPending` uploads per kind (`platform_backup_runs.kind` backup / archive / logs, migration 031; a set / file is sent once): daily set → backups folder, keep **14** per kind; archive → backups folder, not counted; logs → **"One Logs (encrypted)"** (made on first upload, `platform_drive.logs_folder_id`), up to 5 a run, keep **90**. `POST /v1/admin/backups/archive` writes the request; `GET /v1/admin/backups` adds `schedule`, `archive`, `logs` (last upload / failure, days kept). Tests: `admin/logs-prep.test.ts`, `admin.integration.test.ts` DRIVE.
- **Tester (N14):** `tester_reports` / `tester_suggestions` (`key_hash` = app + kind + normalised title, unique: a rejected one never comes back); `dist/tester-report.js` ingests a JSON report.
- **Web:** `apps/web/app/admin/*` (own layout `shell.tsx`; gate: login → admin → 2-step set-up or code), `lib/admin.ts` (session in sessionStorage).
- **Deploy:** migration 028; env `PLATFORM_ADMIN_EMAILS` on crm-api + crm-worker; rebuild crm-api + crm-web; `deploy/install-admin-host.sh` on the host. No new container, no new key.

**N15 Onboarding, part 1 (built 2026-12-18, not live): setup checklist, "?" Help, empty screens.**
- **Checklist API** (`modules/onboarding/routes.ts`): `GET /v1/onboarding` → `{ mode: 'setup' | 'staff', steps: [{ key, title, text, hi, href, cta, done }], done, total, dismissed }`. "Done" is worked out from real data on every call, never stored: `workspaceCounts` (shared with `/v1/workspace`; counts where the data lives), `connections` (whatsapp, ai), `memberships` count, and each app's new read-only internal op **`setup`** (payments `{ upi }`, email `{ mailbox }`, leads `{ source }`; scopes `payments:setup`, `email:setup`, `leads:setup`, called by core only; an app that does not answer counts as "not yet"). Only the apps the business has get a step. `setup` mode for people with `team.manage` or `settings.manage`; everyone else gets a short "where your work is" card (no progress). `POST /v1/onboarding { dismissed }` stores only that person's choice in `memberships.onboarding` (migration 029, jsonb, default `{}`).
- **Web:** Home shows the card (Later / Got it); the shell header has **"?"** (`app/app/help.tsx`): the guide section for the page (`lib/help.ts`: core routes → "Getting started" sections or a guide, `/app/x/<slug>` → the app's guide), search across all guides, "Full guide on the website", "Setup checklist" (re-opens the card). The guides are bundled at build time from `docs/guides` by `apps/web/scripts/gen-guides.mjs` into `lib/guides.generated.ts` (team parts removed, the website's leak guard) and loaded only when the panel opens; after changing a guide run `npm run guides` in apps/web (`npm test` there fails when the file is out of date). The App Store opens an app's set-up from `?setup=<slug>`.
- **Deploy:** migration 029; rebuild crm-api (core), crm-web, crm-site (getting-started guide), and the payments, email and leads apps (their `setup` op; registry lists it).



**N11, built 2026-12-18 (not live): feedback and suggestions from subscribers to the One team.** Guide: `docs/guides/feedback.md`.
- **Where:** core (`apps/api/src/modules/feedback/`: `service.ts`, `routes.ts`, `similar.ts`) + web (`app/app/feedback-button.tsx` in the top bar, `app/app/feedback/page.tsx`, `app/admin/feedback/page.tsx`). No container: platform data.
- **Data (migration 030):** `feedback_tickets` (business, person, type bug/idea/question, title, detail, status new/seen/planned/in_progress/done/wont_do, priority, page (no query), app, browser, screenshot file name, `merged_into`, `on_board` + `board_title`, `task_status` none/approved/added), `feedback_messages` (author user/team, `internal` notes), `feedback_votes` (one per person per ticket). Only `crm_admin` (core's admin login) reads them; `crm_app` has no rights. Screenshots: `<platform dir>/feedback/<id>.<ext>` (PNG/JPEG/WebP checked by magic bytes, ≤1.5 MB).
- **Subscribers** (`/v1/feedback*`, login): submit (10/hour per person, 50/day per business, 60/min per address), own tickets (the business's owner and `team.manage` see all of the business's), thread + reply, screenshot, alike (`/similar`: board ideas of any business by their board words, and the business's own open tickets), board (title/status/votes only), vote/unvote (board ideas only).
- **The team** (`/v1/admin/feedback*`, One Admin session with 2-step; every change in `platform_audit`): inbox + filters, detail (messages incl. notes, merged tickets, askers' businesses/people, for a bug the error digest lines of crm-api, crm-web and that app's container), reply / note, PATCH status / priority / board / task, merge (duplicate + its children point at the target; votes move; no chains), most requested (askers = senders of the ticket and its duplicates + voters; paid = an active subscription; pilot = `tenants.settings.pilot`), alike groups (`groupBySimilarity`: single-link over title, or title + details; `GroupSimilar` is the hook for an AI grouping).
- **Telling people:** a team reply → the sender; done → every asker. Bell notifications with `perm = 'self'` (core only): visible to that one person, nobody else (the bell query's `CASE`); mail purpose `feedback_update` when SMTP is set.
- **Deploy:** migration 030; rebuild crm-api (+ worker image) and crm-web; no new key, env or container. At deploy add `feedback` to the website's guide list (`apps/site/app/guides/guides.ts`).

**N21, built 2026-12-27 (not live): the Workflow app (`apps/workflow`, its own container, prefix `wf_`).** Guide: `docs/guides/workflow.md`.
- Model: workflow = trigger -> conditions -> steps (`src/engine.ts`, zod). Tables: workflows, runs (unique workflow_id+event_id), effects (loop guard).
- Consumes other apps' events (no logic copied); `helpdesk` ticket.solved now also carries number + customerId. Core worker pokes `workflow/tick` every minute: queued runs, delays that are over, schedule slots and `invoice.due` (Inventory `list_invoices` unpaid).
- Steps call the owning app's op via core with the workflow maker's userId (N1b scope): whatsapp send_text / mkt_send / lead_send, email ticket_send, ai workflow_assist (new), leads wf_lead (new), helpdesk wf_ticket (new), payments pay_link, core notify; webhook steps signed like the Webhooks app (secret in core vault).
- Safety: depth 3 (an event within 2 min of a workflow's lead/ticket change is one level deeper), per workflow / per business hourly limits, per-subject cooldown, dry run, run log 30 days; maker inactive -> workflow switched off.

## Public API and External channel (N9 / N9b, 2026-12-30, migration 037)

- **Where:** core, `apps/api/src/modules/public-api/` (`keys.ts`, `routes.ts`, `external-channel.ts`). Tables `api_keys`, `api_calls` (7 days), `api_calls_daily` (90 days), `api_idempotency` (1 day), `ext_channels`, `ext_threads`, `ext_messages` (90 days); only `crm_admin` touches them.
- **A call:** `https://one.thecolloidal.com/api/public/v1/...` (web's `/api` proxy → core `/public/v1/...`). Bearer key (sha256 found by its prefix) → revoked / expiry / IP / per-key and per-business limits / optional HMAC (`X-One-Timestamp`, `X-One-Signature` over `ts.METHOD path body`, 5 min, replay guard) → scope → the key's permissions (the person's, capped by the key's role) → Idempotency-Key for POSTs → the **same route the screens use** (`app.inject` with a 60 s core token carrying `api: <key id>`; the gateway caps an app call to those permissions and passes the person's N1b visibility). One error shape `{error:{code,message}}`; lists `{data, next_cursor}`. No CORS. Calls logged in batches without body or query.
- **External channel:** the business's own messaging tool posts `POST /public/v1/channel/messages`; core keeps the thread, matches the customer by phone, optionally makes a lead (Leads app, as the key's person), and publishes `channel.message_in` (source `core`) on the bus → Workflow (`message.in`, channel `external`) and Helpdesk. Replies (web External chats, Workflow `channel_reply` / AI reply via `core:channel_send` → `/internal/core/channel/send`, or the API) are queued in `ext_messages` and POSTed to the channel's https webhook, signed with its secret (`X-One-Signature` = HMAC(secret, `ts.body`)); the worker retries (6 tries) and the tool reports status to `/public/v1/channel/status`. One never connects to WhatsApp unofficially itself.

## Field sales (N18, 2026-12-30, not live)

- **Container** `apps/fieldsales` (slug `fieldsales`, prefix `fs_`, every engine). Tables: `beats`, `beat_shops`, `shops` (a customer's saved place, who added it from the field), `attendance` (one row per person per local day), `visits` (check-in / out with location + accuracy, distance, outcome, the Inventory order / payment ids and amounts), `targets` (person × month), `settings`, `audit`. Days are the workspace's local day as text.
- **Other apps:** order = Inventory `create_order` (new source `fieldsales`, externalRef `visit:<id>`, uid = salesman, prices from core's pricing quote); payment = Inventory `record_payment` (method now also `cash` / `cheque`, provider `fieldsales`, providerRef `visit:<id>`, recorded_by = uid). A new shop = core customer (`core:customers_write`, assigned to the salesman).
- **Shell:** `crm.locate()` in the frame bridge (lib/appFrame.ts `FRAME_GEO_APPS`, only `fieldsales`); the shell calls the browser's geolocation and returns `{ lat, lng, accuracy }`. OpenStreetMap point links are allowed in `safeExternal`. No paid maps.
- **Visibility:** N1b module `fieldsales` (own / team / chain / all) for visits, beats, attendance, targets, reports. Permissions `fieldsales.use`, `.plan`, `.report`, `.manage`.
- **Events:** `visit.checked_in`, `visit.completed`. Op `summary` (`fieldsales:read`).
- **Deploy:** `APP_KEY_FIELDSALES` + `fieldsales=` in `APP_PUBLIC_KEYS`; build `fieldsales inventory`; container `crm-app-fieldsales` (alias `app-fieldsales`) like the other apps; recreate crm-app-inventory, crm-api, crm-web. No core migration, no worker tick.

## Accounts (N3, 2026-12-31, not live)

- **Container** `apps/accounts` (slug `accounts`, prefix `acc_`, every engine), plan `docs/accounts-plan.md`. Tables: `groups` (Tally-like primary groups, seeded ids such as `sundry_debtors`), `ledgers` (seeded ids such as `cash`, `output_cgst`; customers `party_type=customer` linked by core id, vendors `party_type=vendor`; opening balance + open bills), `bank_accounts` (bank name, last 4 digits, IFSC), `vouchers` (type, number per series SAL/CN/RCT/PUR/EXP/PMT/JV/CTR/REV, date, status posted/reversed, `reversal_of` / `reversed_by`, note when moved out of a locked period), `entries` (dr / cr decimal 2, `bill_ref` for bill-wise ageing and Tally), `source_posts` (one row per Inventory document `inv:<id>` / `pay:<id>` with the document as posted — idempotency + GSTR-1 source), `event_log`, `vendors`, `bills` + `bill_lines` (ITC eligible / blocked per line, reverse charge per bill), `bill_payments`, `periods` (lock / unlock history), `closing_stock` (typed per period end), `exports`, `notes`, `sequences`, `settings`, `audit`. Money is paise (bigint) in code, decimal(2) in the store; days are text YYYY-MM-DD; FY April–March.
- **Inventory (read only):** consumes `invoice.created`, `invoice.credit_note_created`, `invoice.irn_cancelled`, `payment.received`; the payload is thin, so the full document is read through Inventory's new op `accounts_docs` (scope `inventory:read`; by ids or by date range, paged) and posted once. Void / IRN-cancelled documents get one reversal voucher. "Rebuild from Inventory" replays the range from the books start (back-fill). Checks compare with Inventory's new op `accounts_totals` (net sales, output GST, receipts, receivable movement). A failed read / post stays in `event_log` (Retry; one grouped bell `accounts_failed`). Accounts never writes to Inventory.
- **Posting rules:** Dr = Cr checked before any write; posted vouchers are never edited (reversal + new voucher; auto vouchers only corrected in Inventory; bills / vendor payments reversed from their own screen); period lock refuses manual posting on or before the lock date, auto postings move to the first open day with a note; only owner / admin unlocks (logged with a reason).
- **Reports:** trial balance (P&L ledgers for the range, earlier years on Profit & Loss A/c), P&L with trading part (opening / closing stock), balance sheet (closing stock instead of the stock ledgers, profit since books start), ledger statement / cash / bank book, day book, debtor (by bill ref) and creditor ageing, GSTR-1 JSON (offline tool layout, NOT verified against the official tool — see `src/gst.ts`) + Excel (SpreadsheetML) / CSV, GSTR-3B summary, Tally XML (own vouchers; Inventory's optional — N17 exports those; same ledger names).
- **People:** permissions `accounts.read`, `.post`, `.pay`, `.settings`, `.export` (roles admin / accounts). CA = a custom role with read + export, invited per workspace. No N1b module (reports are business-wide). Op `summary` (`accounts:read`).
- **Deploy:** `APP_KEY_ACCOUNTS` + `accounts=` in `APP_PUBLIC_KEYS`; build `accounts inventory`; container `crm-app-accounts` (alias `app-accounts`) like the other apps; recreate crm-app-inventory (new ops), crm-api (registry), crm-web (help map + guide). No core migration, no worker tick.
