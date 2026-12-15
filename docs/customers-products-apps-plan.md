# Plan: Customers and Products become their own apps (N2)

Status: steps 1-4 built (2026-12-14/15), not live yet; deploy of 2+3+4 together when the owner says.

## Why (owner's decision, 2026-12-14)

> "Kya aisa nhi hona chahiye ye sb alag alag app bn ke customer ke apne database m hone chahiye?"
> "Role level pe scope define kr liya jayega, wo to ek dusri app se API se coordinate kr lenge. Aisa b ho skta h subscriber apna data Google Sheet m rkhe."

Today customers and products live in **core**, in the platform database (all businesses in one Postgres, separated by
row-level security), or in the workspace's own Postgres (BYODB). They cannot go to MySQL, a Google Sheet, or a
separate per-business database, and they cannot be moved like an app's data. Every other kind of business data is
already an app with its own store. After this work:

- **Core keeps only platform data:** login, accounts, businesses, team and roles, billing, keys (vault), app registry,
  webhook routing. No business data.
- **Customers app** and **Products app** keep their data where the subscriber chooses, like every app: the business's
  own hosted database (default, `ws_<id>`), their own PostgreSQL or MySQL, or a Google Sheet in their Drive; movable later.

## What moves where

| Today in core | Goes to | Notes |
|---|---|---|
| `customers`, `customer_contacts`, `customer_addresses`, `customer_groups`, `customer_notes`, `consents`, `vendors` | **Customers app** | `assigned_user_id` stays (a user id from core) |
| `products`, `product_files` (photo file ids), `price_lists`, `price_list_items`, `customer_product_prices` | **Products app** | the pricing engine (`modules/pricing`) and Drive photos (`catalog/photos.ts`) move too; customer-wise prices keep the customer id only |
| `/internal/core/customers*`, `/internal/core/products*`, `/internal/core/pricing/quote` | stay as **thin forwarders** for a while | so Inventory, WhatsApp, Payments, AI keep working unchanged; later the SDK calls the apps directly |
| `customer.*`, `product.*` events | emitted by the apps (SDK outbox) | same names and payloads: webhooks and the WhatsApp catalog keep working |
| Web pages `/app/customers`, `/app/products` (Next.js) | stay as pages, call `/v1/apps/customers/…`, `/v1/apps/products/…` | same look; no frame needed |
| Home counts, AI "find customer", WhatsApp "who is this number" | ask the apps | |

Google Drive photo access (the refresh token) stays in core's vault; the Products app asks core for a short-lived
Drive token, like the AI app asks for its key today.

## Default database: rented from One, monthly (owner's decision, 2026-12-14)

> "Subscriber ko default apne hi database m ek monthly cost pe database rent krwana chahiye, isse apne product me b paisa
> aayega, but agar wo change krna chahe to wo change kr skta h, baad m b uske pass option ho data migrate krne ka kabhi b."

- **Default:** every new business gets **One Database**: its own separate database on One's server (the hosted
  `ws_<id>` database that exists today, P31), for a **monthly rent**. It starts with the same free trial as the apps.
  All its apps (Customers, Products, Inventory, …) keep their data there unless the subscriber chooses otherwise.
- **The subscriber can change any time:** their own PostgreSQL or MySQL, or a Google Sheet (no rent then), for the
  whole business or per app; and back to One Database later. The data moves with them (the existing "Move data":
  every row checked before the switch). Export (download) any time, also without paying.
- **Not paid:** after the trial / grace the data becomes **read-only** (nothing is deleted); the subscriber can pay,
  move the data to their own database or Sheet, or export it. Deleting only after clear notices and a long wait.
- Today hosted databases are free and on by default (`HOSTED_DB_ENABLED`); the size limit (`HOSTED_DB_LIMIT_MB`) is
  reported, not enforced. To build: a "One Database" plan in the App Store (price, trial, size included), the choice at
  sign-up (One Database pre-selected; "use my own database / Google Sheet" one click away), read-only when unpaid,
  the size shown to the subscriber. Existing businesses (2 today) keep theirs; they start paying only if the owner says so.

## Role scopes across apps (the owner's point 1)

- Permissions stay defined in core (roles, `customer.read`, `customer.all`, `customer.write`, `product.write`, …).
- Every call into the Customers app carries **who is acting**: core adds the user id **and that user's permissions in
  this business** to the signed internal token (today only the user id goes). A call with no person behind it (a
  WhatsApp message, a webhook) is the app itself and gets its declared scope only.
- The Customers app applies the rule once: without `customer.all` a person sees only customers assigned to them.
  Other apps stop re-checking with lists of "my customers"; they ask the Customers app, which answers within the
  person's scope (404 for a customer they may not see).
- Tests: a salesperson through Inventory, WhatsApp templates and Payments sees only their own customers.

## Google Sheet and other engines (the owner's point 2)

The apps use the SDK records layer, which already runs on Postgres, MySQL and Sheets with the same code. What needs care:

- **Lookups that must be fast:** customer by WhatsApp number (every incoming message), product by SKU, name search.
  On Postgres/MySQL: indexes. On a Sheet: the SDK's cached index (already used by other apps); limits as in
  `byodb-design.md` §9 (small shops: a few thousand rows).
- **Unique rules** (customer code, SKU, WhatsApp number per business) are checked by the app, not only by the database.
- **Name search:** Postgres `similarity()` is not portable; the app does a portable "contains / starts with" search
  plus its own simple ranking (the AI's fuzzy match keeps working).

## Steps (each one its own task, tests, and deploy only when the owner says)

1. **Internal token carries permissions** (core). Small, safe; nothing else changes.
2. **Products app** (new container `crm-app-products`): products, price lists, customer prices, pricing engine,
   photos; data in the app's store. Core's `/internal/core/products*` and `/pricing/quote` forward to it. Products page
   calls the app. For workspaces created after this step, products live in the app from day one.
3. **Customers app** (new container `crm-app-customers`): customers, contacts, addresses, groups, notes, consents,
   vendors; the role scope rule. Core's `/internal/core/customers*` forward to it. Customers page calls the app.
4. **Move existing data** (per business, live): copy core rows into the app's store, compare every row count and a
   checksum per table, then switch that business to the app. The core rows stay untouched (read-only) as the
   rollback for 30 days. Tried first on a restored copy of the backup. Today: 2 businesses.
   **Built 2026-12-15 (not live):** `node dist/move-master-data.js` (dry-run, one business, all, rollback); writes
   pause (503 `moving`) while it runs; same ids and codes; 12 tables compared (rows + checksum); no events; record in
   `master_data_moves`. Details and the deploy-day steps: `docs/apps-architecture.md`, "N2 step 4".
5. **Callers talk to the apps directly** (SDK `client.customers` / `client.products` point at the apps; forwarders
   answer 410 after a release).
6. **Remove the old tables and code from core** after 30 days without problems (owner's yes again).

## Risks and how they are handled

| Risk | Handling |
|---|---|
| One more network hop on hot paths (WhatsApp message → customer, order → prices) | Internal network only (milliseconds); the apps cache by tenant for 30 s like the store resolver; measured in step 2/3 |
| Customers app down → orders, WhatsApp, payments stop | Same as any app today (health checks, restart); inbound WhatsApp is buffered (P28) |
| Customer turns the Customers or Products app off | Both become **base apps**: the App Store adds them with Inventory, WhatsApp etc. and refuses to turn them off while an app that needs them is on (the "needs" rule already exists) |
| Data move goes wrong | Backup first, tried on a copy, row counts + checksums, old rows kept 30 days, switch per business |
| Google Sheet too slow for a big catalogue | The screen warns before choosing a Sheet above the row limit; move to a database any time |

## Open decisions for the owner

1. **Price:** Customers and Products as paid apps (₹199 each today), one "Base" app, or free with every workspace?
1b. **One Database rent:** monthly price, how much space included (e.g. 1 GB) and the price above it, trial days.
2. **Order of work:** Products first (recommended: fewer permission rules), then Customers?
3. **Old data kept 30 days** after the move, then deleted from core: OK?
