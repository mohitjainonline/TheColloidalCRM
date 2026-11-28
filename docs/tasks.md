# BYODB + pending kaam: ek-ek karke chalane wale prompts

## Context
User BYODB (tenant ka apna database) ka bacha hua kaam poora karna chahte hain, aur chahte hain ki saare tasks ki ek list ho jise wo
ek-ek prompt karke chalayein. Ye list `docs/byodb-design.md` ko actual code se compare karke banayi gayi hai.

**Abhi ki sthiti (check kiya, 2026-11-28):**
- Poora test suite: **138/138 pass** (`./scripts/test-integration.sh`, ~7 min).
- **Ban chuka (Phase 0 + 1A):** `data_stores` table (migration 008), vault me encrypted creds, Settings screen
  (`apps/web/app/app/integrations/panels.tsx`), connection tester + safety (public IP only, port ≥1024, DNS pinning, generic errors,
  rate limit) `modules/datastore/postgres.ts`, schema install/upgrade `provision.ts`, per-tenant routing `router.ts`
  (max 2 conn/tenant, 50 pools LRU, schema_outdated 503), profile mirror `sync.ts`, outbox poll per tenant DB `events/outbox.ts`,
  WhatsApp/Razorpay/webhooks per tenant DB, BYODB e2e tests.
- **Baaki (gaps):** inbound_buffer nahi hai (DB down → WhatsApp/Razorpay ko 503, aur ek WhatsApp webhook me kai tenants ho to ek ka
  down DB sabko fail karta hai); webhook_deliveries payload kabhi blank nahi hota; DB health ka background check nahi; migrator/runtime
  alag users nahi; purana data copy karne ka tool nahi; Phase 1B (TenantStore/UnitOfWork), Sheets, MySQL, Hosted DB shuru nahi hue.
  Portability blockers: 56 `RETURNING`, 10 `FOR UPDATE`, 6 `similarity()`.
- Alag se: `deploy/backup.sh` toota hai (`deploy/.env` nahi hai; containers `docker run` se chal rahe hain, compose se nahi) → DB backup nahi ho raha.

## Har prompt ke liye niyam (sab prompts pe lagu)
Har prompt ke end me ye karna: tests chalao (`./scripts/test-integration.sh`, ya sirf related `TEST_FILES=...`), naye tests jodo,
`docs/byodb-design.md` me status update karo, commit + `git push` (main). Secrets badle to `deploy/backup-secrets.sh` chalao.
Live server pe deploy sirf tab jab user bole.

---

## Prompts (isi order me)

### P1: DB backup theek karo (pehle ye, data safety)
> `deploy/backup.sh` ko live setup ke hisaab se theek karo: secrets `/data/crm.env` se padho, `docker exec crm-postgres pg_dump -Fc`
> use karo (compose nahi chal raha), files tar karo, SHA256 banao, 14 din retention. systemd timer roz raat lagao. Ek baar chala ke
> `pg_restore --list` se dump verify karo. `deploy/restore.sh` bhi isi setup ke hisaab se check karo.

### P2: WhatsApp webhook me tenant isolation
> `modules/whatsapp/routes.ts` me ek webhook me kai tenants ke messages aate hain. Abhi ek tenant ka DB down ho to poora webhook 503
> hota hai aur baaki tenants bhi ruk jaate hain. Har message/status ko alag try/catch me process karo; jo tenant fail ho uska event
> P3 ke buffer me jaye (P3 se pehle: sirf us tenant ke liye 503 wala behaviour, baaki process ho). Test: do tenants, ek ka DB band.

### P3: inbound_buffer (design section 7)
> Control plane me `inbound_buffer` table (migration 009): tenant_id, provider, raw payload tenant-derived key se encrypted
> (`SecretVault`, AAD `tenantId:buffer`), attempts, next_attempt_at, expires_at (72h), per-tenant cap. WhatsApp aur payment webhook:
> signature verify → tenant DB pe apply try → `datastore_unavailable` pe buffer me daalo aur 200 do. Worker me backoff ke saath retry
> (dedupe `processed_events` already hai). 72h baad drop + tenant ko notice (audit_log + UI banner). Tests: DB band → buffer → DB wapas → processed, duplicate nahi.

### P4: webhook_deliveries payload purge
> `modules/webhooks/delivery.ts`: delivery `delivered`/`failed` hote hi `payload` NULL karo (status, code, time rakho). Worker me
> hourly sweep: 72h se purane kisi bhi delivery ka payload NULL. Redeliver feature payload pe depend karta ho to check karo aur UI me
> "payload expired" dikhao. Tests update.

### P5: Data store health monitor + circuit breaker
> Worker me har 5 min connected stores ka health check (`testPostgres` reuse), `data_stores.status/last_error/last_checked_at` update.
> `DataRouter` me per-tenant circuit breaker: lagatar fail hone pe 30s tak turant 503 (DB pe baar-baar connect nahi). UI pe status
> badge + last error category. Tests.

### P6: Migrator / runtime alag users (design section 5.4)
> Connect flow me do credentials: `crm_migrator` (DDL, sirf install/upgrade ke waqt, store NAHI hota) aur `crm_runtime` (DML, vault me).
> Upgrade pe migrator creds dobara maango. Runtime user ke paas CREATE na ho to bhi kaam kare. UI me setup SQL snippet dikhao jo
> customer apne DB pe chalaye. Purana single-user flow bhi chalta rahe (backward compatible). Tests.

### P7: Purana data copy tool (platform DB → apna DB)
> Abhi connect karne pe purane records copy nahi hote. Ek "Copy my existing data" action: platform DB se tenant ke business tables
> (FK order me) tenant DB me copy, ek transaction/resumable batches, copy ke dauran writes block (maintenance flag), verify counts,
> phir platform se us tenant ka business data delete. Audit log. Tests.

### P8: Phase 1B, step 1: TenantStore / UnitOfWork skeleton
> `packages/` me `TenantStore`/`UnitOfWork` interfaces (design section 3) aur Postgres adapter jo abhi ke `withTenant` ke upar bane.
> Pehle sirf `crm` (customers) module ko repository pe move karo, behaviour same. Saare tests pass rahein.

### P9-P14: Phase 1B, baaki modules (ek prompt per module)
> P9 `catalog` + `inventory` · P10 `pricing` · P11 `orders` · P12 `billing` (invoices, payments, ledger, payment links) ·
> P13 `whatsapp` · P14 `ai/assistant`.
> Har ek: SQL repository me jaye, service sirf `UnitOfWork` le, portability rules (section 4) lagao: app-side UUID v7, `RETURNING` hatao,
> `FOR UPDATE` adapter ke andar, `ON CONFLICT` adapter ke andar. Tests pass.

### P15: Fuzzy search app-side (pg_trgm hatao)
> 6 `similarity()` queries ko `LIKE` candidates + Node me scoring se badlo (design 4.6). Search results ke tests jaise the waise pass hon.
> Data-plane schema se `pg_trgm` dependency hatao.

### P16: Test suite engine-parameterised
> Integration tests ko `TEST_ENGINE=postgres|mysql|sheets` se chalne layak banao, taaki har adapter pe same suite chale.

### P17-P20: Phase 2, Google Sheets (starter mode)
> P17 OAuth (`drive.file`, user ka apna account, refresh token vault me) + spreadsheet/tab layout + protected ranges.
> P18 Sheets adapter: write lock (pg advisory lock), in-memory cache, ek transaction = ek `spreadsheets.batchUpdate`, version cell.
> P19 Size caps (70% warn, 100% block), 429 backoff, 503 + inbound_buffer.
> P20 Sheets → database copy tool + concurrency tests (no oversell, no duplicate payment).

### P21-P22: Phase 3, MySQL 8
> P21 `deploy/docker-compose.dev-dbs.yml` (profiles, ek baar me ek DB; RAM dhyan me) + `db/data/mysql` migrations.
> P22 MySQL adapter, same test suite MySQL pe pass.

### P23-P24: Phase 4, Hosted Postgres add-on
> P23 Purchase pe auto provisioning (har tenant ke liye ek DB + ek user), subscription me add-on line.
> P24 Hosted DBs ka nightly backup + restore drill, size limits, "export everything".

### Baad me / user ke decision pe
- MSSQL adapter (2 GB RAM chahiye, alag machine), Mongo (demand ho to).
- Privacy policy / DPA (lawyer review, DPDP Act): code ka kaam nahi.
- Hosted add-on ki pricing, Google quota increase request.

## Verification (har prompt ke baad)
1. `./scripts/test-integration.sh` → sab pass (abhi baseline 138).
2. Prompt-specific naye tests pass.
3. BYODB wale prompts (P2-P7) ke liye: dev-stack (`./scripts/dev-stack.sh start`) pe ek doosra Postgres jod ke manual check.
4. Commit + push; `git log` me dikhe.
