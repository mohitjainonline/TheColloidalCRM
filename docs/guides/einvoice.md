# GST e-invoice: setup guide

If your business's aggregate turnover (AATO) has crossed **Rs 5 crore** in any year since 2017-18, your B2B invoices, credit notes and debit notes need an **IRN** from the government e-invoice portal (IRP). One gets the invoice ready in the official format. You upload it on the **free government portal**, and then bring the IRN and the signed QR code back into One. You don't need a GSP or any paid service.

B2C invoices (buyer without a GSTIN) need no IRN.

## What you need

- The **Inventory** app.
- A login on the e-invoice portal, **einvoice1.gst.gov.in**. Register there once with your GSTIN. It is free.
- Your business details in **Settings → Your business**: name, GSTIN, address, city and the 6-digit PIN code.

## 1. Settings

Open **Inventory → E-invoice**:

- **E-invoice is on**: switch this on once you are required to e-invoice. While it is on, One will not issue a B2B invoice whose HSN code is wrong, because the portal would refuse it. While it is off, you only see warnings.
- **Turnover (AATO) band**: up to Rs 5 crore needs at least 4-digit HSN codes, above Rs 5 crore at least 6 digits. At **Rs 10 crore or more**, the portal refuses invoices older than **30 days**, and One warns you before that.
- **Round invoice totals to the rupee**: new invoices are rounded, and the round-off is shown on the invoice.

## 2. Get your data ready (once)

On the same page:

- **Units → GST unit codes (UQC)**: One maps common units for you (kg → KGS, pcs → PCS, box → BOX, litre → LTR …). Pick a code for any unit it does not know.
- **Products**: for each product check the HSN/SAC code (you change it in Products), choose goods or service (Auto treats codes starting with 99 as services), and set a cess % if the product carries cess.
- **Customer addresses for invoices**: the portal needs the buyer's legal name, address, city, PIN code and state. Fill in the billing address, and the shipping address if it is different. New invoices take the address from here.

## 3. Download the invoices and upload them on the portal

1. Open **Inventory → E-invoice → 1. Download for the portal**, pick the dates, and press **Check**. Any invoice with a problem is listed with a plain reason, for example "Buyer: PIN code must be 6 digits". Fix it, then press **Download JSON**. You get one file with all the ready B2B invoices and credit notes of those dates that have no IRN yet.
   For a single invoice: **Invoices & payments → E-invoice → Download JSON**.
2. On **einvoice1.gst.gov.in** log in, open **e-Invoice → Bulk Upload**, choose the file and upload it.
3. When the portal has generated the IRNs, download the result as a **JSON** file.

## 4. Bring the IRN back

Open **Inventory → E-invoice → 2. Bring the IRN back**, choose the result file and press **Import**. Each IRN, acknowledgement number, date and signed QR code is saved on its invoice, which is matched by invoice number.

You can also type the IRN by hand: **Invoices & payments → E-invoice → Type the IRN by hand**.

From then on:

- The invoice PDF shows the **IRN, Ack no, Ack date and the QR code**. One draws the QR itself.
- The invoice is **locked**. It cannot be cancelled in One, and its addresses cannot change.

## 5. Cancel or correct

- **Within 24 hours** you can cancel the IRN **on the portal**. Then record it in One with **E-invoice → Record cancellation**, choosing the reason (duplicate, data entry mistake, order cancelled, others) and a remark. After that you can cancel the invoice in One. The same invoice number cannot be used again on the portal.
- **After 24 hours** the portal does not allow cancelling. Issue a **credit note** instead.

## Credit notes

**Invoices & payments → Credit note** on any invoice. Give the reason and the quantity to credit for each line. If you leave every quantity at 0, everything not yet credited is credited, shipping included.

- Credit notes have their own numbers (CRN-00001 …).
- GST is reversed in proportion to the quantity credited.
- The customer's ledger is credited, and the amount still due on the invoice goes down.
- A credit note is e-invoiced like an invoice (type CRN, with the original invoice's number and date).

## E-way bill details (Part B)

In **E-invoice → E-way bill Part B** on an invoice, enter the vehicle number, the transporter ID and name, and the distance in km. Distance 0 lets the portal work it out from the PIN codes. These details go into the same file (EwbDtls), so the portal can make the e-way bill together with the IRN, and the e-way bill number comes back with the import. You can change the transport details after the IRN.

## Not yet

- Generating the IRN directly from One without the portal (through a GSP). This is planned.
- A separate e-way bill for B2C sales, extending an e-way bill, and debit notes.
- Exports, SEZ and reverse charge: One does not fill in export details (port, currency, shipping bill) yet.
- Importing the portal's Excel result: use the JSON result, or type the IRN by hand.
