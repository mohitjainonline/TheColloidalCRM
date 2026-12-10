# Free UPI collection: API

Built 2026-12-10 (plan: `docs/upi-collection-plan.md`). Lives in the **Online payments** app (`apps/payments/src/upi.ts`);
core adds the signed public link (`apps/api/src/modules/payments-public/pay-links.ts`) and the public page
(`apps/web/app/pay/[token]/page.tsx`).

**Rules:** money goes straight to the merchant's own UPI ID; One holds nothing and takes no fee. A request becomes
**paid only when a person with `payment.record` approves the UTR** after checking the bank statement. Never because the
customer pressed "Pay", came back from the UPI app, or sent a screenshot.

## Statuses

`pending` (waiting for payment) → `utr_submitted` (customer sent a UTR) → `paid` (merchant approved; the invoice is paid at
the Inventory app) or `rejected` (merchant could not find it; the customer may send another UTR).
`pending` → `expired` (link validity passed, a newer request with another amount replaced it, or the invoice was settled /
cancelled another way). `approving` exists for a moment while the payment is booked. `failed` is for providers later.

## Staff APIs (logged in)

Base: `/api/v1/apps/payments` (core's gateway checks login, the app subscription and permissions). Errors: `{ error: { code, message } }`.

| Method and path | Permission | Body / query | Answer |
|---|---|---|---|
| `GET /upi/settings` | payment.read | | `{ merchantName, upiId (the default ID), businessName, instructions, linkDays, isActive, updatedAt, accounts: [account] }` or `null` |
| `PUT /upi/settings` | settings.manage | `{ businessName (2-100), instructions?, linkDays? (1-90, default 7), isActive?, merchantName? + upiId? }` (the last two change the **default** UPI ID; needed the first time) | `{ ok: true }` |
| `GET /upi/accounts` | payment.read | | `{ data: [account] }` (active ones, default first) |
| `POST /upi/accounts` | settings.manage | `{ upiId, merchantName, label?, isDefault? }` (at most 10; the first one is the default) | 201 `account` |
| `PUT /upi/accounts/:id` | settings.manage | `{ label?, merchantName?, upiId? }` | `account` (requests already sent keep their own copy) |
| `POST /upi/accounts/:id/default` | settings.manage | | `account` |
| `DELETE /upi/accounts/:id` | settings.manage | | 204 (kept as inactive; the last one cannot be removed: `last_upi_id`) |
| `POST /upi/generate` | payment.record | `{ invoiceId, amount?, accountId? }` (default: the invoice's balance, the default UPI ID; at least ₹1, at most the balance) | 201 new / 200 the same open request (same amount and ID): `{ transaction, url, upiUri, qrSvg, accounts, whatsapp: { text, customerNumber } }` |
| `GET /upi/transactions` | payment.read | `?status&customerId&invoiceNo&method&accountId&from&to&limit` (dates `YYYY-MM-DD`, India time) | `{ data: [transaction] }` |
| `GET /upi/transactions/:id` | payment.read | | transaction + `history: [{ action, previousStatus, newStatus, remarks, actionBy, at }]` |
| `GET /upi/transactions/:id/share` | payment.read | | `{ url, upiUri, qrSvg, whatsapp }` |
| `POST /upi/transactions/:id/approve` | payment.record | `{ utr?, remarks? }` (`utr` when the merchant found the payment without the customer's UTR) | the transaction, `status: paid` |
| `POST /upi/transactions/:id/reject` | payment.record | `{ reason (3-300) }` | the transaction, `status: rejected` |
| `POST /upi/transactions/:id/send` | payment.record | | `{ sent: true }` (WhatsApp app sent it) or `{ sent: false, reason, waMe, text }` |
| `GET /upi/dashboard` | payment.read | `?from&to&accountId` | `{ requested, received, pending, toVerify, failedOrExpired, today, thisMonth }` each `{ count, amount }` |

`account` = `{ id, label, merchantName, upiId, isDefault }`.

`transaction` = `{ id, invoice_id, invoice_no, customer_id, customer_name, reference, amount, currency, method, upi_txn_id,
status, upi_account_id, payee_upi_id, payee_name, initiated_at, utr_submitted_at, verified_at, verified_by, expires_at, created_at, updated_at }`.

A salesperson (no `customer.all`) sees only requests of customers assigned to them, as everywhere.

Error codes: `upi_not_configured` (422), `upi_id_exists` (409), `too_many_upi_ids` (409), `last_upi_id` (409), `invoice_not_payable` (409), `currency_not_supported` (422), `bad_utr` (400),
`utr_already_used` (409), `not_open` (409), `not_found` (404).

## Public APIs (the customer's browser, no login)

The link `https://one.thecolloidal.com/pay/<token>` is made by core for one request: `<token>` (64 characters) = workspace
id + request id + HMAC (key derived from `MASTER_KEY`). A changed or made-up token opens nothing (404); it carries no amount.

| Method and path | Limit | Body | Answer |
|---|---|---|---|
| `GET /api/v1/pay/:token` | 60 / minute per address | | `{ businessName, merchantName, upiId, instructions, invoiceNo, amount, currency, reference, customerName, customerMobile (masked), status, expiresAt, upiUri, qrSvg }` (`no-store`) |
| `POST /api/v1/pay/:token/utr` | 10 / 10 minutes per address | `{ utr }` (12 digits) | `{ status: 'utr_submitted' }` |

The merchant gets a bell notification "Check UPI payment ₹… · INV-…" when a UTR arrives.

## How it is built on what existed

- **Invoice:** the Inventory app's `get_invoice` (amount due, number, status). **Booking:** Inventory `record_payment` with
  `method: 'upi'`, `provider: 'upi_direct'`, `providerRef: <UTR>`; a UTR can be booked once (unique provider reference),
  and a UTR is also accepted once per workspace before booking.
- **Customer:** core Customers (name, WhatsApp number). **Notifications:** core bell. **WhatsApp:** the WhatsApp app's new
  `send_text` operation (inside the 24-hour window, never to a customer who wrote STOP); otherwise a `wa.me` link with the
  message ready.
- **Data:** records tables of the payments app: `pay_merchant_settings`, `pay_transactions`, `pay_verification_logs`
  (every status change) (version 2), and `pay_upi_accounts` + each request's copy of its UPI ID and name (version 3,
  2026-12-10: several UPI IDs). A store made with one ID gets it as its first (default) entry when the list is first read. Works on hosted Postgres, the shop's own Postgres / MySQL, or a Google Sheet.
- **Permissions added:** payments app: `core:pay_links`, `core:notify`, `whatsapp:send`; provides `payments:checkout`,
  `payments:submit_utr`. WhatsApp app provides `whatsapp:send`. Shell bridge for app frames: `crm.copy`, `crm.external`
  (only `wa.me` and this site's `/pay/...`), and the Inventory action `upi_request`.
- **QR:** `qrcode-generator` (MIT, no dependencies), SVG made on the server.

## Live, 2026-12-10

api, worker, web, site and the Inventory, Online payments and WhatsApp apps recreated; no core migration (the app's tables
are made by the app on first use). The payments image installs `qrcode-generator` in its own Dockerfile (the shared app base
carries only the SDK). Checked with `Deploy Check UPI2 (test)` and made-up UPI IDs (no money moved): no UPI ID → clear
refusal; two IDs, default first; a request to each; the live link `https://one.thecolloidal.com/pay/…` serves the page and its
data without login; a changed link 404; a bad UTR 400; a UTR → not paid yet; approve → invoice paid; history; dashboard;
bell notification; WhatsApp falls back to wa.me without the WhatsApp app. No errors in the logs. Rollback: images
`*:before-upi-20261210`, DB backup `/data/backups/db/20261210-053908`.

## Later: automatic verification

`method` names who confirms a payment. An authorised provider (Razorpay is live for payment links; Cashfree and PayU are
written on branch `wip/gateways-cashfree-payu`; PhonePe PG or a bank's collection API) can confirm a request through its
signed webhook. The same checks apply: signature, amount, invoice reference, merchant account; then the same booking path.
