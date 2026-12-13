# WhatsApp Business: setup guide

Your customers message your WhatsApp Business number. Known customers can see their own prices and place orders by chat; your team answers from the **WhatsApp chats** page. Everything uses your own number and your own WhatsApp Business account.

## What you need

- The **Inventory** app (orders placed by chat land there). WhatsApp Business needs it.
- A **WhatsApp Business number** on Meta's Cloud API, in Meta Business Manager → WhatsApp Manager.
- A **permanent access token** for that number: in Meta Business Settings → System users, create a system user, give it the WhatsApp account, and generate a token with the `whatsapp_business_messaging` and `whatsapp_business_management` permissions.

<!-- team -->
> **One-time platform setup (the One team, not each business).** Meta sends all WhatsApp messages for the platform to one address, `https://one.thecolloidal.com/api/webhooks/whatsapp`, signed with the platform's Meta app secret. The server needs `META_APP_SECRET` and `META_WEBHOOK_VERIFY_TOKEN`, and each business's WhatsApp account must be subscribed to the platform's Meta app. Until that is done, messages do not reach One. (Set on the live server 2026-12-03: Meta app "One by The Colloidal", App ID 1164472739257682; the secret and verify token are in /data/crm.env, backed up. The webhook still has to be added in the Meta app and the app published.)
<!-- /team -->

## 1. Connect your number

### With Facebook (recommended, once the platform has it switched on)

1. In One, open the **App Store**, add **WhatsApp Business**, and open its setup.
2. Press **Connect with Facebook**. Facebook's window opens: log in, choose your business (or create one), then pick your WhatsApp number, or add a new one and type the code Meta sends to it.
3. When the window closes, the number is connected. One has checked with Meta that you gave access to exactly that number, told Meta to send its messages to One, and turned the number on. Nothing to copy.

To disconnect: the same setup page → **Disconnect**. One also tells Meta to stop sending that account's messages. The number can be connected again later.

### By hand (advanced)


1. In One, open the **App Store**, add **WhatsApp Business** (it adds what it needs), and press **Finish setup**.
2. Paste the **Phone number ID** and the **WhatsApp Business Account ID** (both in WhatsApp Manager → API setup), and the **access token**.
3. Save. Your token is stored encrypted; nobody can read it back. To change it, disconnect and connect again.

A number can belong to one workspace only.

## 2. Tell One who your customers are

Open **Customers** and save each customer's WhatsApp number (with the country code, for example `+91 98765 43210`). Only these numbers can see prices and order. Anyone else gets a polite "not registered yet" reply, and your team is told (the `whatsapp.unknown_contact` event, also sent to your webhooks if you use Connect other tools).

## 3. How customers use it

They write to your number:

- `menu` – what they can do
- `price rice` – their own prices (each customer sees only theirs)
- `add RICE-1 10`, `cart`, `remove RICE-1`, `clear`
- `confirm` – places the order in Inventory, with your prices, GST, stock and credit rules
- `status` – their last orders
- `STOP` – no more messages from you; `START` – back on

## 3b. Your products in the WhatsApp catalog

Customers can browse your products with photos inside WhatsApp, put them in a cart and send it. The cart becomes an order in One straight away, priced with **their** prices, GST, stock and credit (the catalog shows your list price with GST).

1. **Photos (kept in your own Google Drive):** Products → open a product → **Photos** → **Connect Google Drive** (once; read the note shown there first) → add photos (JPEG or PNG, at least 500 × 500 pixels, up to 10; the first is the main one). Products without a photo are not put in the catalog.
   - One creates one folder in your Drive, "One – Product photos – your business", and can open only what it puts there (nothing else in your Drive).
   - One keeps no copy of your photos. Do not delete or move them in Drive: they would disappear from your products and catalog. Removing a photo in One moves it to your Drive trash.
   - Disconnect any time (Photos → Disconnect): the photos stay in your Drive; One stops showing them.
2. **Your catalog is set up for you.** When you connect your WhatsApp number with **Connect with Facebook**, allow the catalog in Facebook's window (choose one you have, or skip). One then uses that catalog, or creates one for you in your own Meta business ("One – your business"), switches on the catalog icon and the cart in your WhatsApp chats, and sends your products to it. Nothing to copy or set up in Meta.
3. **WhatsApp catalog** page in One shows the catalog, how many products are in it and anything Meta refused. If customers do not see the catalog in WhatsApp, check in WhatsApp Manager → Catalog that it is connected to your number (Meta does not offer this step to apps yet).
4. After that, every change to a product (name, price, photos, on / off, deleted) is sent to the catalog by itself. The page shows what is in the catalog and anything Meta refused (for example a photo it could not use).

Paying: when a customer writes their UPI transaction ID (UTR, 12 digits) in the chat, it is added to their open UPI payment request, and you get a notification to check it (Payments). With several open requests, they are asked for the invoice number ("412345678901 INV-00007"). The invoice is paid only after you approve it.

## 4. Answer from WhatsApp chats

Open **WhatsApp chats**, pick a conversation and type a reply. WhatsApp allows free replies only within **24 hours** of the customer's last message; after that, send an approved template (**📝 Send a template**, see below).

## 4b. Templates: messages you can send any time

WhatsApp lets a business start a conversation, or write after 24 hours, only with a **template**: a message Meta has approved. One makes them in **your own** WhatsApp account and sends them for you.

1. Open **WhatsApp templates**. The templates already in your WhatsApp account show up by themselves.
2. **Ready-made templates (English + Hindi):** order confirmed, order dispatched, invoice with a UPI payment link, payment reminder, payment received, back in stock, new product. Tick what you want, choose English and/or Hindi, press **Submit to Meta for approval**. Approval usually takes a few minutes, at most a day; the page shows the status, and the 🔔 tells you when Meta approves or rejects one.
3. **Your own template:** **+ New template**. Give a name (small letters and `_`), the language and the category:
   - **Utility**: about something the customer already has with you: an order, a bill, a payment, a delivery. No offers.
   - **Marketing**: offers, new products, back in stock, wishes.
   Write the message; put `{{1}}`, `{{2}}` … where the customer's name, order number, amount and so on go, give an example for each (Meta reviews with them) and choose what One fills in when you send. The form tells you straight away what Meta would refuse, and shows a preview.
4. **Rejected?** The page says why and what to change. Press **Edit**, fix it, and it goes for review again.
5. **Send:** in a chat press **📝 Send a template**, press **📝 Template** next to a customer on the Customers page, **📝 WhatsApp template** on an order or **📝 WhatsApp** on an invoice (Inventory), or press **Send** next to an approved template and pick the customer. One fills in the customer, the order, the invoice amount and (with the Online payments app) a UPI payment link for that invoice. Check the preview and send. It shows in the chat.

Good to know: customers who wrote `STOP` never get templates. **Marketing** templates go only to customers who have written to you on WhatsApp before, as WhatsApp's rules ask; use a Utility template for the others. Templates with a picture at the top are not available yet.


## Good to know

- The same WhatsApp message is processed once, even if Meta sends it twice; one message can never create two orders.
- A customer who wrote `STOP` gets nothing from you (your team's messages are refused too) until they write `START`.
- If sending fails for a moment (network, Meta busy), it is tried again by itself; a refused number is marked failed with Meta's reason.
- To stop: disconnect the number in the App Store setup, or turn off WhatsApp Business. From then on messages to that number are not processed.

## Something is not working

- **No chats appear**: check that the number is connected (App Store → WhatsApp Business → Finish setup). If it is and messages still do not arrive, write to us.
- **A customer gets "not registered"**: their number on the customer does not match the number they write from (country code!).
- **Replies show "Not sent: more than 24 hours…"**: send an approved template instead (**📝 Send a template**).
- **A template stays "Waiting for Meta's review"** for more than a day: press **Refresh from Meta** on the templates page. If Meta rejected it, the reason is shown.
