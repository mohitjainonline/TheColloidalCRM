# Free UPI Payment Collection: technical plan (for approval)

Status: **approved by the owner and built 2026-12-10** (open points decided as proposed: no QR upload in v1, full balance by default with part amounts allowed, 7 days, approval by `payment.record`). API: `docs/upi-collection-api.md`.

## 1. What exists today (analysis)

| Need in the spec | Where it is today | Reuse |
|---|---|---|
| Subscriber (merchant) | core `tenants` = workspace; login + roles + permissions in core (`identity`) | yes: SubscriberId = workspace (tenant) id |
| Customer name / mobile | core Customers (`business_name`, `whatsapp_number`), read by apps through `core.customers.get` | yes |
| Invoice number, amount due, status | **Inventory app** (`get_invoice` operation: number, total, paid, due, status) | yes, unchanged |
| Marking an invoice paid | Inventory `record_payment` (the only place money hits invoices and the ledger; method `upi` exists; a payment with the same provider reference is recorded once) | yes, unchanged |
| Payments module | **Online payments app** (`apps/payments`, its own container and its own store: hosted Postgres, the shop's Postgres / MySQL, or a Google Sheet). Today: Razorpay payment links + verified webhooks (`/api/webhooks/payments/<connectionId>`), provider-independent adapters | yes: the UPI module goes **inside this app** |
| WhatsApp sending | WhatsApp app: sends only inside the 24-hour window after the customer's last message. **Template messages are not built** (Meta requires an approved template outside the window) | partly, see §6 |
| Notifications | core bell (`core:notify`) | yes |
| Audit | core `audit` table for core actions; apps keep their own history | app-side log table (spec) |
| Public pages (no login) | **none** today (everything is behind login) | new: one public checkout route |

Data isolation is already structural: every workspace has its **own store** for the app (no shared tables between merchants), and every app request carries a signed workspace id from core.

## 2. Important facts about UPI (the design depends on them)

- A `upi://pay?...` link or QR **never tells our server** that money arrived. The UPI app's "success" screen is on the customer's phone only. So: **manual UTR verification first** (as recommended), automatic verification later through an authorised provider.
- **Use a merchant UPI ID, not a personal one.** Google Pay, PhonePe and Paytm increasingly block or limit intent / QR payments with an amount to personal (P2P) IDs ("payment cannot be completed for security reasons"), and P2P IDs have daily limits. The settings screen will say this; a merchant VPA (current account / merchant QR from the bank, PhonePe Business, Paytm for Business, BharatPe, etc.) is free for the merchant and works.
- Money goes straight from the customer's bank to the merchant's UPI ID. One never holds funds, never sees bank credentials, and takes no fee.
- UPI link parameters used: `pa` (UPI ID), `pn` (merchant name), `am` (amount, 2 decimals), `cu=INR`, `tn` (note: invoice number + reference), `tr` (our payment reference; merchant VPAs show it in the merchant's statement, which makes matching easier).

## 3. Database changes (records tables in the Online payments app, every engine)

New schema version 2 of the app (`pay_` prefix). Existing tables (`requests`, `gateway_events`) stay as they are; old stores upgrade by themselves.

**`pay_merchant_settings`** (one row per workspace store)
- id, merchant_name, upi_id, business_name, qr_code_path (null in v1, see §9), instructions, is_active, created_at, updated_at
- SubscriberId: implicit (the store belongs to one workspace) and also stored as `tenant_id` for exports/checks.

**`pay_transactions`**
- id, tenant_id, invoice_id, invoice_no, customer_id, reference (unique, e.g. `PAY-7K3Q9X2M`), amount, currency, method (`upi_direct` now; `razorpay` / `cashfree` / … later), upi_txn_id (UTR, unique when set), status, initiated_at, utr_submitted_at, verified_at, verified_by, expires_at, created_at, updated_at
- status: `pending` → `utr_submitted` → `paid` | `rejected`; `pending` → `expired`; `failed` (provider). Only `paid` touches the invoice.

**`pay_verification_logs`**
- id, transaction_id, action (`created`, `utr_submitted`, `approved`, `rejected`, `expired`, `cancelled`, `webhook`), previous_status, new_status, remarks, action_by (user id, or `customer` / `provider`), created_at

Core: **no new tables.** The public link carries a signed token (below), so core needs no lookup table.

## 4. Flow

1. **Settings:** merchant fills Payment Settings (UPI ID validated: `name@bank` format). Only people with `settings.manage` / `payment.record`.
2. **Generate:** on an invoice, "Request payment" → the app asks Inventory for the invoice (amount due, number), creates a `pay_transactions` row with a unique reference and amount = due (or a smaller amount if partial is allowed), builds the UPI link and the QR (SVG, generated on the server), and returns the **payment page URL**.
3. **Payment page** (`https://one.thecolloidal.com/pay/<token>`, mobile-first, no login): business name, invoice number, amount, customer name, QR, **Pay using UPI** button (opens the installed UPI app; on a computer the QR is shown instead), copy UPI ID, copy reference, payment instructions, and a box: "Paid? Enter the UPI transaction ID (UTR)".
   - `<token>` = transaction reference + workspace, **signed by core** (HMAC with a server key). Changing anything in the link breaks the signature; the amount always comes from the server, never from the link.
   - The page shows nothing else of the merchant (no other invoices, no settings).
4. **UTR submitted** (customer): 12-digit UTR, rate-limited per link and per IP; one UTR can be used only once per workspace. Status → `utr_submitted`; the merchant gets a bell notification.
5. **Verify** (merchant, after checking the bank statement): **Approve** → Inventory `record_payment` (method `upi`, provider `upi_direct`, provider ref = UTR, so the same UTR can never be booked twice), status `paid`. **Reject** (with a reason) → `rejected`; the customer can submit a corrected UTR. Every change writes a log row.
6. **Expire:** a pending link expires after N days (default 7, setting) or when the invoice is fully paid / voided some other way.
7. **Never paid automatically** by the button, the UPI app's return, or a screenshot.

## 5. APIs

The spec's paths, placed in the existing structure (all logged-in APIs of apps go through core's gateway at `/api/v1/apps/<app>/…`, which checks login, subscription and permissions):

| Spec | Here | Who |
|---|---|---|
| POST /api/payments/generate | `POST /api/v1/apps/payments/upi/generate` `{invoiceId, amount?}` | staff (`payment.record`) |
| GET /api/payments/{id} | `GET /api/v1/apps/payments/upi/transactions/{id}` (with its log) | staff (`payment.read`) |
| GET /api/payments/checkout/{reference} | `GET /api/v1/pay/{token}` (public) | customer |
| POST /api/payments/{id}/submit-utr | `POST /api/v1/pay/{token}/utr` (public, rate-limited) | customer |
| POST /api/payments/{id}/verify | `POST /api/v1/apps/payments/upi/transactions/{id}/approve` | staff (`payment.record`) |
| POST /api/payments/{id}/reject | `POST /api/v1/apps/payments/upi/transactions/{id}/reject` `{reason}` | staff |
| GET /api/payments/dashboard | `GET /api/v1/apps/payments/upi/dashboard?from&to` | staff (`payment.read`) |
| GET /api/payments/transactions | `GET /api/v1/apps/payments/upi/transactions?status&customer&invoice&method&from&to` | staff; a salesperson sees only their customers (as everywhere) |
| settings | `GET/PUT /api/v1/apps/payments/upi/settings` | staff (`settings.manage`) |

Public routes: core verifies the token, then calls the payments app's new internal operation (`checkout`, `submit_utr`) for that workspace, like the WhatsApp and Razorpay webhooks today.

## 6. WhatsApp "Send payment request"

- Inside the 24-hour window (the customer wrote recently): sent at once through the WhatsApp app (new internal operation `send_text`, used by the payments app), the message text as in the spec.
- Outside the window Meta refuses free text. Two parts:
  - v1: the button falls back to **"Open in WhatsApp"** (`wa.me/<customer number>?text=…`), which opens the merchant's own WhatsApp with the message ready; no Meta approval needed.
  - Later: an approved **utility template** ("payment_request") per WhatsApp account, sent through the Cloud API (template support is a separate task; Meta approval takes a day or so; Meta charges per template message, shown in the guide).

## 7. Dashboard (Payment links page of the app)

Tiles: requested (count, ₹), received (₹), pending (count, ₹), failed / expired / rejected, collected today, collected this month. Filters: date range, customer, invoice number, status, method. Read from `pay_transactions` (plus the existing Razorpay links, shown as method `razorpay`).

## 8. Automated verification (pluggable, later)

- `pay_transactions.method` + the existing provider adapters (signature check → neutral event). A provider event updates the transaction **only after**: signature valid, amount equal, invoice reference ours, merchant account = the connected one; then the same approve path (record_payment with the provider's payment id).
- Candidates: Razorpay (live already), Cashfree and PayU (written, parked on branch `wip/gateways-cashfree-payu`), PhonePe PG, or a bank's collection API / statement feed. All charge per transaction (shown to the merchant); none is required.

## 9. Open points for the owner

1. **QR upload:** the generated QR (with amount and reference) is better than an uploaded static QR, and uploads need file storage in the app. Proposal: v1 without upload (column kept), add later if needed.
2. **Partial payments** on a UPI request: allow (merchant chooses the amount) or always the full due amount? Proposal: full due by default, partial allowed.
3. **Link validity:** default 7 days?
4. **Who may approve:** `payment.record` (owner, admin, accounts) — same as recording a payment by hand today.

## 10. Dependencies

- `qrcode` (npm, MIT, no native code) in the payments app, for the SVG QR. Nothing else new.
- No paid service, no gateway, no Meta template needed for v1.

## 11. Tests (after approval)

On Postgres, MySQL and a Google Sheet (as every app): settings, generate, signed token (tampered → refused), UTR rules (format, once per workspace, rate limit), approve → invoice paid once (same UTR twice → refused), reject → resubmit, expiry, isolation (another workspace's token / transaction → not found), salesperson sees only their customers, dashboard sums. Core: public routes, token check, no data of other merchants.
