# Connect other tools: setup guide (Zapier, Make, n8n, your own server)

One sends a signed message (a "webhook") to any web address you choose, every time something happens: an order, an invoice, a payment, a new or changed customer or product. Tools like Zapier, Make and n8n catch these and pass them on to Google Sheets, Zoho, Tally, Slack, email and hundreds more.

## Events you can send

| Event | When |
|---|---|
| `order.created` | an order is placed (by your team, on WhatsApp, or confirmed from an AI draft) |
| `order.status_changed` | an order is approved, packed, sent, delivered, completed or cancelled |
| `invoice.created` | a GST invoice is made |
| `payment.received` | a payment is recorded (by hand or through Razorpay) |
| `whatsapp.unknown_contact` | someone not in your customer list wrote on WhatsApp |
| `customer.created` / `customer.updated` / `customer.deleted` | changes to customers |
| `product.created` / `product.updated` / `product.deleted` | changes to products |

Orders, invoices and payments need the **Inventory** app; `whatsapp.unknown_contact` needs **WhatsApp Business**.

## 1. Add the app

In One, open the **App Store** and add **Connect other tools**. Then open **Connected tools** in the menu.

## 2a. Zapier

1. In Zapier, create a Zap. Trigger: **Webhooks by Zapier → Catch Hook**. Copy the webhook URL Zapier shows.
2. In One: **Connected tools → Add endpoint**. Paste the URL, choose the events (or "all"), save. **Copy the signing secret now**: it is shown only once.
3. Press **Send test**. In Zapier, press **Test trigger**: you should see a `ping` message.
4. Add the action you want (for example **Google Sheets → Create Spreadsheet Row**) and map the fields from `data`.

## 2b. Make (Integromat)

1. In Make, create a scenario. First module: **Webhooks → Custom webhook → Add**. Copy the address.
2. In One: **Connected tools → Add endpoint**, paste it, choose the events, save, and copy the signing secret.
3. In Make press **Run once**, then in One press **Send test**. Make learns the message's shape from it.
4. Add the next modules (for example **Zoho Books**, **Slack**, **Google Sheets**).

## 2c. n8n

1. In n8n, add a **Webhook** node: method **POST**, copy the **Production URL** (the test URL only works while the editor is listening).
2. In One: **Connected tools → Add endpoint**, paste it, choose the events, save, and copy the signing secret.
3. Activate the workflow, then press **Send test** in One.
4. Optional but recommended: add a **Code** node that checks the signature (below) and stops if it does not match.

## 2d. Your own server

Use an `https://` address that is reachable from the internet. We send `POST` with a JSON body and these headers:

- `x-crm-event`: the event type, for example `order.created`
- `x-crm-delivery`: a unique id for this delivery (log it; it helps when you ask us about a delivery)
- `x-crm-signature`: `t=<unix seconds>,v1=<hex>`, where `<hex>` is HMAC-SHA256 of `"<t>.<raw body>"` with your signing secret

Answer with any **2xx** status within 8 seconds. Do the slow work afterwards.

The body looks like this:

```json
{ "id": "0193…", "type": "order.created", "created_at": "2026-11-30T10:15:00.000Z",
  "data": { "entity_id": "0193…", "orderId": "0193…", "orderNo": "ORD-00012", "customerId": "…", "total": "472.00", "status": "confirmed", "source": "whatsapp" } }
```

**Check the signature** (Node.js):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';
function verify(rawBody, header, secret, toleranceSeconds = 300) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m || Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSeconds) return false;   // too old: a replay
  const expected = createHmac('sha256', secret).update(`${m[1]}.${rawBody}`).digest('hex');
  return timingSafeEqual(Buffer.from(expected), Buffer.from(m[2]));
}
```

**Python:**

```python
import hmac, hashlib, re, time
def verify(raw_body: bytes, header: str, secret: str, tolerance=300) -> bool:
    m = re.fullmatch(r"t=(\d+),v1=([0-9a-f]{64})", header or "")
    if not m or abs(time.time() - int(m[1])) > tolerance: return False
    expected = hmac.new(secret.encode(), f"{m[1]}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, m[2])
```

Use the **raw** body exactly as received (before parsing JSON), or the signature will not match.

## Good to know

- **Each event is sent once per endpoint.** If your side does not answer with 2xx, we try again after 1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours, then give up. Use the `id` field to ignore a message you already handled.
- **After 30 failures in a row** an endpoint switches itself off. Fix the receiver and switch it back on in Connected tools.
- **The delivery log** in Connected tools shows the last 50 deliveries with the HTTP status we got (never the response body).
- **We do not keep what we sent.** Once a delivery has arrived (or we gave up), its content is removed; the log keeps only the event type, status and times. A delivery that could not be sent within 72 hours is given up. Log entries are removed after 30 days.
- **Only public https addresses** are accepted: no `http://`, no `localhost`, no private network addresses.
- **New signing secret:** "Rotate secret" shows a new one once; the old one stops working at once.
- At most 10 endpoints per workspace.
