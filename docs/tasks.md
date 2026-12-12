# Task list v2: CRM ko "apps marketplace" me badalna + BYODB

## Context
User ne product ka model badla hai (2026-11-28):
- **Login / workspace free hai.** Shuru me kuch nahi milta: Customers, Products, Orders sab **paid apps** hain.
- Har app ki **monthly subscription** (Razorpay Subscriptions). Integrations (WhatsApp, Razorpay, AI…) bhi paid apps hain, aur har app ke saath **setup guide** milegi.
- **Har app ka alag Docker container** (ek app = ek container, saare tenants share karte hain). App ki functionality usi container me rahegi.
- **Database customer chunega:** Google Sheet ya koi bhi DB. Wo chahe to saare apps ke liye ek DB rakhe, ya kisi app ke liye alag DB.

**Abhi code me kya hai (reuse hoga):**
- `modules/plugins/catalog.ts` + `gate.ts`: 5 apps (inventory, whatsapp, ai, payments, webhooks) on/off hote hain `tenants.settings.plugins` se; route gate 403 deta hai. Customers/products/orders/invoices "core" hain (free). Isko entitlement + billing wale marketplace me badalna hai.
- `modules/datastore/*`: per-tenant DB routing (Postgres), vault, safety checks, schema install. Isko per-(tenant, app) banana hai.
- `events/outbox.ts` + pg-boss worker: apps ke beech events ke liye reuse.
- `db/migrations/003_billing.sql`: `plans`, `subscriptions`, `saas_invoices` already hain.
- Tests: 138/138 pass (baseline).

**Zaroori design faisle (plan me shamil):**
1. Apps ek dusre ki tables kabhi nahi padhte. Baat sirf **internal API** (service token) aur **events** se hoti hai.
2. App dependencies: Orders → Customers + Products; Invoices → Orders; Inventory → Products; WhatsApp ordering → Orders; Online payments → Invoices. Marketplace pehle dependency kharidne ko bolega.
3. Order + stock ek transaction me nahi ho sakte (alag containers) → **hamesha saga** (stock reserve, fail ho to order cancel). Tay 2026-11-28: same DB me bhi saga, kyunki do containers ek transaction share nahi kar sakte.
4. RAM: ~9 app containers × ~150 MB + core/web/postgres ≈ 3.5 GB. 4 GB server pe bahut tight hai → saare apps live hone se pehle **8 GB server** chahiye. Tab tak dev/test me kuch apps hi chalayenge.
5. Migration "strangler" tareeke se: purane routes tab tak chalte rahenge jab tak us app ka container ready na ho. Live site beech me nahi tootegi. Purana demo data discard (pehle se tay).

## Har prompt ke niyam
Tests chalao (`./scripts/test-integration.sh` ya `TEST_FILES=...`), naye tests jodo, docs update, commit + push. Secrets badle to
`deploy/backup-secrets.sh`. Live deploy sirf user ke bolne pe.

---

## A. Pehle data safety
- ✅ **P1 (done 2026-11-28): DB backup theek karo.** `deploy/backup.sh`: `/data/crm.env` padho, `docker exec crm-postgres pg_dump -Fc`, files tar, SHA256, 14 din retention, systemd timer. `pg_restore --list` se verify. `restore.sh` check.

## B. Foundation (free core + marketplace)
- ✅ **P2 (done 2026-11-28, `docs/apps-architecture.md`): Architecture doc.** `docs/apps-architecture.md`: core vs apps, app manifest, internal API/events, DB choice per app, saga, billing flow, Docker layout, RAM plan, migration order. `docs/byodb-design.md` ko isse link karo.
- ✅ **P3 (done 2026-11-28; Postgres adapter only, core-side endpoints come in P5/P7/P8): App SDK (`packages/app-sdk`).** Manifest type (slug, naam, price, dependencies, permissions, routes, events, UI, guide), core se aaye JWT/service token verify, tenant context, `TenantStore` (DB access, engine adapter se), migrations runner per engine, event publish/subscribe, internal API client. Ek "hello" sample app + tests.
- ✅ **P4 (done 2026-11-28; billing transitions come in P6): App registry + entitlements.** Core me `apps` catalog (manifest se) + `app_subscriptions` (tenant, app, status: trial/active/grace/cancelled, period_end). `PluginGate` ko entitlement gate se badlo. Nayi signup pe koi app nahi. Dependency check.
- ✅ **P5 (done 2026-11-28; CORE_SIGNING_KEY goes into /data/crm.env at deploy): Gateway / routing.** Core API `/v1/apps/<slug>/*` ko app container pe proxy kare (auth + entitlement check core me, phir signed internal header). Caddy config. Timeout, app down ho to clear 503.
- ✅ **P6 (done 2026-11-28; placeholder prices; needs platform Razorpay keys + CA check before going live): SaaS billing (Razorpay Subscriptions, platform ka account).** Har app ka plan, checkout, webhook se subscription status, grace period (jaise 7 din) phir app read-only/band (data safe), `saas_invoices` (GST ke saath), billing page. Tests with fake Razorpay.
- ✅ **P7 (done 2026-11-28; container apps only; starter store P31 needed before P11): Per-app database choice.** `data_stores` me `app_slug` (NULL = workspace default). App install karte waqt: "workspace DB use karo" ya "is app ke liye alag DB/Sheet". `DataRouter` → per (tenant, app). UI.
- ✅ **P8 (done 2026-11-28): Apps ke beech communication.** Internal API service tokens, events (outbox → pg-boss → subscribing apps), saga helper (reserve/confirm/compensate) for cross-DB operations. Tests: same-DB aur alag-DB dono.
- ✅ **P9 (done 2026-11-28; iframe bridge not yet tried in a browser): UI shell + App Store.** Nav sirf installed apps dikhaye. Empty workspace pe "App Store se app add karo". App Store page: price, kya milega, dependencies, guide, Buy/Cancel. Har app container apna UI bundle serve kare, shell use load kare.
- ✅ **P10 (done 2026-11-28): Docker/deploy layout.** Har app ka Dockerfile (common base image, chhota), compose me per-app service + memory limit, dev script jo chune hue apps hi chalaye.

> **Kram badla (2026-11-28):** P31 (platform starter / hosted Postgres) P11 se pehle banega, kyunki container app ko har workspace ke liye ek database chahiye (P7).

## C. Apps nikalna (har app ek prompt; har ek me: code `apps/<slug>` me, apna container, apni migrations, SDK se DB access, portable SQL (app-side UUID, `RETURNING`/`similarity()` nahi), events, UI bundle, guide, price, tests)
- ✅ **P11 (done 2026-11-28, badla hua): Customers core me hi rahega** (user ka faisla: shared master data, sab jagah accessible). Container me nahi nikala; iski jagah apps ke liye `/internal/core/customers` API (SDK `client.customers`, scopes `core:customers_read/_write`) aur `customer.created/updated/deleted` events. Customers ka App Store subscription waisa hi.
- ✅ **P12 (done 2026-11-28, badla hua): Products bhi core me hi** (user: Customers jaisa). Catalog, price lists aur pricing engine core me; apps ke liye `/internal/core/products` (scopes `core:products_read/_write`, stock columns nahi) aur `/internal/core/pricing/quote` (`core:pricing_read`; customer ki asli price, engine se), `product.created/updated/deleted` events (price change me purani price bhi). SDK: `client.products`, `client.pricing.quote`.
- **P13–P15 (badla, user 2026-11-29): ek "Inventory" container app** = stock + orders + GST invoices + payments record + ledger, ek DB, ek transaction (saga nahi). App Store me Orders aur Invoices alag apps nahi rahenge. Customers/Products core me (API se). Hisse:
  - ✅ **13a (done 2026-11-29)** `apps/inventory`: manifest (prefix `inv_`), portable migrations, stock + orders (pricing core quote se, credit limit) + invoices (GST, numbering) + payments/allocations + ledger, apni routes; SDK tests.
  - ✅ **13b (done 2026-11-29)** core se business profile ki internal API (seller GSTIN/state invoices ke liye); Inventory ki internal ops (create order, record payment, ledger/outstanding) WhatsApp/AI/payments ke liye.
  - ✅ **13c (done 2026-11-29)** UI: orders, invoices, stock screens Inventory app se (gateway ke through). Payment link button 13d/P16 me (Payments app ka kaam).
  - ✅ **13d (done 2026-11-29)** core ke WhatsApp bot, AI, Razorpay webhook, workspace counts ko Inventory ki API pe le jana; product.created se stock row.
  - ✅ **13e (done 2026-11-29)** App Store: orders+invoices ko inventory me milana, subscriptions migrate, dependencies (WhatsApp/Payments → Inventory).
  - ✅ **13f (done and live 2026-11-29)** deploy (container + keys), purane core routes 410, purana demo data P20 (2026-12-01) me hata diya (backup me hai).
- ✅ **P16: Online Payments (built and live 2026-11-29)** (Razorpay connect, payment links, webhook) + setup guide (`docs/guides/online-payments.md`)
- ✅ **P17: WhatsApp Business (built and live 2026-11-30)** (Meta webhook, bot, chats) + setup guide (`docs/guides/whatsapp.md`)
- ✅ **P18: AI Assistant (built and live 2026-11-30)** (BYOAI gateway, proposals) + key setup guide (`docs/guides/ai-assistant.md`)
- ✅ **P19: Webhooks / Connect other tools (built 2026-11-30, live 2026-12-01)** + Zapier/Make/n8n guide (`docs/guides/connect-other-tools.md`)
- ✅ **P20 (built and live 2026-12-01): Purana code hatao.** Saare apps nikal gaye to core se purane modules/routes/tables hatao; core me sirf login, workspace, billing, marketplace, data stores aur master data (Customers, Products + pricing) bache.

## D. Database adapters (SDK me, har app ko milenge)
- ✅ **P21 (built and live 2026-12-01): Postgres adapter final** (abhi ka routing SDK me) + migrator/runtime alag users + health monitor + circuit breaker.
- ✅ **P22 (built 2026-12-02): Google Sheets connect** — OAuth (`drive.file`, user ka apna Google account) + tab layout.
- **Faisla (user, 2026-12-02): har app har database pe chale** — Google Sheet, Postgres, MySQL, ya jo bhi DB customer khud de. Isliye apps ab seedha SQL nahi likhenge: SDK me ek **portable data layer** ("records") hoga, aur har engine ka apna adapter. (Pehle socha tha ki Sheets ke liye har app me Postgres-in-WASM (PGlite) chalaye; naapa to ~430 MB per process nikla, isliye nahi.)
  - ✅ **R1 (built 2026-12-02): SDK records layer + Postgres** — schema code me (tables, columns, types, primary/unique keys, versions), portable API (get, find with filters/order/limit, count, insert, update, delete, claim-for-processing, row lock), migrations schema se generate; SDK ka bookkeeping (outbox, events dedupe, once/idempotency, sagas) bhi isi pe. Same tests.
  - ✅ **R2 (built 2026-12-02): Google Sheets adapter** — per-workspace cache, write lock, ek `batchUpdate` per transaction (atomic), unique keys memory me check, size caps (70% warn, 100% block), 429 backoff, hand-edit detection (revision cell). Fake Google pe wahi tests.
  - ✅ **R3 (built 2026-12-03): MySQL adapter** — MySQL 8 (mysql2, TLS), `$n`→`?`, VARCHAR for indexed text, exact decimals, GET_LOCK per database, breaker; test MySQL 8.4 container in `test-integration.sh`; same records contract + events tests pass.
  - **R4-R8: apps port** — Webhooks, Payments, AI, WhatsApp, Inventory (sabse bada) ek-ek karke records layer pe; har app ke tests har engine pe.
    - ✅ **R4 (built and live 2026-12-03): Webhooks** — records schema (v1 = purana 001_init, purane stores bina badlav chalte hain), koi SQL nahi; Postgres, MySQL, Sheets teeno pe same test pass.
    - ✅ **R5 (built and live 2026-12-03): Payments** — records schema (v1 = purana 001_init), gateway events Razorpay event id pe keyed; teeno engines pe test pass. SDK me `testEngines()` helper.
    - ✅ **R6 (built 2026-12-06, live 2026-12-07): AI** — records schema (v1 = purana 001_init), limits count/sum se, usage per day app me group; teeno engines pe test pass.
    - ✅ **R7 (built 2026-12-07): WhatsApp** — records schema (v1 = purana 001_init, v2 = queued index), conversation per number named lock se, receipts sirf aage; teeno engines pe test pass.
    - ✅ **R8 (built and live 2026-12-08): Inventory** — records schema (v1 = purana 001_init); SDK me `date` type; stock / invoice / numbers ke niyam app me lock ke saath; teeno engines pe poora business flow test pass. Ab har app har database pe.
  - ✅ **R9 part 1 (built and live 2026-12-09): shop ka apna MySQL** (app ke Database panel se; Postgres jaisi suraksha, pinned address + TLS naam check) + **engine matrix** (`TEST_ENGINES`).
  - ✅ **R9 part 2 (built 2026-12-09): data move tool** (P30 bhi isi se poora) — app ke Database panel me **Move data**: Sheet / hosted / workspace / apna DB → khaali Postgres ya MySQL 8. App copy karta hai, har table ki rows + checksum dono taraf milata hai, tabhi switch; copy ke dauraan us workspace ke requests 503 `datastore_moving`; purana data delete nahi hota; target me data ho to refuse (kuch switch nahi). Migration 022 `data_store_moves`. Live 2026-12-09.
  - Baad me: MSSQL, Mongo adapters isi API pe.

## E. Reliability (BYODB ke bache kaam)
- ✅ **P28 (built 2026-12-09, live 2026-12-10): inbound buffer** — app ya workspace ka DB down ho to WhatsApp / Razorpay events core me encrypted rakhe jaate hain (sender ko 200), worker 15 s pe order me deta hai (backoff 30 s → 10 min); doosre workspaces nahi rukte; galat signature ab bhi refuse; 72h baad payload hata ke bell notification. Migration 023 `inbound_buffer`.
- ✅ **P29 (built 2026-12-09, live 2026-12-10): Webhook payload purge** — delivered / give-up pe payload turant hat jaata hai; 72h se pending delivery give up (payload hata ke); 30 din purani log rows delete. Teeno engines pe test.
- ✅ **P30: Data move tool** — R9 part 2 me bana (2026-12-09).

## E2. WhatsApp for every subscriber
- ✅ **P33 (built 2026-12-03, live 2026-12-04): WhatsApp Embedded Signup** — "Connect with Facebook": Facebook ka popup, business apna WhatsApp account aur number chunta hai. Server code ko business token me badalta hai, Meta se check karta hai ki number usi ne diya hai, app subscribe + number register (PIN vault me, app ko nahi milta), disconnect par unsubscribe. Migration 018: disconnect ke baad number dobara jud sakta hai. Nakli Meta ke saath tests. **Live ke liye user ki taraf se:** business verification, Tech Provider (Independent), Advanced Access (`whatsapp_business_management`, `whatsapp_business_messaging`), Facebook Login for Business ki Configuration (WhatsApp Embedded Signup) → `META_ES_CONFIG_ID`, JS SDK allowed domain `one.thecolloidal.com`.

- ✅ **P34 (built 2026-12-04, live 2026-12-08 via a separate login app; open to everyone after its App Review): Sign in / Sign up with Facebook** — login page par "Continue with Facebook". Server token ko Meta se check karta hai (debug_token: valid + hamare app ka, appsecret_proof ke saath /me). Naya person: business name maang ke account + workspace (email Facebook se confirmed, password nahi). Pehle se juda Facebook: seedha login. Jis email ka account pehle se hai use kabhi apne aap nahi jodte (account takeover se bachav): password se login karne ko kehte hain. Migration 019 `user_identities`. **Chalu karne ke liye:** WhatsApp App Review pass hone ke baad Facebook Login for Business me doosri Configuration (User access token, `public_profile` + `email`) → `META_LOGIN_CONFIG_ID`, aur `email` ke liye Advanced Access review. Abhi ke review me likha hai ki hum Facebook se sign-in nahi karate, isliye tab tak band.
- ✅ **P35 (built 2026-12-06, live 2026-12-07): Sign in / Sign up with Google** — login page par Google ka "Sign in with Google" button (Google Identity Services). Server ID token ko Google ke tokeninfo se check karta hai: hamare client id ke liye, Google ka, expire nahi hua, email verified. Baaki Facebook jaisa (business name se signup, purane email ka takeover nahi). Migration 020. **Chalu karne ke liye:** Google Cloud me OAuth client (Web application; JavaScript origin `https://one.thecolloidal.com`) → `GOOGLE_CLIENT_ID` (wahi client Google Sheets ke liye bhi). **2026-12-10:** jo email Google ka hi hai (Gmail, ya company Workspace jiska `hd` email ke domain se mile), uska Google account pehle se bane password wale account se jud jaata hai (ek user, ek Google account); baaki emails pe purana niyam (takeover se bachav). Password reset abhi nahi hai. Live 2026-12-10 (api, worker aur saare apps ke saath: SDK ka "app hata to workspace bhoolo" fix bhi). Rollback: images `*:before-glink-20261210`, backup `/data/backups/db/20261210-164742`.
- Baad me: Settings me "Connect Facebook" (password wale account ko Facebook se jodna).

- ✅ **P36 (built and live 2026-12-07): Notification center + live WhatsApp chats** — shell me 🔔 (aaj / pehle, unread count, mark read, desktop alerts opt-in); apps `core:notify` se bhejte hain; WhatsApp ka naya message = ek notification per chat (count ke saath), sirf jinhe wo chat dikhni chahiye; chats screen apne aap update (list 5 s, khuli chat 3 s), deep link `/c/<id>`. Migration 021.

## E3. Free UPI collection (owner's spec, 2026-12-10)
- ✅ **P37 (built and live 2026-12-10): UPI collection** — har dukaan apni UPI ID (Online payments → UPI settings); invoice pe "UPI request": payment page `/pay/<signed token>` (QR, Pay using UPI button: GPay / PhonePe / Paytm, copy UPI ID / reference), customer UTR bhejta hai, dukaan bank statement dekh ke Approve / Reject; tabhi invoice paid (Inventory record_payment, method upi, UTR ek hi baar). WhatsApp: 24h window me app se, warna wa.me. Dashboard + filters, har badlav ka history. Records tables (Postgres / MySQL / Sheets). Plan `docs/upi-collection-plan.md`, API `docs/upi-collection-api.md`. Automatic verification baad me (gateway / bank provider; Cashfree + PayU branch `wip/gateways-cashfree-payu` pe).
  - ✅ **Kai UPI ID (2026-12-10):** 10 tak, ek default; request banate waqt chuno (invoice window me "Pay into"); har request apni UPI ID ki copy rakhti hai (ID badle / hate to bheja link nahi badalta); purani ek-ID settings apne aap pehli ID ban jaati hai; dashboard me UPI ID filter.

## E4. WhatsApp catalog (2026-12-10)
- ✅ **P38 (built 2026-12-10, live 2026-12-11): WhatsApp catalog + orders from it** — Products pe photos (JPEG/PNG ≥ 500×500, ≤ 5 MB, 10 tak; signed public link `/api/v1/media/<token>`) — **2026-12-11 (owner): photos business ke apne Google Drive me** (drive.file, folder "One – Product photos – <business>", hamare server pe koi photo nahi, sirf Drive file id; link Drive se laake deta hai; hatane pe Drive trash; jodte waqt aur upload pe saaf note; migration 024 `oauth_states.purpose`); **Drive wala tareeka live 2026-12-11** (api, worker, web; migration 024 pehle copy pe): Google available, Drive ke bina upload saaf mana, connect Google pe sirf drive.file + hamara callback, Google window me mana karne pe Products pe wapas; check workspace hata diya. Rollback: images `*:before-drive-20261211`, backup `/data/backups/db/20261211-092749`. Asli Google account se pehla connect + upload user karega. WhatsApp app me "WhatsApp catalog" page: catalog id, "Sync now" (Meta `items_batch`: daam GST samet, photos, wa.me link; bina photo wale nahi; badlav nahi to dobara nahi; delete hue products hatate hain), product badalne pe apne aap sync (product.* events). Catalog se aaya cart (`order` message) → Inventory order (customer ka apna daam, GST, stock, credit; ek message = ek order). Chat me 12 ank ka UTR → us customer ki khuli UPI request pe "Check UTR" (approve tabhi paid). **2026-12-12: subscriber ke liye sab One kare** (owner): "Connect with Facebook" popup se catalog (Embedded Signup config me Catalogs asset + `catalog_management`; popup `business_id` + `catalog_ids` deta hai) → chuna hua catalog, warna One subscriber ke business me "One – <naam>" banata hai (`POST /{business_id}/owned_product_catalogs`) → number pe catalog + cart chaalu (`whatsapp_commerce_settings`) → pehla sync apne aap (`catalog_sync`). Catalog ID haath se sirf Advanced. **Kami:** catalog ko WABA se jodne ka API Meta docs me nahi mila (popup se judta hai ya nahi, asli test se pata chalega). **Platform owner (ek baar):** `catalog_management` + `whatsapp_business_management` Advanced Access (App Review), app Publish. **Live 2026-12-12** (api, worker, web, WhatsApp app): popup config available, catalog page says connect first, bad catalog id 400, made-up popup code refused and nothing saved; check workspace deleted. Rollback: images `*:before-escat-20261212`, backup `/data/backups/db/20261212-063147`. Asli popup + catalog test user karega. Purana: Commerce Manager me catalog banana + WhatsApp account se jodna, system user ko catalog access; Meta app ko `catalog_management` / `business_management` (App Review ho sakta hai); permanent token.
  - Live 2026-12-11 (api, worker, web, WhatsApp, Payments; the Home counts fix too). `/data/files` was root-owned while the api runs as uid 1000: given to 1000:1000 (750) before deploying, else every photo upload would have failed. Checked with `Deploy Check Catalog (test)` (deleted afterwards): small photo refused, upload through Caddy + web, public address 200 / changed 404, product carries photo, catalog page + clear refusal before set-up, a made-up number + a cart webhook signed with the platform secret → ORD-00001 at the server price ₹210.00. After deleting the check workspace the apps stopped asking for it by themselves within ~40 s (the SDK forget fix). Rollback: images `*:before-catalog-20261211`, backup `/data/backups/db/20261211-023920`.

## F. Hosted DB + guides
- ✅ **P31 (done 2026-11-28, before P11; size limit reported, not enforced; price open): Hosted Postgres add-on** (paid app): auto provisioning, backups, export.
- ✅ **P32 (built 2026-12-09, live 2026-12-10): Guides** — website pe `/guides` (www.thecolloidal.com/guides): Your database (naya), Google Sheet, WhatsApp, Online payments, AI assistant, Connect other tools. Wahi `docs/guides/*.md` build ke waqt page bante hain; team ke hisse `<!-- team -->…<!-- /team -->` me, publish nahi hote (build ruk jaata hai agar team wali cheez bahar reh gayi). App Store me har app pe "Read the full setup guide", Database panel me Guide link. Purane status notes hataaye.

## Baad me / user decision
- Password reset ("password bhool gaye", email pe link): user ne 2026-12-10 ko kaha abhi nahi; Google / Facebook se login hai, zaroorat padi to banayenge.
- UPI pushti apne aap (personal UPI ID ke liye bhi): bank ka credit SMS / email padh ke rakam + UTR se request milana ("Bank confirmed", pehle ek-tap approve). Raaste: (1) Android pe SMS forwarder app → hamara webhook (jaldi), (2) apna APK (QR se jodna, sirf bank sender ID wale "credited" SMS), (3) bank alert email forward (DKIM check). iPhone pe SMS nahi. User ne 2026-12-10 ko kaha baad me; shuru karne pe user ke bank ka ek credited SMS ka format chahiye.
- App prices tay karna. MSSQL/Mongo adapters. 8 GB server kab lena hai. Privacy policy / DPA (lawyer, DPDP Act). Google quota increase.

## Verification (har prompt)
1. `./scripts/test-integration.sh` sab pass (baseline 138; app nikalne pe tests app ke saath move honge).
2. Naye tests pass. App prompts me: app container alag chala ke gateway se e2e test.
3. Commit + push.
