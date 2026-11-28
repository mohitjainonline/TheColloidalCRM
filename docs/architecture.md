# One (by The Colloidal) — Architecture (single-server, portable)

> Apps model (free core + paid apps, ek container per app): [`apps-architecture.md`](apps-architecture.md). Data kahan rehta hai: [`byodb-design.md`](byodb-design.md).

Target: **1 server, 2 vCPU / 4 GB RAM**. Website + CRM app + API + worker + DB + file storage, all on one box.
Goal: **sab kuch Docker + ek data folder me**, taaki kisi bhi server/cloud pe `restore` karke chal jaye.

## 1. Database decision: PostgreSQL (SQL Server nahi)

| | PostgreSQL 16 | SQL Server |
|---|---|---|
| Cost | Free, open source | Express free but 10 GB limit, 1.4 GB RAM cap; Standard/Web = paid license |
| RAM on 4 GB box | ~500-700 MB comfortable | Linux pe min 2 GB RAM chahiye, baaki sab ke liye kam bachta hai |
| Multi-tenant isolation | **Row Level Security** built-in (tenant leak ka last safety net) | RLS hai, par edition/licence dependent |
| Queue / events | `pg-boss` / `SKIP LOCKED` se job queue DB me hi ho jata hai, **Redis + RabbitMQ ki zaroorat nahi** | Alag broker chahiye |
| Portability | Har cloud pe managed (RDS, Supabase, Neon, DO) — shift = `pg_dump`/restore | Licence + Azure-biased |
| JSON | JSONB (plugin config, provider payloads) | JSON as text |

Requirements doc ne SQL Server suggest kiya tha (team expertise ke liye). Cost + 4 GB constraint ki wajah se **PostgreSQL recommend** hai. Agar team SQL Server hi chahti hai to schema lagbhag same hai, bas types badlenge.

## 2. Runtime layout (docker compose)

```
Internet ──► Caddy (80/443, auto TLS)
              ├── yourdomain.com        → web  (Next.js: marketing site + CRM UI)
              ├── api.yourdomain.com    → api  (Node/TS modular monolith, REST + webhooks)
              └── files.yourdomain.com  → (optional, signed URLs) 
            worker  (same image as api, different command: jobs, webhooks retry, workflows, imports)
            postgres (data in /data/postgres)
            minio   (optional; S3-compatible, data in /data/files)
```

Approx RAM budget (4 GB):

| Service | RAM |
|---|---|
| Caddy | ~30 MB |
| web (Next.js) | ~250 MB |
| api | ~250 MB |
| worker | ~200 MB |
| postgres (`shared_buffers=512MB`) | ~700 MB |
| minio (optional) | ~200 MB |
| OS + buffer | ~800 MB |
| **Total** | **~2.4 GB** (headroom ~1.5 GB) |

Rules for this box:
- **2 GB swap file** rakho (OOM safety). Live server pe `/swapfile` 2026-11-28 ko laga, `vm.swappiness=10`.
- **Redis nahi**, **RabbitMQ/Kafka nahi** (v1). Queue = Postgres. Cache = in-process LRU. Jab load badhe tab add karo — code queue adapter ke peeche hai.
- Next.js ko `output: 'standalone'` me build karo (kam RAM).
- Heavy jobs (PDF, import, AI) worker me, concurrency 2.
- Pehle MinIO skip karke local disk adapter bhi chalega; storage interface same rahega.

## 3. Portability rules (shift easy banane ke liye)

1. **Sab kuch Docker Compose** me. Host pe sirf Docker + Caddy-in-container.
2. **Ek hi data root**: `/data/{postgres,files,backups}`. Server badalna = us folder ko copy + `docker compose up`.
3. **Config 100% env vars** (`.env`), koi hardcoded host/path nahi. `.env.example` repo me, real secrets nahi.
4. **Storage adapter**: `StoragePort` interface → `LocalDiskAdapter` / `S3Adapter` (MinIO, AWS S3, Cloudflare R2 — same code, sirf endpoint badalta hai). DB me sirf `storage_key` store hota hai, kabhi absolute path nahi.
5. **DB adapter-free**: plain Postgres, koi vendor-specific extension nahi (`pgcrypto`, `citext`, `pg_trgm` — sab standard). Migrations tool: `node-pg-migrate` ya Drizzle/Prisma migrations, versioned.
6. **Jobs/queue port**: `QueuePort` → `PgBossAdapter` abhi, `RabbitAdapter/SQS` baad me.
7. **Secrets vault**: tenant credentials app-level **AES-256-GCM envelope encryption** se DB me. Master key env/file se (`MASTER_KEY`), `key_version` column rotation ke liye. Cloud shift pe KMS se swap ho sakta hai.
8. **Backups**: nightly `deploy/backup.sh` (systemd `crm-backup.timer`, 02:15): `pg_dump -Fc` (verified) + `/data/files` + encrypted secrets, 14 days, optional rclone off-server. Secrets also on change via `backup-secrets.sh`. Install units: `deploy/install-backup-timers.sh`. Restore: `deploy/restore.sh <folder>` (`TARGET_DB=x` for a test restore). Quarterly restore test.
9. **Stateless app containers** — state sirf Postgres + files me. Isliye kal ko DB alag server pe, files S3 pe, app multiple containers pe — bina code change.

### Move-to-new-server runbook (target: < 30 min)
```
1. new server: install docker
2. git clone repo; copy .env
3. restore: pg_restore latest.dump ; rsync /data/files
4. docker compose up -d ; point DNS
```

## 4. Code structure (monorepo, modular monolith)

```
/apps
  /web        Next.js — marketing site (BYOAI + pluggable USP) + CRM UI
  /api        Node/TS — HTTP layer only (controllers thin)
  /worker     same codebase, job consumers
/packages
  /modules    identity, tenancy, billing-saas, crm, catalog, pricing, inventory,
              orders, invoicing, payments, ledger, comms, ai-gateway, plugins, workflows
  /connectors whatsapp-meta, razorpay, openai, gemini, anthropic, azure-openai ...
  /ports      StoragePort, QueuePort, SecretVaultPort, ClockPort
  /shared     types, zod schemas, errors
/deploy       docker-compose.yml, Caddyfile, backup.sh, restore.sh
/db           migrations/, seed/
/docs
```
Rule: modules ek dusre ke **service interface** se baat karte hain, kisi dusre module ke tables ko direct query nahi karte. Connectors ke bahar provider code nahi.

## 5. Multi-tenancy design

- Har tenant table me `tenant_id uuid NOT NULL`.
- API request → JWT/session se `tenant_id` nikalta hai (client ka bheja hua kabhi nahi).
- Har DB transaction me: `SET LOCAL app.tenant_id = '<uuid>'`.
- **RLS policy** har table pe: `tenant_id = current_setting('app.tenant_id')::uuid`. App ek non-superuser role se connect hota hai → bug ho bhi to cross-tenant read nahi hoga.
- Unique constraints tenant-scoped: `UNIQUE (tenant_id, sku)` etc.
- Worker jobs payload me `tenant_id` carry karte hain aur wahi `SET LOCAL` karte hain.
- Enterprise later: tenant ko alag DB me shift — kyunki sab queries tenant-scoped hain, connection-per-tenant routing add karna easy hai.

## 6. Website messaging (USP)

Marketing site ke do headline pillars:
1. **BYOAI — Bring Your Own AI**: apna OpenAI/Gemini/Claude key lagao, AI ka kharcha seedha provider ko, hum markup nahi lete, key server pe encrypted.
2. **Pluggable with anything**: WhatsApp, payment gateway, ERP/accounting, SMS, logistics — connect karo, CRM beech me hub bane.

Note: "pluggable with any CRM" ka matlab maine ye liya ki aapka CRM *integration hub* hai jo doosre tools se judta hai. Agar aap chahte ho ki ye product kisi *existing* CRM (Zoho, HubSpot) ke upar bhi plug ho sake (AI/WhatsApp layer ke roop me), to ye alag positioning hai aur `connections` + `plugins` tables me "external CRM connector" add karna hoga — bata dena.

## 7. ERD (high level)

```mermaid
erDiagram
  PLANS ||--o{ SUBSCRIPTIONS : has
  TENANTS ||--o{ SUBSCRIPTIONS : has
  TENANTS ||--o{ MEMBERSHIPS : has
  USERS ||--o{ MEMBERSHIPS : joins
  ROLES ||--o{ MEMBERSHIPS : assigned
  TENANTS ||--o{ CONNECTIONS : owns
  CONNECTIONS ||--o{ WA_ACCOUNTS : backs
  CONNECTIONS ||--o{ AI_USAGE_LOG : meters
  TENANTS ||--o{ CUSTOMER_GROUPS : has
  CUSTOMER_GROUPS ||--o{ CUSTOMERS : groups
  CUSTOMERS ||--o{ CUSTOMER_CONTACTS : has
  CUSTOMERS ||--o{ CUSTOMER_ADDRESSES : has
  CUSTOMERS ||--o{ CONSENTS : records
  PRODUCTS ||--o{ STOCK_MOVEMENTS : moves
  PRODUCTS ||--|| STOCK_LEVELS : summarised
  PRICE_LISTS ||--o{ PRICE_LIST_ITEMS : contains
  PRODUCTS ||--o{ PRICE_LIST_ITEMS : priced
  CUSTOMERS ||--o{ CUSTOMER_PRODUCT_PRICES : negotiated
  PRODUCTS ||--o{ CUSTOMER_PRODUCT_PRICES : for
  CUSTOMERS ||--o{ ORDERS : places
  ORDERS ||--|{ ORDER_LINES : contains
  ORDERS ||--o{ ORDER_STATUS_HISTORY : tracks
  ORDERS ||--o{ INVOICES : billed
  INVOICES ||--|{ INVOICE_LINES : contains
  INVOICES ||--o{ PAYMENT_ALLOCATIONS : settled_by
  PAYMENTS ||--o{ PAYMENT_ALLOCATIONS : allocates
  CUSTOMERS ||--o{ LEDGER_ENTRIES : balance
  CUSTOMERS ||--o{ CONVERSATIONS : talks
  CONVERSATIONS ||--o{ MESSAGES : has
  PLUGINS ||--o{ PLUGIN_INSTALLS : installed
  TENANTS ||--o{ PLUGIN_INSTALLS : enables
  TENANTS ||--o{ AUDIT_LOG : records
  TENANTS ||--o{ OUTBOX_EVENTS : emits
```

Actual DDL: [`db/migrations/001_init.sql`](../db/migrations/001_init.sql). Phase 1-5 ke tables included hain (workflows/plugin runtime ke detailed tables Phase 5-6 me add honge).

## 8. Key design choices in schema

- **IDs**: `uuid` (tenant-safe, merge/move friendly). Human order/invoice numbers alag `number_sequences` se, tenant-wise.
- **Money**: `numeric(14,2)`, kabhi float nahi. Tax `numeric(6,3)`.
- **Order lines = snapshot**: `unit_price`, `tax_rate`, `price_source`, `price_rule_id`, `calc_details jsonb` order ke saath freeze.
- **Customer price precedence** (deterministic): `customer_product_prices` → customer's `price_list` → group's `price_list` → product `base_price`. Resolve karne wala code sirf `pricing` module me.
- **Credentials**: `connections.secret_enc bytea` + `key_version`; kabhi plaintext/log me nahi. API response me kabhi return nahi.
- **Webhook dedupe**: `processed_events(provider, external_event_id)` unique → duplicate WhatsApp/payment webhook dobara process nahi hoga.
- **Idempotency**: `idempotency_keys(tenant_id, key)` order/payment creation ke liye.
- **Outbox**: `outbox_events` same transaction me likhta hai, worker publish/process karta hai.
- **Payments**: status sirf verified provider event se; `payment_allocations` unique `(payment_id, invoice_id)` double allocation rokta hai.
- **Soft delete** (`deleted_at`) master data pe; audit/ledger/orders kabhi hard delete nahi.
- **Partitioning**: abhi nahi. `messages`, `audit_log`, `ai_usage_log` bade honge — baad me monthly partition (schema ready: `created_at` indexed).

## 9. Build order (is server pe)

1. Docker compose + Caddy + Postgres + migrations + RLS skeleton + tenant-isolation test.
2. Auth, tenants, roles, audit.
3. Customers/products/import → pricing engine (with tests).
4. WhatsApp connector + orders.
5. Invoices + payment gateway.
6. AI gateway (BYOAI) + workflows.
7. Plugins.

Load badhne pe pehle upgrade: server RAM 8 GB → phir Postgres alag VM/managed → phir files S3 → phir worker alag. Code change nahi, sirf `.env`.
