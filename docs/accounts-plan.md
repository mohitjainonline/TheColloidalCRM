# N3 Accounts app — plan (owner's yes needed)

Status: owner approved all defaults 2026-12-31; **v1 built 2026-12-31** (apps/accounts, not live). Owner said yes to the idea on 2026-12-14.

## 0. Rules this plan follows
- Separate container app `accounts` (like `helpdesk`, `fieldsales`), sold monthly like every app.
- Inventory keeps its own ledger and payments. Accounts **never writes** to Inventory. It only **reads events** (`invoice.created`, `invoice.credit_note_created`, `invoice.irn_cancelled`, `payment.received`) and reads invoice detail through Inventory's read API (`invoice.read`, `payment.read`).
- Data lives in the subscriber's chosen store (D-Any: hosted, workspace PostgreSQL/MySQL/MSSQL/MongoDB) via `packages/app-sdk` records layer. Tables prefix `acc_`.
- Subscriber level: every workspace has its own books, own Drive, own CA login. Free options first (offline GST tool format, Tally XML), no paid middlemen.

Note: event payloads today are thin (`invoiceId`, `total`). Accounts will fetch the full invoice (lines, taxable value, CGST/SGST/IGST/cess, round-off, place of supply, HSN) by id. No Inventory change needed for v1; a richer payload is optional later.

## 1. Scope
**v1 (small, useful for a small Indian business)**
- Auto journal from Inventory: sales invoice, credit note, receipt (payment), IRN cancel (reversal).
- Expenses with GST input credit (ITC), vendor bills, vendor payments.
- Cash book and bank book (one per bank account), manual journal / contra.
- Trial balance, P&L, balance sheet (date range, financial year).
- GSTR-1 export: JSON in the official GST offline tool format + Excel (B2B, B2CL, B2CS, CDNR, CDNUR, HSN summary, docs issued).
- GSTR-3B summary screen (3.1 outward, 4 ITC) + Excel.
- Tally export of journals/purchases/payments, reusing N17 names mapping (ledger names, XML builder).
- CA access role (read + export).

**Later**
- TDS / TCS, bank statement import + auto match, GSTR-2B match for ITC, depreciation / fixed assets, multi-currency, budgets, cost centres, direct GSP filing (after N16 P2), e-way bill for purchases, recurring expenses, AI tools.

## 2. Chart of accounts, year, openings
- Default Indian chart like Tally's 28 groups (simplified): Capital Account, Reserves & Surplus, Loans (Liability), Current Liabilities (Duties & Taxes, Sundry Creditors, Provisions), Fixed Assets, Investments, Current Assets (Cash-in-Hand, Bank Accounts, Sundry Debtors, Stock-in-Hand, Loans & Advances), Sales Accounts, Purchase Accounts, Direct Income/Expenses, Indirect Income/Expenses, Suspense.
- Seeded ledgers: Cash, Sales (per GST rate optional), Purchases, Output CGST/SGST/IGST/Cess, Input CGST/SGST/IGST/Cess, Round Off, Rent, Salary, Electricity, Telephone, Bank Charges, Office Expenses, Profit & Loss A/c.
- Customer ledgers auto-made under Sundry Debtors (linked to core customer id); vendor ledgers under Sundry Creditors.
- Subscriber can add ledgers/sub-groups; seeded groups cannot be deleted, only renamed.
- Financial year April–March; books start date chosen at setup. Year close = P&L carried to Capital/Reserves, balance-sheet ledgers carried forward (computed, not copied).
- Opening balances screen: per ledger Dr/Cr, plus open debtor/creditor bills; must balance (difference shown, goes to "Opening difference" until fixed).

## 3. Data model and posting
Tables: `acc_groups`, `acc_ledgers`, `acc_vouchers` (type, no, date, narration, source app/id, status posted/reversed, reversal_of), `acc_entries` (voucher, ledger, dr, cr — paise integers), `acc_vendors`, `acc_bills` (+ `acc_bill_lines` with HSN, rate, taxable, taxes, ITC eligible), `acc_bill_payments`, `acc_bank_accounts`, `acc_event_log` (event id, status, voucher id, error), `acc_periods` (locked till date), `acc_exports` (GSTR/Tally history), `acc_settings`, `acc_schema_version`.
- **Idempotent:** each event is posted once, keyed by `(source, event_id/doc_id)` unique. Same event again = skipped. Failed events stay in `acc_event_log` with a Retry button.
- **Rebuild:** "Rebuild from Inventory" replays all invoices/notes/payments (via read API) for a date range; auto vouchers are recreated, manual ones untouched. Useful for first install (back-fill old invoices).
- **Corrections:** posted vouchers are never edited. Fix = reversal voucher (mirror Dr/Cr, linked `reversal_of`) + new voucher. Drafts can be edited freely.
- **Period lock:** after lock date nothing can post or reverse into that period; late events post on first open date with a note. Only owner/admin unlocks (audited).
- Every voucher checked Dr = Cr before save (in one transaction).

## 4. Purchase side
- **Vendors:** separate `acc_vendors` (name, GSTIN, state, PAN, bank, terms) — recommended, because core contacts are customers and the Customers app is becoming paid. Optional link to a core contact id if same party.
- **Bill entry:** vendor, bill no/date, lines (expense ledger or Purchases, HSN, taxable, GST rate → CGST+SGST or IGST from place of supply, cess), round-off, due date. Photo/PDF of the bill uploaded to the subscriber's own Drive (N13 connection), we keep only the file id. Duplicate check on vendor + bill no.
- **ITC eligibility** per line: eligible / ineligible (blocked 17(5), e.g. food, personal vehicle) / reverse charge. Eligible goes to Input GST ledgers; ineligible is added to the expense cost.
- Vendor payments: full/part against bills, advances, ageing (0-30/31-60/61-90/90+).
- **TDS:** later (v2): TDS sections 194C/194J/194I on bills, TDS payable ledger, simple 26Q data export.

## 5. Reports and accuracy checks
- Day book, ledger statement, cash/bank book, debtor/creditor ageing, trial balance, P&L, balance sheet, GSTR-1, GSTR-3B summary — all with PDF/Excel.
- Checks screen (green/red): total Dr = Cr; trial balance balances; Accounts sales total = Inventory invoice total for the month (minus credit notes); receipts = Inventory payments; Sundry Debtors = Inventory outstanding; Output GST = Inventory GST report; unposted/failed events count; GSTR-1 HSN total = B2B+B2C total.
- **CA access role:** `accounts.ca` — read everything, export GSTR/Tally/Excel, add notes; can post adjustment journals only if owner turns it on. Uses team + roles (one email = one user; a CA serving many clients is invited per workspace — see question 5).

## 6. Permissions, N1b, AI
- Permissions: `accounts.read`, `accounts.post` (vouchers, bills), `accounts.pay` (vendor payments), `accounts.settings` (chart, lock, opening), `accounts.export`, plus CA role. N1b data scope: salesperson-scoped users never see Accounts unless given the permission; reports are workspace-level.
- Audit log for post / reverse / lock / unlock / export.
- AI operator tools (later, through N8 framework): read balances / P&L summary, draft an expense from a bill photo (confirm card, money limit), list due bills, explain a GSTR-3B number. Posting and payments always need a confirm card; never auto-lock or unlock.

## 7. Phases, risks, open questions
| Phase | What | Estimate |
|---|---|---|
| A1 | App skeleton, schema, chart + FY + openings, manual journal, cash/bank book, ledger, trial balance | 3–4 days |
| A2 | Event consumer + read-API fetch, auto vouchers, idempotency, replay/back-fill, reversals, period lock | 3 days |
| A3 | Vendors, bills with ITC + Drive photo, vendor payments, ageing | 3 days |
| A4 | P&L, balance sheet, checks screen, CA role, PDF/Excel | 2–3 days |
| A5 | GSTR-1 JSON/Excel (offline tool format), GSTR-3B summary, Tally export reuse | 3–4 days |
| A6 | Guide, website ("Coming soon" until live), tests on all 5 engines | 2 days |
Total about 16–19 working days, one agent at a time.

**Risks:** GST offline tool JSON format changes (keep a version field, test with the tool); missed/duplicate events (unique key + replay + checks screen); rounding mismatch with Inventory (use the same paise math from `money.ts`); users editing old periods (lock); our numbers being treated as filing advice (label "verify with your CA").

**Open questions for the owner (each with recommended default):**
1. Vendors separate from core customers? — **Default: separate `acc_vendors`, optional link.**
2. Back-fill old Inventory invoices on install? — **Default: yes, from the books start date chosen at setup.**
3. Should Inventory's stock value flow into the balance sheet? — **Default: v1 uses closing stock entered by hand per period; auto stock value later.**
4. TDS in v1? — **Default: no, v2.**
5. CA working for many clients — free CA login across workspaces? — **Default: invite per workspace (one email = one user rule stays); multi-client CA view later.**
6. Price — Accounts as its own paid app, or bundled with Inventory? — **Default: own paid app, needs Inventory for auto journals but works alone for expenses.**
