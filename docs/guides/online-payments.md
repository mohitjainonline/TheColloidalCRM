# Online payments: setup guide

Send your customers a Razorpay payment link for any unpaid invoice. When they pay, the payment is recorded on the invoice by itself. The money goes to your own Razorpay account; One never holds it.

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
