# N16 research: GST e-invoice (IRN) + e-way bill — decision doc

Status: research done 2026-12-30. **P1 built 2026-12-30** (free portal JSON route, see tasks.md N16; schema not yet verified against the official pages, which were unreachable from our server). "(uncertain)" means I could not confirm it from an official page, so check it before building.

## 1. Who must do it (the law)
- **E-invoice is mandatory** for B2B, export and SEZ invoices, credit notes and debit notes of any GSTIN whose AATO crossed **Rs 5 crore** in any FY since 2017-18 (rule in force from 1 Aug 2023). B2C invoices are not e-invoiced. A 2026 source says the Rs 5 crore limit has not changed. I found no newer notification. [1][2]
- **30-day reporting rule:** if AATO is **Rs 10 crore or more**, the IRP refuses invoices and notes older than 30 days. This applies from 1 Apr 2025 (the limit was Rs 100 crore from Nov 2023). [3][4]
- **Cancel:** an IRN can be cancelled only within **24 hours**, and only in full. After that a credit note is needed. To fix data, cancel and issue a new invoice number. (Well-known rule. It is also in the NIC API docs [6].)
- **E-way bill:** needed when goods worth **more than Rs 50,000** are moved. Some states set their own intra-state limits. (uncertain: I did not fetch an official page for this in this run.) **Part A** holds the invoice data; **Part B** holds the vehicle and transporter. Validity starts when Part B is first filled: **1 day per 200 km** (20 km for over-dimensional cargo), ending at midnight of the last day. Once Part B is submitted, only the vehicle can be changed. The bill can be extended near expiry. [7][8]
- An e-way bill can be made **from the IRN**, either in the same call or later, when the e-invoice is issued.

## 2. Routes
| Route | Who can use it | Cost | Notes |
|---|---|---|---|
| Portal by hand (einvoice1.gst.gov.in, bulk JSON tool) | every taxpayer | free | no API; works as an "export JSON, upload" fallback |
| **Direct API to an IRP** (NIC einvoice1/einvoice2, or the newer private IRPs: IRIS, Cygnet, Clear, EY) | taxpayers who meet the direct-access turnover rule; their IPs must be whitelisted | API is free | sources disagree on the limit (Rs 5 cr, Rs 10 cr or higher) (uncertain) [5][9]. Direct access belongs to that one taxpayer, not to a software company serving many |
| **Via a GSP** (Clear, Masters India, IRIS, Cygnet, Adaequare, TaxPro etc.) | anyone; software providers (ASPs) like One connect through a GSP | GSP fees | fastest; the GSP gives a sandbox, docs and one integration for all GSTINs [10][12] |
| Private IRP free tier | some private IRPs advertise free API or portal use for taxpayers | free (uncertain) | worth checking with IRIS IRP and Cygnet IRP |

**Credentials model (the same for NIC e-invoice and e-way bill):**
- The taxpayer creates an **API user** for their own GSTIN on the portal (API Registration → "through GSP" → pick the GSP, set an API username and password).
- The integrator holds a **client id + client secret**, issued by NIC for direct access or by the GSP.
- The auth call's payload is encrypted with the NIC public key (RSA). It returns an **AuthToken, valid about 6 hours**, and a **SEK** (session key). Invoice payloads are then encrypted with **AES-256** using the SEK.
- The same client id, secret and user also work for the e-way bill API. [5][6]
- Through a GSP, the GSP does most of the encryption. One just calls the GSP's REST API with the subscriber's API user.

**Costs (typical figures, uncertain):**
- GSPs charge per IRN (roughly Rs 0.2-1 per call) or sell yearly packages (a few thousand to tens of thousands of rupees per GSTIN).
- The sandbox is free.
- Approval time: sandbox access takes from the same day to a week. Production follows a GSP contract (days). Direct NIC access needs an application plus IP whitelisting (weeks).
- Get real quotes before deciding.

## 3. Recommendation
- **One becomes an ASP through one GSP.** The owner picks the GSP after 2-3 quotes: cheapest per IRN, with e-way bill included. Each subscriber connects **their own** GSTIN API user in Settings → GST (they create it on the portal and choose "through GSP = <our GSP>"). One stores it in the vault for that workspace only. This is subscriber-level and self-serve, and no subscriber's data mixes with another's.
- **"Bring your own" mode:** subscribers who already have **their own GSP or direct NIC credentials** can paste them, including client id and secret. Same code path, with a different base URL and encryption.
- **Free fallback for everyone (phase 1):** download the e-invoice JSON in the official schema, plus the e-way bill JSON, and upload them on the free portal. Then paste the IRN and QR back, or import the signed JSON. This costs nothing and works for small users just above Rs 5 cr.
- GSP cost is passed on to the subscriber, either inside the paid Inventory plan or as a small per-IRN charge. The owner decides which.
- **Not recommended now:** applying to NIC for direct access as One. Direct access is per taxpayer, so we would still need a GSP or each subscriber's own IP whitelisting.

## 4. What One must build
1. **IRN generation** from an Inventory invoice, using e-invoice schema **INV-01 v1.1** (JSON) [6][11]. Main blocks:
   - Version.
   - TranDtls: TaxSch GST; SupTyp (B2B, SEZWP, SEZWOP, EXPWP, EXPWOP, DEXP); RegRev; IgstOnIntra.
   - DocDtls: Typ (INV, CRN, DBN); No (max 16 characters, A-Z, 0-9, / and -); Dt (dd/mm/yyyy).
   - SellerDtls, and BuyerDtls (Gstin, LglNm, Pos, Addr1, Loc, Pin, Stcd).
   - DispDtls and ShipDtls (optional).
   - ItemList, one entry per line: SlNo, PrdDesc, IsServc (Y/N), HsnCd (4, 6 or 8 digits by turnover), Qty, Unit (UQC), UnitPrice, TotAmt, Discount, AssAmt, GstRt, IgstAmt, CgstAmt, SgstAmt, CesRt, CesAmt, TotItemVal.
   - ValDtls: AssVal, CgstVal, SgstVal, IgstVal, CesVal, Discount, OthChrg, RndOffAmt, TotInvVal.
   - EwbDtls (optional).

   The response returns Irn (a 64-character hash), AckNo, AckDt, SignedInvoice and **SignedQRCode** (a JWT).
2. **Signed QR on the invoice PDF:** render the SignedQRCode string as a QR code and print the IRN and the Ack number and date. The invoice is then locked.
3. **Cancel within 24 hours:** reason code 1-4 plus a remark. Hide the button after 24 hours and suggest a credit note instead.
4. **Credit and debit notes** as e-invoices. Inventory needs credit notes first.
5. **E-way bill:**
   - From the IRN (GenerateEWBByIRN: distance, transporter id and name, mode, vehicle number and type), or standalone for B2C and non-e-invoice users through the e-way bill API.
   - **Part B update**, extend and cancel (within 24 hours).
   - Print the e-way bill with its barcode and show a validity countdown.
6. **Errors:**
   - Map NIC error codes to plain-language messages. Examples: 2150 duplicate IRN (fetch the existing one with GetIRNByDocDetails), 2172 invalid HSN, 2265 Pin/state mismatch, expired token (re-authenticate).
   - Keep a retry queue for when the IRP is down.
   - Keep an audit log of every request and response, without secrets.
7. **Settings → GST connection** for each workspace: GSTIN, API user, password (in the vault), mode (GSP, own credentials or manual JSON), a sandbox toggle and a "test connection" button.
8. Optional: generate the IRN automatically when an invoice is issued, if the buyer has a GSTIN and the workspace has e-invoicing on.

## 5. Data gaps in our invoice model (apps/inventory/src/schema.ts, invoices.ts)
- **Addresses:** seller and buyer addresses are not split into Addr1, Loc (city), **Pin** and state code. The seller snapshot has only an `address` text field and a state; the buyer snapshot has no address at all. Pin must match the state.
- **Buyer name and GSTIN:** there is no buyer legal name separate from the trade name. Buyer `gstin` is optional, so we need "URP" for exports and a way to choose SupTyp.
- **Units:** `uom` is free text. It needs a mapping to **UQC** codes (NOS, PCS, KGS, BOX, MTR, LTR ...).
- **Goods or service:** products have no **IsServc** flag (HSN codes starting 99 are services). HSN must be a valid length and is mandatory, but we allow null.
- **Cess, round-off and shipping:** cess (rate and amount) is not modelled, and the round-off amount is not stored. Shipping charge goes either to OthChrg or to a separate service line with its own GST (to decide).
- **Invoice numbers:** max 16 characters, unique per FY.
- **Missing documents and fields:**
  - No **credit or debit note** documents.
  - No fields for **irn, ack_no, ack_date, signed_qr, irn_status, cancelled_at, ewb_no, ewb_valid_till, vehicle, transporter, distance**.
  - No dispatch-from or ship-to addresses.
- **Out of scope for v1:** reverse charge and export details (port, currency, shipping bill) are not modelled.

## 6. Phased plan + estimate
| Phase | Scope | Estimate |
|---|---|---|
| P1 | fill the data gaps (addresses, pin, UQC, IsServc, round-off, IRN fields); schema-valid **JSON export** for portal upload and import of the signed result; QR on the PDF; e-way bill JSON export | 4-5 days |
| P2 | GSP connector (sandbox), Settings → GST (vault), generate IRN, cancel within 24h, fetch by document, error mapping, retry queue, tests against the sandbox | 5-7 days |
| P3 | e-way bill from IRN and standalone, Part B update, extend, cancel, e-way bill print | 4-5 days |
| P4 | credit and debit notes with their IRNs; "bring your own credentials" (direct NIC encryption: RSA, AES, SEK) | 4-6 days |

Total: about 3-4 weeks of agent work.

## 7. Risks
- **Legal accuracy:** a wrong IRN cannot be edited, only cancelled within 24 hours. We need strong validation before sending.
- **GSP lock-in or price changes:** keep a provider interface (GSP A, GSP B, direct NIC).
- **Rule changes by GSTN:** new schema versions, HSN digit rules, changes to the 30-day limit. Watch GSTN advisories.
- **Subscriber API passwords:** keep them in the vault and never log them.
- **IRP downtime:** queue requests and offer the manual fallback.

## 8. What the owner must do
1. Get quotes from 2-3 GSPs (ASP or partner pricing, per-IRN cost, e-way bill included, sandbox) and sign with one. We get a client id and secret, stored in /data/owner-keys.env.
2. Decide pricing: GSP cost included in the Inventory plan, or a per-IRN charge.
3. Provide a test GSTIN, or use the GSP's sandbox GSTINs, for sandbox tests.
4. Approve P1 (the free JSON route) to start now. It needs no registration.

## Sources
1. https://tallysolutions.com/business-guides/what-changed-in-e-invoicing-compliance-in-2026/
2. https://cleartax.in/s/gst-e-invoicing-api
3. https://www.mahagst.gov.in/public/uploads/gstnadvisory/1760531580_293%20Advisory%20Time%20Limit%20for%20Reporting%20e%20Invoice%20on%20the%20IRP%20Portal%20%20Lowering%20of%20Threshold%20to%20AATO%2010%20Crores%20and%20Above.pdf (GSTN advisory)
4. https://www.taxmann.com/post/blog/time-limit-of-30-days-for-reporting-e-invoice-on-irp-portal-for-taxpayers-with-aato-of-10-crores-and-above-gstn-update/
5. https://cleartax.in/s/e-invoicing-api-integration-modes
6. https://einv-apisandbox.nic.in/ (official NIC API docs: auth, SEK, generate and cancel IRN, e-way bill from IRN). Not fetched in this run.
7. https://www.zoho.com/in/books/kb/e-way-bills/validity-of-e-way-bills.html
8. https://www.zoho.com/in/books/kb/e-way-bills/update-vehicle-number.html
9. https://busy.in/gst/gst-e-invoicing-api-who-can-access-it-what-are-the-requirements-and-the-best-practices/
10. https://cleartax.in/s/gst-suvidha-provider-gsp-e-invoicing-api-access
11. https://docs.cleartax.in/cleartax-docs/e-invoicing-api/e-invoicing-api-reference/cleartax-e-invoicing-apis-xml-schema/update-e-waybill-part-b
12. https://www.mastersindia.co/blog/e-invoicing-api-integration-modes/
