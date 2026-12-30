# N17 research: Tally Prime integration — decision doc

Status: research done 2026-12-30. P1 (file export) built 2026-12-30: see [guides/tally.md](guides/tally.md) and tasks.md N17. "(uncertain)" means not confirmed from an official page.

## 1. Official ways to get data in and out of TallyPrime
| Option | What it is | Fit for One |
|---|---|---|
| **XML over HTTP** | TallyPrime runs an HTTP server (F1 Help → Settings → Advanced Configuration / Connectivity; default **port 9000**, at least one company must be open). Clients POST `<ENVELOPE>` requests: Import Data (masters and vouchers), Export Data (reports and collections). [1][2][3] | **main route** (through a local bridge) |
| **JSON over HTTP** | Native JSON exchange from **TallyPrime 7.0** onwards, alongside XML. A richer "JSONEx" format is also described. Note: 7.0 does not accept currency abbreviations (AED, SAR) in XML/JSON imports; send the symbol or entity instead. [4][5][6] | use when the subscriber runs 7.x; XML stays as the fallback for older versions |
| **ODBC** | Tally acts as an ODBC server (same port) for reading collections | read-only, Windows-only; skip |
| **TDL** (Tally Definition Language) | customisations inside Tally (screens, push-on-save, custom reports). Built with **TallyPrime Developer** (separate licence); TCP files can be locked to serial numbers [7][8] | phase 3 only, if we need push-on-save |
| **File import** | Gateway → Import → Masters/Transactions from an XML (also JSON in 7.x) file; Excel import from TallyPrime 6.0 onwards (uncertain about exact version) | **phase 1**: zero install, the CA imports the file |
| **TallyPrime Server / Tally on AWS / cloud hosting** | multi-user server edition; Tally's own AWS-hosted offering and third-party Tally-on-cloud hosts (Tally still runs in a Windows VM) | rarely used by our subscribers; the same HTTP API works when reachable, but needs a VPN or tunnel |
| **Secure WebSocket integration** | newer help pages describe a WebSocket integration mode (uncertain: purpose and version) [9] | watch; could replace polling later |

**How SaaS connectors do it:** Tally runs on the subscriber's own PC, so cloud products install a **small Windows agent/bridge**. The agent talks to `localhost:9000` and syncs to the cloud on a schedule. It works only while the PC is on and the company is open, and Tally does not push changes (poll, or use TDL on-save). Examples: Zoho Analytics' Tally connector (scheduled sync of ledgers, vouchers and stock) [10], plus many Indian sync tools (Suvit, AI Accountant, Biz Analyst, etc.). There is no official Zapier or Make connector [11].

## 2. Recommendation for One
- **Phase 1 — export file (no install, free):**
  - The Inventory app gets "Export for Tally": a date range, which produces a Tally XML file with masters (ledgers, stock items, units, GST ledgers) and vouchers (Sales, Receipt, Credit Note later).
  - The CA or subscriber imports it through Gateway → Import.
  - Each run includes masters before vouchers and is safe to re-import: we use stable names and our invoice no as the voucher number, plus a REMOTEID/GUID so a re-import alters instead of duplicating (uncertain: check the alter behaviour).
- **Phase 2 — "One Tally Bridge" (a small Windows app):**
  - The subscriber installs it and pairs it with their workspace using an API key (we have N9 API keys).
  - It pulls pending items from One and POSTs XML or JSON to their own Tally on localhost:9000, then reports the result (Tally returns CREATED/ALTERED/ERRORS counts per request) and keeps a sync log.
  - It has a tray icon and auto-start. No inbound ports are opened.
  - Build: Electron would be heavy, so prefer a single .NET or Go executable (Go cross-compiles from our Linux server). Sign the executable (code-signing certificate, about Rs 15-30k a year; optional at first, but SmartScreen will warn without it).
- **Phase 3 — two-way:** the bridge reads ledgers, outstanding bills and stock from Tally (Export requests) and shows them in One, and picks up payments entered in Tally. Optional TDL for push-on-save.

## 3. Mapping
| One | Tally |
|---|---|
| Customer (core / Customers app) | **Ledger** under group **Sundry Debtors**: name (unique; we append code if names clash), mailing address, state, pincode, GSTIN/UIN, registration type (Regular / Unregistered / Consumer), "maintain bill-wise" = Yes, credit period |
| Product | **Stock Item**: name, alias = SKU, base unit (a Unit master; map our uom → Tally unit with UQC), stock group/category, GST details (HSN/SAC, taxability, IGST rate, so CGST/SGST = half), opening balance optional |
| Invoice | **Sales voucher** (Item Invoice mode): voucher no = our invoice no, date, party ledger = customer (bill-wise ref = invoice no, due date), inventory entries per line (item, qty, rate, discount, amount) allocated to a **Sales ledger** (e.g. "Sales GST 18%", or one "Sales" ledger with GST applicable), plus **Output CGST / Output SGST / Output IGST** ledgers (Duties & Taxes, type GST, tax head), a Freight ledger for shipping and a **Round Off** ledger (Indirect Expenses) for paise rounding; place of supply = party state; IRN/Ack/e-way bill numbers can be filled when N16 is built |
| Payment | **Receipt voucher**: Dr Bank/Cash ledger (by method: "Razorpay Clearing", "Bank", "Cash", set in settings), Cr customer ledger with bill-wise **Agst Ref** = invoice no; payment gateway fees as a separate journal (later) |
| Credit note / returns | Credit Note voucher (once Inventory has credit notes) |

Rules:
- Amounts must balance to the paisa: the sum of Dr equals the sum of Cr, and the round-off line absorbs the difference.
- Ledger and group names are configurable per workspace ("Map to your Tally" screen) because every CA names ledgers differently. The defaults create missing ledgers.
- The tax split comes from our stored cgst/sgst/igst, never recalculated.

## 4. Licensing and cost
- **Subscriber:** needs their own TallyPrime licence. Silver (single user) is about Rs 22,500 one-time plus TSS renewal (approximate, uncertain; check tallysolutions.com/pricing). TSS (the yearly Tally Software Services subscription) is needed for current releases and connected features. XML/JSON over HTTP and import work in normal TallyPrime; no extra Tally fee for our connector (uncertain: Educational mode has limits, such as date restrictions).
- **One:**
  - Phase 1 and 2 need no Tally partner fee. The XML/JSON interface is documented publicly [2][4].
  - A TallyPrime Developer licence (for TDL, phase 3 only) is a paid product; its price is not published on the pages found (uncertain).
  - The Tally partner programme (to sell or list as a Tally-integrated solution) is optional (uncertain: cost).
  - Testing: a TallyPrime install on a Windows VM in Educational mode (free, limited dates) or one licence.
  - The code-signing certificate is optional.
- Cost for us stays low: no per-sync fees.

## 5. Phased plan + estimate
| Phase | Scope | Estimate |
|---|---|---|
| P1 | XML export (customers, products, units, GST/sales/round-off ledgers, sales vouchers, receipts), mapping settings screen, a "what to do in Tally" help page, golden-file tests; tested by importing into TallyPrime (Educational) on a Windows VM | 4-6 days |
| P2 | Windows bridge (Go): pairing via API key, pull queue, post to localhost:9000, per-item status in One, retry, logs, auto-update, installer | 7-10 days |
| P3 | two-way: import ledgers/outstanding/stock/receipts from Tally, conflict rules; optional TDL | 7-10 days |

## 6. Risks
- Subscribers' Tally setups vary (ledger names, versions 2.x-7.x, multi-company, Educational mode). Mitigation: mapping screen plus XML as the lowest common format.
- The bridge only works while the PC is on and the company is open, which leads to sync delays. Show "last synced" and pending counts.
- Duplicates when a CA also enters the same invoices by hand. Use voucher number checks and a GUID/REMOTEID.
- Windows SmartScreen and antivirus may flag an unsigned executable (fix: code signing).
- Tally version changes (example: the 7.0 currency-symbol change [5]).
- Supporting a desktop app is new work for us (updates, support).

## 7. What the owner must decide or do
1. Approve P1 (file export), since it needs nothing from anyone.
2. Get a Windows test machine/VM with TallyPrime (Educational mode is enough to start).
3. Later, for P2: decide whether to buy a code-signing certificate, and whether the bridge is part of the Inventory app price.
4. Optional: contact Tally about the partner/developer programme only if phase 3 TDL or listing is wanted.

## Sources
1. https://help.tallysolutions.com/xml-integration/
2. https://help.tallysolutions.com/developer-reference/integration-capabilities/method-specific-integration/xml/
3. https://help.tallysolutions.com/pre-requisites-for-integrations/
4. https://help.tallysolutions.com/tally-prime-integration-using-json-1/
5. https://help.tallysolutions.com/release-notes-tallyprime-7-0
6. https://help.tallysolutions.com/release-notes-tally-prime-developer-7/
7. https://tallysolutions.com/tally-prime-developer/
8. https://help.tallysolutions.com/integration-with-tallyprime/
9. https://help.tallysolutions.com/secure-websocket-integration/
10. https://www.zoho.com/blog/analytics/zoho-analytics-integrates-with-tally-prime.html
11. https://www.aiaccountant.com/blog/tallyprime-connector-zapier-make
12. https://help.tallysolutions.com/tally-prime-developer-tools/tally-connector/
13. https://codingclave.com/blog/tally-integration-with-website-shopify (vendor cost/time estimates)
