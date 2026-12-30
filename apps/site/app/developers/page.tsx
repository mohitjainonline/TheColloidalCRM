import Link from 'next/link';
import { SITE } from '../site';
import { JsonLd, breadcrumbs, page } from '../seo';

export const metadata = page('Developers: One Public API', 'Connect your website, ERP or messaging tool to One: API keys with scopes, HMAC signing, idempotent POSTs, paging, and an External channel for your own messaging tool. OpenAPI spec and curl examples.', '/developers');

const BASE = `${SITE.appUrl}/api/public/v1`;
const Code = ({ children }: { children: string }) => <pre><code>{children}</code></pre>;

/** N9 One Public API + N9b External channel: the developer guide. Truthful: only what the API does. */
export default function Developers() {
  return (<section className="band"><div className="wrap guide">
    <JsonLd data={breadcrumbs([['Home', '/'], ['Developers', '/developers']])} />
    <nav className="crumbs" aria-label="Breadcrumb"><Link href="/">Home</Link> › Developers</nav>
    <h1>One Public API</h1>
    <p className="note"><b>New.</b> The Public API and the External channel come with the latest One release. If you do not see <b>Settings → API</b> in your One yet, it is on its way: <Link href="/contact">write to us</Link>.</p>
    <p>Let your own systems (website, ERP, mobile app, a messaging tool) read and add data in One, <b>server to server</b>. Each business makes its own keys; a key can do only what you allow.
      Machine-readable spec: <a href="/openapi.json">openapi.json</a> (OpenAPI 3.1).</p>

    <h2>1. Make a key</h2>
    <ol>
      <li>In One, open <b>Settings → API → New API key</b> (people who can connect accounts see this).</li>
      <li>Choose the <b>scopes</b> (per module, read and/or write): customers, products, prices, stock, orders, invoices, payments, leads, helpdesk, channel.</li>
      <li>Choose a <b>role</b> (the most the key may do) and the <b>person</b> it acts as: it sees only the records that person sees.</li>
      <li>Optional: an <b>expiry date</b>, an <b>IP allowlist</b>, <b>signed calls only</b>, and calls a minute (60 by default).</li>
      <li>Copy the key (<code>one_live_…</code>) and the signing secret (<code>ones_…</code>). They are shown <b>once</b>; One keeps only a hash of the key. Lost it? Rotate the key.</li>
    </ol>

    <h2>2. Call the API</h2>
    <p>Base address: <code>{BASE}</code>. HTTPS only. Send the key as <code>Authorization: Bearer</code>. Browsers cannot call it (no CORS): call it from your server.</p>
    <Code>{`curl ${BASE}/customers?limit=25 \\
  -H "Authorization: Bearer one_live_XXXXXXXXXXXX_..."`}</Code>
    <Code>{`curl -X POST ${BASE}/customers \\
  -H "Authorization: Bearer one_live_..." \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: website-signup-8841" \\
  -d '{"businessName":"Sharma Stores","whatsappNumber":"+919811100001"}'`}</Code>
    <table className="plain"><thead><tr><th>Call</th><th>Scope</th></tr></thead><tbody>
      <tr><td><code>GET /customers</code>, <code>GET /customers/:id</code>, <code>POST /customers</code>, <code>PATCH /customers/:id</code></td><td>customers:read / write</td></tr>
      <tr><td><code>GET /customers/:id/price?productId=&amp;qty=</code></td><td>prices:read</td></tr>
      <tr><td><code>GET /products</code>, <code>GET /products/:id</code></td><td>products:read</td></tr>
      <tr><td><code>GET /stock/:productId</code></td><td>stock:read (Inventory app)</td></tr>
      <tr><td><code>GET /orders</code>, <code>GET /orders/:id</code>, <code>POST /orders</code></td><td>orders:read / write (Inventory app)</td></tr>
      <tr><td><code>GET /invoices</code>, <code>GET /invoices/:id</code>, <code>GET /payments</code></td><td>invoices:read, payments:read</td></tr>
      <tr><td><code>GET /leads</code>, <code>GET /leads/:id</code>, <code>POST /leads</code></td><td>leads:read / write (Leads app)</td></tr>
      <tr><td><code>POST /tickets</code>, <code>GET /tickets/:id</code></td><td>helpdesk:read / write (Helpdesk app)</td></tr>
      <tr><td><code>/channel/…</code> (below)</td><td>channel:read / write</td></tr>
    </tbody></table>
    <p>The key also needs the matching permission in its role (for example a salesperson role cannot read invoices), and the business must have the app.</p>

    <h3>Lists and paging</h3>
    <p>Lists take <code>limit</code> (1–100, default 25) and their filters (for example <code>q</code>, <code>status</code>, <code>customerId</code>). The answer is <code>{'{"data":[…],"next_cursor":"…"}'}</code>; pass <code>cursor=next_cursor</code> for the next page; <code>null</code> means the last page.</p>

    <h3>Errors</h3>
    <p>Every error has the same shape: <code>{'{"error":{"code":"scope_missing","message":"…"}}'}</code>. Codes include <code>invalid_key</code>, <code>key_revoked</code>, <code>key_expired</code>, <code>ip_not_allowed</code>,
      <code>scope_missing</code>, <code>forbidden</code>, <code>validation_error</code>, <code>not_found</code>, <code>rate_limited</code> (with <code>Retry-After</code>), <code>quota_exceeded</code>, <code>signature_required</code>, <code>bad_signature</code>, <code>replayed</code>, <code>idempotency_conflict</code>.</p>

    <h3>Idempotency</h3>
    <p>Send <code>Idempotency-Key</code> (8–200 characters) on a POST. The same key again within a day gives the first answer again (with <code>Idempotent-Replay: true</code>) and nothing is made twice; the same key with a different body gives 422. <code>POST /orders</code> always needs one.</p>

    <h3>Limits</h3>
    <p>Each key has its own calls a minute (60 by default) and each business 20,000 calls a day. Many refused calls in a short time ring the bell for the business&apos;s admins.</p>

    <h3>Signed calls (HMAC)</h3>
    <p>With <b>signed calls only</b> on the key (or whenever you send the headers), add <code>X-One-Timestamp</code> (Unix seconds) and <code>X-One-Signature</code> = hex HMAC-SHA256 of
      <code>{'${timestamp}.${METHOD}${path with query}${raw body}'}</code> with your signing secret. The path starts with <code>/public/v1/</code>. A timestamp older than 5 minutes, or the same signature twice, is refused.</p>
    <Code>{`TS=$(date +%s); BODY='{"businessName":"Gupta Traders"}'
SIG=$(printf '%s' "$TS.POST/public/v1/customers$BODY" | openssl dgst -sha256 -hmac "$ONE_SIGNING_SECRET" -hex | sed 's/^.* //')
curl -X POST ${BASE}/customers -H "Authorization: Bearer $ONE_KEY" -H "Content-Type: application/json" \\
  -H "X-One-Timestamp: $TS" -H "X-One-Signature: $SIG" -d "$BODY"`}</Code>

    <h3>Usage and logs</h3>
    <p><b>Settings → API → Show usage</b>: calls per day, route and key (90 days) and the last calls (7 days). Only the method, route, status, time and address are kept, never what you sent.</p>

    <h2 id="external-channel">3. External channel: join your own messaging tool</h2>
    <p>Use any messaging tool you already have (another WhatsApp tool, Interakt, WATI, AiSensy, an SMS gateway, a Telegram bot) with One. One does not run any unofficial WhatsApp connection itself; your tool, its account and its rules are yours.</p>
    <ol>
      <li>In One: <b>Settings → API → External channel → Add channel</b>. Give the https address where your tool takes &quot;send this message&quot; requests. Copy the <b>webhook secret</b> (shown once) and the <code>channelId</code>.</li>
      <li>Make an API key with the scopes <code>channel:read</code> and <code>channel:write</code>.</li>
      <li>In your tool, for every message from a contact, call One:</li>
    </ol>
    <Code>{`curl -X POST ${BASE}/channel/messages \\
  -H "Authorization: Bearer one_live_..." -H "Content-Type: application/json" \\
  -d '{"channelId":"<channelId>","from":{"id":"+919811100001","phone":"+919811100001","name":"Mr Sharma"},
       "text":"Rice ka rate?","messageId":"tool-msg-123"}'`}</Code>
    <p>One keeps it in <b>External chats</b>, matches the customer by phone, makes a lead for an unknown number if you switched that on, and starts your <b>Workflows</b> (trigger &quot;A message comes&quot;) and <b>Helpdesk</b> rules. The same <code>messageId</code> twice is kept once.</p>
    <p>When your team (External chats) or a workflow (step &quot;Reply on the same chat&quot;) replies, One POSTs to your address:</p>
    <Code>{`POST https://your-tool.example.com/one/send
X-One-Timestamp: 1767052800
X-One-Signature: <hex HMAC-SHA256(webhook secret, "1767052800." + raw body)>
X-One-Message-Id: 0193f6c2-...

{"type":"message.send","id":"0193f6c2-...","channelId":"...","threadId":"...",
 "to":{"id":"+919811100001","phone":"+919811100001","name":"Mr Sharma"},"customerId":"...","text":"Rs 500 for 5 kg","createdAt":"2026-12-30T10:00:00.000Z"}`}</Code>
    <p>Check the signature, send the message, and answer 2xx. If your tool does not answer 2xx, One tries again 6 times over about an hour, then marks the reply failed and rings the bell. Then report what happened:</p>
    <Code>{`curl -X POST ${BASE}/channel/status -H "Authorization: Bearer one_live_..." -H "Content-Type: application/json" \\
  -d '{"messageId":"0193f6c2-...","status":"delivered","externalId":"tool-out-77"}'`}</Code>
    <p>Statuses: <code>sent</code>, <code>delivered</code>, <code>read</code>, <code>failed</code> (with <code>error</code>). Your tool can also read chats (<code>GET /channel/threads</code>, <code>GET /channel/threads/:id/messages</code>) and reply (<code>POST /channel/threads/:id/reply</code>).</p>

    <h2>Security in short</h2>
    <ul>
      <li>Keys are stored as a hash; signing and webhook secrets are encrypted. Revoke or rotate a key at any time.</li>
      <li>A key never does more than its scopes, its role and its person allow, and only in its own business.</li>
      <li>HTTPS only, no CORS, optional IP allowlist, optional HMAC signatures with replay protection, rate limits.</li>
    </ul>
    <p className="note">Questions? <Link href="/contact">Write to us</Link>.</p>
  </div></section>);
}
