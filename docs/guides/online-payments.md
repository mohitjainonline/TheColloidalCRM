# Online payments: setup guide

Collect invoice payments online in two ways: **free UPI** straight to your own UPI ID (you confirm each payment), or a **Razorpay** payment link (confirmed automatically). Either way the money goes to your own account; One never holds it.

## Free: UPI to your own UPI ID

No gateway and no fee: customers pay straight into your UPI ID, from Google Pay, PhonePe, Paytm or any UPI app.

1. **Online payments → UPI settings**: add your UPI ID (and the name customers see). You can add **several** (e.g. two bank accounts or two shops, up to 10); one is the **default**. Also: your business name, optional instructions, and how many days a request stays payable (7 by default). **Use a merchant UPI ID** (from your bank's current account, PhonePe Business, Paytm for Business, BharatPe…): UPI apps often block or limit payments with an amount to personal UPI IDs.
2. **Invoices & payments → UPI request** on an unpaid invoice. It goes to your default UPI ID; with several IDs, pick another one under **Pay into**. You get a payment page link, a QR code and a ready WhatsApp message. Changing or removing a UPI ID later never changes a link you already sent. Send it (the **WhatsApp** button opens your WhatsApp with the message; on the Payments page, **Send on WhatsApp** sends it from your connected WhatsApp number when the customer wrote to you in the last 24 hours).
3. The customer opens the page, presses **Pay using UPI** (their UPI app opens with the amount filled in) or scans the QR, pays, and can type the 12-digit **UTR** (UPI transaction ID) on the page. You get a notification.
4. **Check your bank statement**, then on the Payments page press **Approve: money received** (or **Reject** with a reason; the customer can send the correct UTR). Only then is the invoice paid. You can also approve with a UTR you found yourself.

UPI does not tell One that money arrived, so **nothing is marked paid automatically**: not when the customer presses Pay, not when they come back from the UPI app, not for a screenshot. Each UTR can be used once. Every change (sent, approved, rejected, expired) is kept in the request's history. The Payments page shows what you asked for, received, what is pending, expired, and what came in today and this month, with filters.

## Automatic: a payment gateway (Razorpay)

A gateway confirms payments by itself (it charges a fee per payment, billed to you by the gateway).

## What you need

- The **Inventory** app (that is where invoices are). Online payments needs it.
- A **Razorpay** account for your business. Use Test mode first if you want to try it without real money.

## 1. Make API keys in Razorpay

1. Log in to the Razorpay Dashboard.
2. Go to **Account & Settings → API Keys** and press **Generate Key**.
3. Copy the **Key Id** and the **Key Secret**. Razorpay shows the secret only once.

## 2. Connect Razorpay in One

1. In One, open the **App Store**, find **Online payments** and press **Finish setup** (right after adding it, the setup opens by itself).
2. Paste the Key Id and the Key Secret.
3. Type a **webhook secret**: any long random text you choose (for example, 30 letters and digits). You will give the same text to Razorpay in the next step.
4. Save. One then shows a **webhook address** like `https://one.thecolloidal.com/api/webhooks/payments/…`. Copy it.

Your keys are stored encrypted. Nobody can read them back, not even you; to change them, connect again.

## 3. Tell Razorpay where to send payments

1. In the Razorpay Dashboard, go to **Account & Settings → Webhooks → Add New Webhook**.
2. **Webhook URL**: paste the address from step 2.
3. **Secret**: the same webhook secret you typed in One.
4. **Active events**: tick `payment_link.paid`, `payment_link.partially_paid`, `payment_link.expired`, `payment_link.cancelled` and `payment.failed`.
5. Save.

## 4. Send a payment link

1. Open **Invoices & payments** and find an unpaid invoice.
2. Press **Payment link**. Copy the link and send it to your customer (WhatsApp, email, SMS).
3. When they pay, the invoice shows **Paid** (or **Part paid**) by itself. You can see every link and its status on the **Payment links** page.

## Good to know

- A link is only a request. An invoice is marked paid **only** when Razorpay's signed message confirms the payment, never because someone opened the link.
- If Razorpay sends the same payment twice, it is counted once.
- A link can be for part of the invoice if you allow it; the rest stays due.
- If the customer pays after the link expired, the money is still recorded.
- To stop: disconnect Razorpay in the App Store setup of Online payments, or turn off Online payments in the App Store. From then on Razorpay's messages are refused.

## Something is not working

- **"Connect a Razorpay account first"**: step 2 is not done, or the connection was removed.
- **"Could not create the payment link: …"**: Razorpay refused. The message after the colon is Razorpay's own; usually the keys are wrong or the account is not activated for live payments.
- **The customer paid but the invoice is still unpaid**: check in Razorpay → Webhooks that the address and the secret match exactly, and that the events in step 3 are ticked. Razorpay shows each attempt and our answer there.
