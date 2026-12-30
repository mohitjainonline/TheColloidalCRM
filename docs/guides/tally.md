# Tally: send your sales to TallyPrime

One makes **two XML files** with your invoices, credit notes and payments. You (or your CA) import them in **TallyPrime**. You don't need to install anything, and there is no extra fee. You only need your own TallyPrime licence.

- **Masters file**: units, stock items (with HSN code, GST rate and GST unit code), one ledger per customer (under Sundry Debtors, with GSTIN, state and address), plus the sales, GST, round-off, freight, cash and bank ledgers.
- **Vouchers file**: Sales vouchers (with stock items, CGST/SGST or IGST, cess, shipping and round-off), Credit Notes (against the original invoice), and Receipts (against the invoice numbers they paid, with any extra amount "On Account").

## What you need

- The **Inventory** app.
- Permission to see invoices and payments, and to see **every** customer (the whole book goes to Tally).
- TallyPrime with your company created and GST enabled in it (F11 → Statutory & Taxation).

## 1. Tell One your Tally names (once)

Open **Inventory → Tally → Your Tally names**. Use the names exactly as they are in your Tally company. Ask your CA if you are not sure.

| In One | Default name in Tally |
|---|---|
| Sales account | Sales |
| Output CGST / SGST / IGST / Cess | Output CGST, Output SGST, Output IGST, Output Cess |
| Round off | Round Off |
| Shipping charges | Freight Charges |
| Cash payments | Cash |
| Bank transfer, cheque and other payments | Bank |
| UPI payments | Bank (choose your bank ledger, for example "HDFC Bank") |
| Online gateway payments | Bank |
| Customers go under the group | Sundry Debtors |
| Voucher types | Sales, Credit Note, Receipt |

- **Tally company name**: the company to import into. Leave it empty to import into the company that is open.
- **Invoice mode**: *Item invoice* sends stock items with quantity and rate. *Accounting invoice* sends only the sales ledger amount, without stock items. Use it if your Tally does not keep stock.
- **Also create these ledgers**: when this is on, the masters file includes the sales, GST, round-off, freight, cash and bank ledgers. If your Tally already has them, Tally keeps yours when you choose to ignore duplicates.

Each customer becomes a ledger named **"Customer name (code)"**, for example "Sharma Stores (CUS-1)". The code keeps two customers with the same name apart. If you rename a customer in One, the next export makes a new ledger with the new name.

## 2. Export

In **Inventory → Tally → Export**:

1. Choose **Everything new since the last export** (the usual choice) or **A date range**.
2. Press **Check**. One lists any document with a problem, in plain words. For example: "INV-00012: debit and credit differ by Rs 0.01", or "Shipping has no Tally ledger name". Nothing is exported while there is a problem.
3. Press **Export**. The export is saved in **What was sent** (when, who, which dates, and how many invoices, credit notes and payments).
4. Download **1. Masters** and **2. Vouchers**. You can download the same files again later from **What was sent**.

**Cancelled invoices** are left out. If an invoice was sent to Tally and cancelled in One later, the next check tells you: "INV-00007 was sent to Tally on … and is now cancelled in One: cancel it in Tally too." Do this in Tally by hand.

**Sending the same documents again:** Tally can add an imported voucher a second time even if it has the same number, which doubles the entry. If a date range contains documents that were sent before, One stops and asks you to confirm. Only confirm after you have deleted those vouchers in Tally.

## 3. Import in TallyPrime (masters first, then vouchers)

1. Open your company in TallyPrime.
2. **Gateway of Tally → Import → Masters** (in TallyPrime: Alt+O → Import → Masters). Choose the **masters** file.
   - When Tally asks what to do with masters that already exist, choose **Ignore duplicates** (or **Combine**). Your own ledger settings stay as they are.
3. **Gateway of Tally → Import → Transactions**. Choose the **vouchers** file.
4. Tally shows how many entries were created and how many had errors. Errors go to the file **Tally.imp** in the TallyPrime folder.

### The first time: check with your CA

- In **Chart of Accounts → Ledgers**, check that the GST ledgers are under **Duties & Taxes** with type GST and the right tax head (Central Tax, State Tax, Integrated Tax, Cess).
- Check that **Round Off** is under Indirect Expenses (or wherever your CA keeps it), and **Freight Charges** under Indirect Incomes.
- Open 2 or 3 imported invoices and compare them with the PDFs from One: the total, the tax split and the party.
- Check that the customer ledgers have **bill-wise details** on, so receipts are matched against invoice numbers.
- If the import says "Voucher totals do not match", tell us the invoice number.

## Common questions

- **Why don't amounts match to the paisa?** They do. One sends the tax exactly as it is on the invoice, and never recalculates it. The round-off line takes up the paise.
- **Can Tally send data back to One?** Not yet. Automatic sync (a small Windows "One Tally Bridge" app) is planned.
- **TallyPrime 7 JSON?** One sends XML, which every TallyPrime version imports.

## Not yet

- Automatic sync without files (the Windows bridge), and reading ledgers or outstanding amounts back from Tally.
- Purchase vouchers, gateway fees as a journal, opening balances.
- IRN and e-way bill numbers inside the Tally voucher (they are on the PDF and in One).
