# Owner ke faisle (autopilot)

Autopilot jo default lekar aage badha, ya jo kaam owner ke bina nahi ho sakta — sab yahan. Owner jab chahe badal de.

| Tareekh | Task | Faisla / default | Badalna ho to |
|---|---|---|---|
| 2026-12-18 | Saari apps | Daam placeholder (registry) | Owner daam tay kare |
| 2026-12-18 | Marketing | 200+ logon pe approval; WhatsApp 20/min, email 10/min + 400/din; nateeja 7 din | Settings |
| 2026-12-18 | Leads | Pehla native connector: Google Ads (bana) | — |
| 2026-12-18 | N11 Feedback | Ek jaisi maang: shabd / letter similarity (AI grouping baad me — platform ki apni AI key nahi) | AI key mile to `GroupSimilar` hook |
| 2026-12-18 | N11 Feedback | Idea feature board pe tabhi jab team daale (title badal sake) — kisi business ki baat doosron ko na dikhe | One Admin → Feedback |
| 2026-12-18 | N11 Feedback | Business ka owner (aur team.manage) business ke saare tickets dekhe, baaki apne | — |
| 2026-12-18 | N11 Feedback | Limits: 10 / ghanta per person, 50 / din per business; screenshot ≤1.5 MB | Code |
| 2026-12-18 | N11 Feedback | "Paid" = koi bhi active subscription; "pilot" = `tenants.settings.pilot = true` (abhi koi pilot flag set karne ki screen nahi) | — |
| 2026-12-18 | N13 Drive | DB backup Drive pe **roz**, aakhri **14 din** (pehle hafte me, 8); server pe aakhri 3 encrypted set | `KEEP` in `drive-backups.ts` |
| 2026-12-18 | N13 Drive | Logs Drive pe roz, **90 din**, alag folder "One Logs (encrypted)"; emails / phone numbers / tokens kaat ke, phir encrypt | `LOGS_KEEP` in `drive-backups.ts`, `deploy/redact-logs.py` |
| 2026-12-18 | N13 Drive | Purane backups ka archive sirf button se (ek baar; dobara dabao to naya), 14 ki ginti me nahi | One Admin → Backups |
| 2026-12-19 | N10 Helpdesk | Customer portal abhi nahi (WhatsApp / email / web form kaafi) | Baad me |
| 2026-12-19 | N10 Helpdesk | Rating dono pe ON: ticket Solved ke baad + order delivered ke baad; par jab tak rating template na chuno kuch nahi jaata | Helpdesk → Settings → Feedback |
| 2026-12-19 | N10 Helpdesk | NPS aur Google review link default band; NPS din me max 50 customers, har ek 90 din me ek baar | Settings |
| 2026-12-19 | N10 Helpdesk | Default categories + SLA (ghante, reply / solve): Delivery 4/48, Quality 4/72, Billing 8/72, Return 8/120, Question 8/48, Other 24/120; Solved → Closed 7 din | Settings |
| 2026-12-19 | N10 Helpdesk | Kharab rating = 1–2 (NPS 0–6) → naya ticket "Quality", high priority; rating ka jawab 3 din tak gina jaata hai | Settings (category) |
| 2026-12-19 | N10 Helpdesk | WhatsApp keyword / mail words khaali — sirf "Make ticket" button se ticket, jab tak business shabd na daale | Settings |
| 2026-12-19 | N10 Helpdesk | Daam placeholder ₹199 | Registry |

| 2026-12-20 | Coupons | 1–99 % coupon khatam hone ke baad subscriber normal daam pe dobara "Pay" kare (Razorpay ka plan utne hi charges ka); 100 % "hamesha" = 2099 tak trial | — |
| 2026-12-20 | Coupons / GST | 100 % = ₹0 invoice (GST ₹0); partial = GST chhoot ke baad wale daam pe — CA se pakka karein | CA |

## Owner ke bina nahi ho sakta (account / kharcha / review)
- Gmail SMTP: platform ka Gmail + App password
- Meta App Review: catalog_management, whatsapp_business_management, leads_retrieval; Leads ke liye Login for Business config ID
- Meta webhook fields (templates, leadgen)
- Google Sheets API enable; Search Console sitemap
- LinkedIn Lead Sync API apply
- 8 GB server; privacy policy / lawyer
- Platform billing chalu karna: Razorpay platform keys (key id, secret, webhook secret) — tab tak sab free
| 2026-12-29 | D-Any phase 1 | Core me customers/products ka doosra (MySQL) code nahi; PostgreSQL ke alawa har jagah data Customers/Products apps (records layer) se. Workspace MySQL tabhi jab customers+products apps me hon | `docs/d-any-design.md` §2 |
| 2026-12-29 | D-Any phase 1 | Workspace MySQL mana jab hosted store pehle se hai (data peeche na chhoote) — Move everything aane tak | Phase 3 |
| 2026-12-29 | D-Any phase 1 | Jo app MySQL nahi chalati wo workspace MySQL hone par hosted store pe | — |
| 2026-12-29 | D-Any | Migration number 034 (033 N9 ke liye rakha) | — |
| 2026-12-29 | D-Any phase 3 | "Move everything" abhi sirf MySQL 8 me (hosted / workspace MySQL / workspace Sheet se). PostgreSQL target nahi (core ka purana SQL bhi wahan jaata, khaali DB pe data gum lagta); Sheet me move nahi (apps Sheet me copy nahi karti) | `d-any-design.md` §8 |
| 2026-12-29 | D-Any phase 3 | Move ke dauran har app is workspace ke requests rokti hai (503) jab tak saari apps check na ho jaayen — beech me likha data peeche na chhoote. Fail par koi switch nahi; dobara ke liye naya/khaali database | §8 |
| 2026-12-29 | D-Any phase 3 | Kaun si app move hogi: subscribed container app jiske tables hosted DB me hain (`<prefix>schema_version`) ya jiska apna store hai; baaki apps nayi jagah khaali shuru | — |
| 2026-12-29 | D-Any phase 3 | Core ke customers/products wale purane workspace: `master_data_in_core` mana hi rahega (pehle N2 step 4 move-master-data, phir Move everything). Dono ko ek click me jodna baaki — **2026-12-30 follow-up me jod diya** | gap → done |
| 2026-12-29 | D-Any guard | Workspace store disconnect sirf `?confirm=start_empty` ke saath (warna 409 `disconnect_needs_confirmation`); "move back to hosted" abhi nahi bana | §9 |
| 2026-12-29 | D-Any phase 2 | Workspace Google Sheet sirf tab jab hosted DB me data nahi (Sheet me move nahi hota); limit 20,000 rows per tab (SDK ka maxRowsPerTab) UI me saaf likha | — |
| 2026-12-29 | D-Any phase 4 | Records me `contains` (case ignore): PG ILIKE, MySQL LOWER() LIKE, Sheets memory me. Customers search: naam contains + code starts-with, do query, merge | — |
| 2026-12-29 | D-Any phase 5 | Engine naam: `mssql` aur `mongodb` (008 me `mongo` likha tha, kabhi use nahi hua; 036 me `mongodb` kiya). Migration 036 = sab engine checks (workspace row, data_stores, moves) me mssql + mongodb | `d-any-design.md` §8 |
| 2026-12-29 | D-Any phase 5 | SQL Server: 2019+ (major 15) ya Azure SQL; TLS hamesha on (`verify` = trusted cert, `require` = self-signed ok); text NVARCHAR binary collation (keys case-sensitive, PG/MySQL jaisa); nullable unique = filtered index | §8 |
| 2026-12-29 | D-Any phase 5 | MongoDB: sirf replica set / Atlas (single server pe saaf message ke saath mana — transactions ke bina Inventory jaisi apps galat ho sakti hain). Har records transaction = Mongo transaction; write conflict par poora callback 5 baar tak dobara; `lock()` = `<prefix>_locks` me ek document | §8 |
| 2026-12-29 | D-Any phase 5 | Mongo host: Atlas `mongodb+srv://...` (SRV/TXT hum khud padhte, har member cluster ke domain me + public IP, pinned) ya `host[:port],host2[:port]`; auth database default `admin` (Atlas jaisa) | — |
| 2026-12-29 | D-Any phase 5 | Sabhi 12 container apps (customers, products, inventory, payments, whatsapp, ai, email, leads, helpdesk, workflow, marketing, webhooks) ke engines tests mssql + mongodb par pass → sab ke manifest me dono engine on. hello (dev) sirf postgres | — |
| 2026-12-29 | D-Any phase 5 | Test containers: `crm-test-mssql` (ARM server par Azure SQL Edge, x86 par SQL Server 2022) aur `crm-test-mongo` (mongo:7, ek member replica set) — test-integration.sh unhe chalata hai, crm-test-mysql jaisa chalte rehte hain | — |
| 2026-12-29 | D-Any phase 5 | Website (apps/site) me SQL Server / MongoDB abhi nahi likha (live nahi). Deploy ke saath site + guide ek saath update/deploy karna | site rule |
| 2026-12-30 | D-Any follow-up | Migration **038** (`038_move_back_hosted.sql`: `workspace_moves.to_hosted`, `workspace_moves.master`, `data_store_moves.to_hosted`) | `d-any-design.md` §10 |
| 2026-12-30 | D-Any follow-up | Purana workspace: "Move everything" khud N2 step-4 (core → Customers/Products apps) pehla kadam chalata; shuru se pehle dry-run (apps on, read-only nahi, local photos nahi); baad me kuch fail = master step undo (dono flags wapas core, apps se poochhe bina — wo requests rok ke baithi hain) | §10.1 |
| 2026-12-30 | D-Any follow-up | Move back to One = har baar NAYA hosted database `ws_<id>_<job>` (purana hosted DB stale copy rakh sakta, use nahi chhuna; copy khaali target maangti). Switch par purana hosted row disconnected par DB + login rakhe; fail par naya DB drop. Purane hosted DB ki auto-safai abhi nahi | §10.2 |
| 2026-12-30 | D-Any follow-up | Workspace PostgreSQL me/se "Move everything" ab allowed: PG me pehle core ka schema provision (`schema_version` latest), PG se nikalte waqt source outbox khali hone ka 30 s intezar (warna `outbox_pending`, kuch switch nahi). Direct PG connect pehle jaisa | §10.3 |
| 2026-12-30 | D-Any follow-up | Products search store me (name `contains` + `sku_key startsWith`), Customers jaisa. pg_trgm / FULLTEXT index nahi jode — records schema me text index ka kind nahi; plan §10.4 | §10.4 |
| 2026-12-30 | D-Any follow-up | N9b External channel messages (`ext_*`) core ke platform DB me hi; Move everything inhe nahi le jaata — gap documented, abhi nahi | §10.5 |
| 2026-12-30 | N9 | Migration number **037** (033 khaali chhoda; 032 coupons, 034–036 D-Any) | — |
| 2026-12-30 | N9 | Idempotency-Key har POST pe core me (`api_idempotency`, 1 din); sirf 2xx yaad, fail par key phir use ho sakti; replay = 200 + `Idempotent-Replay: true` | — |
| 2026-12-30 | N9 | Default: key 60 calls/min, business 20,000 calls/din, galat key 30/min per IP; signature window 5 min; log 7 din, summary 90 din; sirf method/route/status/IP/ms, body/query kabhi nahi | — |
| 2026-12-30 | N9 | Naya key form me role default `read_only`, "acts as" default banane wala khud; key koi bhi role tabhi de sakta jab uske saare permissions khud ke paas hon | — |
| 2026-12-30 | N9b | External channel ke messages core ke platform DB me (`ext_*`, crm_admin hi), 90 din; workspace ke apne database me le jaana baad me (abhi WhatsApp app jaisi alag app nahi banayi) | gap |
| 2026-12-30 | N9b | Inbound ke liye key ko `channel:write` + role me `comms.read`; status / reply ke liye `comms.send`. Web: External chats dekhna comms.read, jawab comms.send; set-up integration.manage | — |
| 2026-12-30 | N9b | Thread visibility: anjaan contact sabko (comms.read wale), customer wali chat sirf jo us customer ko dekhe (N1b scope, customer ka assigned user) | — |
| 2026-12-30 | N9b | Reply webhook: 10 s timeout, 6 koshish (1–32 min backoff), phir failed + bell (integration.manage); channel band / URL nahi = turant failed | — |
| 2026-12-30 | N9b | Helpdesk channel.message_in ko WhatsApp jaisa leta (khula ticket timeline, keyword se ticket, source `channel`); Workflow trigger "message.in" me channel any / whatsapp / external | — |
| 2026-12-30 | N9 site | `/developers` + `/openapi.json` website pe bane, saaf note ke saath ("latest release ke saath aata hai"); deploy ke saath hi live; Postman collection abhi nahi | site rule |
| 2026-12-30 | Leads forms | Condition field pe rakhi (har form + app ke add / edit me ek jaisi), form-wise alag condition nahi | — |
| 2026-12-30 | Leads forms | Chhupe field ka jawab save nahi hota; required sirf dikhne par. App me "Add lead" ab dikhne wale required fields maangta; edit me tab jab custom fields bheje (webhook / CSV / IndiaMART jaise sources pe required nahi, pehle jaisa) | — |
| 2026-12-30 | Leads forms | Public form pe sirf ek fixed script (conditions wale form pe hi), CSP hash se; bina JS saare sawaal "(only if …)" ke saath, server check | — |
| 2026-12-30 | Leads forms | Form source naam fixed list: form, website, instagram, facebook, whatsapp, qr, event, referral (rules + filter isi pe); default product naam (text), product chunna baad me | — |
| 2026-12-30 | Leads forms | Form ka person / team / stage source ke defaults se pehle; person na ho to assignment rules | — |
| 2026-12-30 | N18 | Field sales naya container app `fieldsales` (prefix `fs_`), sab engines; daam placeholder ₹299 / mahina, 14 din trial; Customers + Inventory pe depend (order + payment Inventory me hi) | price placeholder |
| 2026-12-30 | N18 | Order visit pe Inventory ke `create_order` op se (naya source `fieldsales`, externalRef = visit, ek visit ek order, salesman ka naam `created_by`), daam core pricing quote se. Payment Inventory ke `record_payment` op se (method me cash / cheque jode, provider `fieldsales`, providerRef = visit → ek visit ek payment, `recorded_by` = salesman). Payments app me cash/cheque ka op nahi tha, isliye ledger wala Inventory op | — |
| 2026-12-30 | N18 | Location: app frame sandbox me hai, isliye shell `crm.locate()` deta hai (sirf `fieldsales` ke liye, browser ek baar poochta hai); accuracy (m) save. Default: location zaroori (setting se band), duri ki seema 200 m (setting), dukaan ki jagah pehle achhe check-in (±100 m tak) se save, manager badal / hata sakta | — |
| 2026-12-30 | N18 | Map: sirf OpenStreetMap links (koi key / kharcha nahi), live map tile nahi; shell ke safe links me `www.openstreetmap.org/?mlat=&mlon=#map=` joda | low cost |
| 2026-12-30 | N18 | Photo abhi nahi: Drive upload sirf core ke products ke liye hai, apps ke liye koi raasta nahi; schema me `photo_drive_id` rakha, baad me core ka "app file → business ka Drive" op banega | gap |
| 2026-12-30 | N18 | Visibility module `fieldsales` (N1b): salesman apna, TL team, owner sab — visits, beats, attendance, targets, CSV sab pe. Beat jiska salesman nahi wo sirf planners ko. Target sirf apne neeche walon ka (khud ka nahi, owner ke alawa) | — |
| 2026-12-30 | N18 | Check-in: dukaan salesman ke beat pe ho ya core ke customers scope me dikhe; din shuru kiye bina check-in nahi; ek waqt me ek khula visit; din khatam tab jab visit band. Door check-in pe bell `fieldsales.report` walon ko (din me ek group) | — |
| 2026-12-30 | N18 | "Naya dukaan" = core me naya customer (salesman ko assigned), `core:customers_write`; target ke "new shops" me wahi ginte. Missed = aaj / beete din ke beat ki dukaan jahan us salesman ka visit nahi; future din kabhi missed nahi | — |
| 2026-12-30 | N18 | Offline nahi (N12 Android app ke saath). Workflow triggers (visit.checked_in / visit.completed) abhi Workflow app me nahi jode — events bus pe jaate hain, baad me trigger | gap |
| 2026-12-30 | N16 P1 | E-invoice ka pehla hissa bina GSP: official JSON download → subscriber free portal (einvoice1.gst.gov.in) pe upload → result JSON import; QR PDF pe hum khud banate hain. Har workspace ki apni setting (on/off, AATO band) | — |
| 2026-12-30 | N16 P1 | HSN: warning hamesha; invoice rokna sirf jab e-invoice on ho aur buyer ke paas GSTIN ho (B2B). Band <5 cr = kam se kam 4 digit, upar = 6 | CA |
| 2026-12-30 | N16 P1 | Customer billing/shipping address aur product ka goods/service + UQC + cess Inventory ke apne tables me (core / Customers / Products ka schema nahi badla, core migration nahi). Customers app me address screen bane tab move | gap |
| 2026-12-30 | N16 P1 | Round-off default band (purane invoices jaise); on karne pe rupaye tak (half up). Cess = product ka cess % × taxable, invoice total me judta hai (order total me nahi) | CA |
| 2026-12-30 | N16 P1 | Shipping charge e-invoice me ValDtls.OthChrg (bina GST) — jaise ab invoice pe hai; alag GST line baad me (CA se pakka karein) | CA |
| 2026-12-30 | N16 P1 | Credit note: invoice ke against, line + qty (ya poora baaki), GST anupaat me ulta, series CRN-00001, ledger credit; poora credit + pehla note ho to shipping bhi. IRN wala invoice void nahi — pehle portal pe 24 ghante me cancel karke yahan record, warna credit note | — |
| 2026-12-30 | N16 P1 | Schema (INV-01 v1.1) official page se verify nahi ho paya (NIC/GST site is server se nahi khuli) — pehli asli upload se pehle schema excel se milana hai | owner/CA |
| 2026-12-30 | N17 P1 | Tally pehla hissa = file export (do XML: masters, vouchers), subscriber / CA Gateway of Tally → Import se daale; koi install / fee nahi. Har workspace ki apni Tally settings | — |
| 2026-12-30 | N17 P1 | Default ledger naam: Sales, Output CGST/SGST/IGST/Cess, Round Off, Freight Charges, Cash, Bank (UPI + gateway bhi Bank); party ledger "Naam (code)" Sundry Debtors me, bill-wise; mode item invoice; account/GST ledgers masters me (Tally me ho to ignore duplicates) | CA |
| 2026-12-30 | N17 P1 | Void invoices export me nahi (Tally me "cancelled voucher" nahi bhejte); pehle bheja hua baad me void ho to warning, CA haath se cancel kare | CA |
| 2026-12-30 | N17 P1 | Dobara bhejna: default "since last export"; range me pehle bheje documents ho to 409, confirm karke hi. REMOTEID / Alter nahi bheja (re-import behaviour official page pe nahi mila) — Tally me pehle delete karo | safe default |
| 2026-12-30 | N17 P1 | Ek export me max 5,000 documents; ek bhi galat (Dr ≠ Cr, naam khaali) to poora export ruk jaata, plain error list. Export sirf wo kar sakta jo saare customers dekhta ho (invoice.read + payment.read) | — |
| 2026-12-30 | N17 P1 | Receipt voucher number `RCPT-` + payment id ke aakhri 10 akshar (payment ka apna number nahi); shipping Freight ledger pe bina GST (invoice jaisa) | CA |
| 2026-12-30 | N17 P1 | GST tags (stock item / ledger) official page se pakka nahi — pehle TallyPrime Educational pe test, tab subscribers ko "final" bolna | owner/CA |
| 2026-12-30 | N8 | AI operator ke default: AI on, Connected AI apps on, 200 AI calls/din (poora business; chat ka har round + MCP ka har tool call = 1), sab "auto" band (har badlav pe "Yes"). Owner auto chalu kar sakta: naye records, badlav, ek vyakti ko message, order/payment ek rakam tak | Settings → AI |
| 2026-12-30 | N8 | Hamesha confirm (auto se bhi nahi): 2+ logon ko message (bulk), export, delete; aur customer/lead/ticket ka text padhne ke baad usi run me (MCP: 15 min tak) har write. Order ka auto sirf jab One ke daam se total pata ho aur seema ke andar | — |
| 2026-12-30 | N8 | AI ke liye band (tool hi nahi + URL guard): roles, billing, API keys, passwords, team, business delete, data move, AI settings, OAuth. Pending card 30 min me expire | — |
| 2026-12-30 | N8 | MCP: confirm wale tools "pending" + One ka link lautate hain, approval One (AI assistant → Waiting for you) me hi; MCP elicitation nahi (AI app khud jawab de sakti). Stateless Streamable HTTP (POST JSON, GET 405), protocol 2025-11-25 / 06-18 / 03-26 | §mcp guide |
| 2026-12-30 | N8 | OAuth: public clients (PKCE S256, client secret nahi), dynamic registration har kisi ke liye (redirect https ya localhost), access 1 ghanta, refresh 30 din (har baar naya; purana dobara = poora connection band), code 10 min ek baar. Scopes one.read / one.write / one.messages; consent par jo business khula ho wahi. Jodne ke liye `ai.use` permission; owner / integration.manage sabke connection dekh + hata sakta | — |
| 2026-12-30 | N8 | AI operator ke liye AI assistant app (subscriber ki apni key) zaroori; key nahi → "No AI key yet" saaf message, kuch nahi hota. MCP ko AI app/key nahi chahiye (Claude/ChatGPT khud model hai), par AI calls/din ki seema wahi | — |

## N12 One Team Android app — build defaults (agent, 2027-01-02; owner badal sakte)
| Kya | Default liya | Kyon / kab badle |
|---|---|---|
| Shell | Capacitor 9, live site `https://one.thecolloidal.com/app` WebView me (offline page), Java native code | ek code base; iOS baad me |
| Package / naam | `com.thecolloidal.oneteam`, "One Team", icon web wala "1" | — |
| Builds | `team` (APK: call log, recordings, update check) / `play` (ye teeno hataye) | Play ki Call Log policy |
| Call tracking | business me default **band**; admin (`calls.settings`) chalu kare; phir bhi har person consent de | privacy |
| Pehli sync | sirf consent ke baad ki calls (purani history kabhi nahi) | — |
| Kaun dekhe | apni calls hamesha; dusron ki `calls.read` + "Kya dikhe" → Phone calls (naya core module); naye businesses me salesperson / manager / read-only / admin ke paas `calls.read` | purane businesses: Roles me dena |
| Match kram | lead (jo person dekhta, sabse naya) → customer (jo dekhta) → unknown; private number = "private" | — |
| Customer call | core customers: customer notes me "📞 Incoming call, 40s (phone)" (+ recording link); Customers app wale: sirf Calls list | Customers app me notes op baad me |
| Anjaan number | Calls list me rakhein (setting se band); "+ Lead" Leads app ke `wf_lead` se, person ke haq se | — |
| Recordings | sirf phone ke recorder ki files; ek folder SAF se; 25 MB tak; audio types; Drive folder "One – Call recordings – <business>" (product photos wala Drive connection); upload Wi-Fi only default; 8 koshish / 3 din | — |
| Background auth | device key (`odk_…`, sirf hash rakha), sign-out / remove pe band; login token background me nahi | — |
| Push | FCM HTTP v1, service account env me; bell jinhe dikhe unhi ko; na ho to sirf bell | — |
| Update | `/v1/mobile/update` env se; browser me download khulta hai (REQUEST_INSTALL_PACKAGES nahi) | — |
| Version | tag `mobile-vX.Y.Z` = versionName, run number = versionCode | — |

## N3 Accounts (owner 2026-12-31: "tumhare saare sujhav sahi hain")
- Vendors: separate list, optional link to a customer.
- Install: back-fill old Inventory invoices from the books start date chosen at setup.
- Stock value: closing stock typed by hand per period in v1; automatic later.
- TDS: v2, not v1.
- CA: invited per workspace (one email = one user); multi-client view later.
- Pricing: Accounts is its own paid app.

### N3 build defaults (agent, 2026-12-31 — owner ke "sab sujhav sahi" ke andar)
| Kya | Default liya | Kyon / kab badle |
|---|---|---|
| Daam | ₹399 / mahina placeholder, 14 din trial, `dependsOn` khaali (expenses akela chalta; auto journal Inventory hone par) | price placeholder |
| Inventory se padhna | Inventory me naye read ops `accounts_docs` (ids ya date range, 500 tak per page) + `accounts_totals` (Checks), scope `inventory:read`; Inventory ka koi data nahi badla | — |
| Ek document ek baar | `source_posts` key `inv:<id>` / `pay:<id>`; void / IRN-cancelled = ek reversal (cancel ke baad void bhi ho to dobara nahi) | — |
| Fail | event log me failed, ek din me ek grouped bell (`accounts.post` wale), Retry / Retry failed / Rebuild; setup se pehle aaye events "waiting", setup + Rebuild pe post | — |
| Rebuild | books start (ya baad ki date) se aaj tak; jo missing hai post, jo void / IRN-cancelled hua uska reversal; auto voucher dobara nahi banaye (plan me "recreate" tha — churn se bachne ke liye sirf sync) | — |
| Receipt ledger | cash → Cash, baaki (UPI, cheque, bank, gateway, manual) → Bank; setting se badle | — |
| Shipping / round-off | Freight Charges (Direct Incomes, bina GST, Inventory jaisa) / Round Off (Indirect Expenses) — N17 ke naam | CA |
| Sales ledger | ek "Sales" (GST rate-wise Sales ledger nahi) | baad me option |
| Auto voucher ki galti | Accounts me reverse nahi hota — Inventory me credit note / IRN cancel + void karo | — |
| Lock | manual post / reverse / closing stock / openings lock date tak mana; auto post pehle khule din pe note ke saath; unlock sirf owner/admin (role `owner`/`admin` ya `*`), reason zaroori | — |
| B2CL seema | ₹1,00,000 (inter-state, unregistered; 1 Aug 2024 se — official se verify nahi), setting | CA |
| GSTR-1 JSON | offline tool layout (gstin, fp MMYYYY, version "GST3.2", b2b / b2cl / b2cs / cdnr / cdnur / hsn {hsn_b2b, hsn_b2c} / doc_issue); credit note B2CS ke against b2cs me minus; **official page se verify nahi hua** | owner/CA — pehli upload se pehle |
| GSTR-3B | blocked 17(5) ITC 4(A)(5) me dikhaya aur 4(B)(1) me reverse; RCM 3.1(d) + 4(A)(3) | CA |
| Tally | Accounts ke apne vouchers (bill, expense, vendor payment, journal, contra, reversal); Inventory wale default bahar (setting / `includeInventory=1`) | — |
| Closing stock | haath se har period end; na ho to opening stock maana + warning | v2 automatic |
| CA | alag system role nahi bana (core migration nahi): owner custom role "CA" banaye (accounts.read + accounts.export); notes CA bhi likh sakta | — |
| Bill photo | abhi nahi — apps ke liye Drive upload op core me nahi; `photo_drive_id` column taiyar | gap |
| Kya dikhe | Accounts ka N1b module nahi — reports poore business ke; sirf Accounts permissions wale dekhte | — |
| Excel | SpreadsheetML (.xls, bina library) + CSV (formula guard); PDF reports baad me | — |

