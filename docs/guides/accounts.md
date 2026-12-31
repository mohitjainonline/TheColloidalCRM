# Accounts: setup guide

Your books without typing your sales twice. Every **invoice, credit note and payment** you make in Inventory is posted to the books by itself. You add **vendor bills and expenses** (with GST input credit), **pay vendors**, keep **cash and bank books** and pass **journals**. Any day you can see the **trial balance, profit and loss and balance sheet**, and download **GSTR-1** (for the free GST offline tool), the **GSTR-3B summary** and a **Tally** file for your CA.

Our numbers help you and your CA; **verify with your CA before filing**.

## What you need

- The **Accounts** app (App Store). It works alone for expenses and journals; the automatic journals need the **Inventory** app.
- Your **GSTIN and state** in the business profile (Settings), so GST is split into CGST + SGST or IGST correctly.
- People: the role **Accountant** (accounts) can see the books, post, pay vendors and download files; **Admin** can also change the chart, opening balances and lock periods. Only the **owner or an admin** can unlock a locked period.

## 1. Set up (books start date)

Open **Accounts**. Choose the **books start date** (usually 1 April) and press **Start my books**.

- Everything in Inventory **from that day** is brought in: invoices, credit notes, payments (old ones too). Older documents are left out — they belong in your opening balances.
- The financial year runs **April to March**.
- The standard Indian chart of accounts is ready: groups like Tally's (Capital Account, Current Liabilities, Duties & Taxes, Sundry Creditors, Current Assets, Cash-in-Hand, Bank Accounts, Sundry Debtors, Stock-in-Hand, Sales / Purchase Accounts, Direct / Indirect Incomes and Expenses…) and ledgers such as Cash, Bank, Sales, Purchases, Output CGST / SGST / IGST / Cess, Input CGST / SGST / IGST / Cess, GST Payable (Reverse Charge), Round Off, Freight Charges, Rent, Salary, Electricity, Telephone, Bank Charges, Office Expenses, Opening Stock, Capital, Profit & Loss A/c.
- Each customer gets a ledger under **Sundry Debtors** by itself ("Name (code)", the same name the Inventory Tally export uses). Vendors get theirs under **Sundry Creditors**.
- Add your own ledgers and groups under **Accounts → Ledgers** (for example each bank account under Bank Accounts — only the last 4 digits of the account number are kept). Standard groups can be renamed but not deleted.

## 2. Opening balances

**Accounts → Opening balances**: type each ledger's balance on the start date — cash, bank, capital, loans, opening stock, and what customers owe you / you owe vendors.

- **Debit must equal credit.** Until they do, the difference shows as **Opening Difference** in the trial balance and balance sheet (and the Checks screen is red).
- Open bills of customers / vendors on the start day can be added for the ageing report.

## 3. What is posted by itself (from Inventory)

| In Inventory | In the books |
|---|---|
| Invoice | Sales voucher: customer Dr; Sales, Output GST, Freight Charges (shipping), Round Off Cr |
| Credit note | Credit note voucher: the same, reversed, against the invoice |
| Payment received | Receipt voucher: Bank (or Cash for cash) Dr; customer Cr — per invoice it settles, the rest "on account" (advance) |
| IRN cancelled / invoice voided | A **reversal** voucher of the sales voucher |

- Each document is posted **once**. The same event twice, or a "Rebuild", never posts it again.
- If Inventory cannot be read at that moment, the document shows under **Accounts → From Inventory** as failed (and the Accounts people get one bell). Press **Retry**, or **Retry failed**.
- **Rebuild from Inventory** (admin) reads everything since the books start again: it posts what is missing and reverses invoices that became void / IRN-cancelled.
- A voucher from Inventory is corrected **in Inventory** (credit note, or cancel the IRN and void) — Accounts follows. Which ledger a payment method goes to (UPI, cheque… → Bank) is a setting.
- Accounts **never changes anything in Inventory**.

## 4. Vendors, bills and expenses

**Bills & expenses → Vendors**: name, GSTIN (the state and PAN come from it), credit days, bank. A vendor is a separate list; it can be linked to a customer when the same party buys and sells.

**+ Vendor bill**: vendor, bill number and date, and lines — ledger (Purchases, or an expense / asset ledger), HSN, taxable value and GST rate. One works out CGST + SGST (same state) or IGST (other state) from the vendor's state. For each line choose the **input credit**:

- **ITC eligible** — the GST goes to Input CGST / SGST / IGST / Cess (you claim it).
- **Blocked 17(5)** — for example food, personal vehicles: the GST is added to the expense (not claimed).
- **Reverse charge** (whole bill, for example legal services or GTA) — you pay the GST: it is credited to **GST Payable (Reverse Charge)** and, when eligible, taken as input credit. The vendor is owed only the taxable value.

The same bill number from the same vendor cannot be entered twice. **+ Expense paid now** is the same, paid at once from cash or bank (no vendor needed).

Bill photo in your Google Drive: **coming later** (One does not offer apps a Drive upload yet). Keep the paper bill.

**Vendor payments**: amount, date, paid from (cash / bank), UTR or cheque number. It settles the oldest open bills first; anything more is an advance. **Ageing** shows what customers owe and what you owe vendors by 0–30, 31–60, 61–90 and 90+ days.

No TDS yet (coming in a later version).

## 5. Journals, cash book and bank book

- **+ Journal** for anything else (salary, depreciation, adjustments) and **+ Contra** for cash ↔ bank. Debit must equal credit.
- **Posted vouchers are never edited.** Open a voucher and **Reverse** it (with a reason): a mirror voucher is posted and both are linked. Then post the right one.
- **Reports → Ledger / cash / bank book**: any ledger with opening, each line and the running balance; CSV download.

## 6. Reports

- **Trial balance**, **Profit & loss** (with gross profit: opening stock, purchases, sales, closing stock) and **Balance sheet**, for any dates; one Excel file with all three.
- **Closing stock** is typed by hand for each period end (Reports → Closing stock) in this version; without it the opening stock is used and a warning shows. Automatic stock value from Inventory comes later.
- There is no year-end closing to do: earlier years' profit shows on Profit & Loss A/c by itself.

## 7. GST returns

**GST returns → GSTR-1**, pick the month:

- **JSON for the offline tool**: B2B, B2C large, B2C small, credit notes (registered and unregistered; debit notes are not made in One yet), HSN summary (B2B and B2C) and documents issued. Open the free GST offline tool, import the file, check, then upload on the GST portal.
- **Excel** with the same tables, for your CA.
- Built from the invoices and credit notes posted from Inventory (by document date). A cancelled (IRN) / void invoice is counted as cancelled in "documents issued".

**GSTR-3B summary**: 3.1(a) outward taxable supplies, 3.1(c) nil / exempt, 3.1(d) inward supplies under reverse charge, 3.2 inter-state supplies to unregistered persons, 4(A)(3) / 4(A)(5) input credit, 4(B)(1) blocked credit reversed, net ITC and an estimate of tax to pay. Excel download.

> The file layouts were taken from the public GSTR-1 offline-tool format and the GSTR-3B form; they could not be checked against the official pages when this was built. Check the first file with the current offline tool and your CA. The B2C large limit (₹1,00,000 for inter-state invoices to unregistered buyers) is a setting.

## 8. Tally export

**GST returns → Tally export**: choose dates, download **1. Masters** then **2. Vouchers**, and import them in TallyPrime (Gateway of Tally → Import). Every voucher is checked (debit = credit) before the files are made. Bills, expenses, vendor payments, journals and contras go in; the sales, credit notes and receipts from Inventory are left out by default because the Inventory **Tally** page exports those (the ledger names match, so both land on the same Tally ledgers). Test the first import on a copy of your Tally company.

## 9. Checks and period lock

**Checks** (link at the bottom of every Accounts page) shows green / red:

- every voucher debit = credit; the trial balance balances (and no Opening Difference);
- sales (invoices − credit notes), receipts, customers' movement and output GST **agree with Inventory** for the dates;
- no failed / waiting Inventory documents; GSTR-1 HSN summary = invoices; closing stock typed for the period end.

**Reports → Lock period**: after filing a month, lock it. Nothing can be posted or reversed on or before the lock date (an invoice from Inventory dated in a locked period is posted on the first open day, with a note). Only the **owner or an admin** can unlock; every lock and unlock is logged with the reason.

## 10. Your CA

A CA gets a login **per business** (one email = one login). **Settings → Roles → New role** "CA", tick **Accounts: See the books** and **Download GSTR-1 / 3B, Tally and Excel files**, then **Settings → Team → Invite** the CA with that role. The CA can read everything, download files and add notes on vouchers, but not post — unless you also tick "Post vouchers".

## Good to know

- Your books live in your chosen data store (One's hosted database, your own PostgreSQL / MySQL / SQL Server / MongoDB, or a Google Sheet), like your other apps.
- Every post, reversal, lock / unlock, opening balance change and download is in the Accounts audit log (admins).
