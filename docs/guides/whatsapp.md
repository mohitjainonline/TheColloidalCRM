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

## 4. Answer from WhatsApp chats

Open **WhatsApp chats**, pick a conversation and type a reply. WhatsApp allows free replies only within **24 hours** of the customer's last message; after that the box is closed (template messages are not built yet).

## Good to know

- The same WhatsApp message is processed once, even if Meta sends it twice; one message can never create two orders.
- A customer who wrote `STOP` gets nothing from you (your team's messages are refused too) until they write `START`.
- If sending fails for a moment (network, Meta busy), it is tried again by itself; a refused number is marked failed with Meta's reason.
- To stop: disconnect the number in the App Store setup, or turn off WhatsApp Business. From then on messages to that number are not processed.

## Something is not working

- **No chats appear**: check that the number is connected (App Store → WhatsApp Business → Finish setup). If it is and messages still do not arrive, write to us.
- **A customer gets "not registered"**: their number on the customer does not match the number they write from (country code!).
- **Replies show "Not sent: more than 24 hours…"**: the customer has to write first; templates are not available yet.
