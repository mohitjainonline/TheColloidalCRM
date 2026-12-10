// Online payments app UI: the workspace's payment links and their status. Runs in the shell's sandboxed frame; everything
// goes through window.crm (contract in apps/web/lib/appFrame.ts). Links themselves are made from an invoice (Inventory app).
const root = document.getElementById('app');
const ctx = await crm.ready;
const perms = new Set(ctx.perms || []);
const can = (p) => perms.has('*') || perms.has(p);

const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const money = (v) => inr.format(Number(v || 0));
const day = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const STATUS = { creating: ['Being made', ''], created: ['Sent, waiting', 'warn'], partially_paid: ['Part paid', 'info'], paid: ['Paid', 'ok'], expired: ['Expired', ''], cancelled: ['Cancelled', ''], failed: ['Could not make', 'bad'] };
const badge = (v) => { const [l, t] = STATUS[v] || [v, '']; return h('span', { class: `badge ${t}` }, l); };

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 16px}.muted{color:var(--muted)}.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;overflow:auto}
.num{text-align:right;white-space:nowrap}.badge{display:inline-block;padding:2px 9px;border-radius:99px;font-size:.82rem;background:var(--line)}.badge.ok{background:var(--ok-soft);color:var(--ok)}
.badge.warn{background:var(--warn-soft);color:var(--warn)}.badge.bad{background:var(--bad-soft);color:var(--bad)}.badge.info{background:var(--accent-soft);color:var(--accent)}.notice{background:var(--soft);border-radius:10px;padding:12px 14px;margin:0 0 14px}
.notice.warn{background:var(--warn-soft)}.empty{text-align:center;padding:36px 16px}ol{margin:6px 0 0 18px;padding:0}`));

async function render() {
  if (!can('payment.read')) { root.replaceChildren(h('p', {}, 'You do not have access to payments.')); return; }
  const [st, list] = await Promise.all([crm.api('/status'), crm.api('/requests?limit=100')]);
  if (list.status !== 200) { root.replaceChildren(h('p', {}, list.data?.error?.message || 'Could not load payment links.')); return; }
  const parts = [h('h2', {}, 'Payment links'), h('p', { class: 'sub' }, 'Links sent to customers from their invoices. A payment is recorded on the invoice by itself once your gateway (Razorpay, Cashfree or PayU) confirms it.')];
  if (st.status === 200 && !st.data.connected) parts.push(h('div', { class: 'notice warn' }, h('b', {}, 'No payment gateway is connected yet.'),
    h('ol', {}, h('li', {}, 'Make API keys at Razorpay, Cashfree or PayU.'), h('li', {}, 'In One: App Store → Online payments → Finish setup: choose the gateway and paste its keys.'),
      h('li', {}, 'In the gateway\'s dashboard: add a webhook with the address shown there.'))));
  const rows = list.data.data;
  if (!rows.length) parts.push(h('div', { class: 'card empty' }, h('div', { style: 'font-size:2rem' }, '💳'), h('h3', {}, 'No payment links yet'),
    h('p', { class: 'muted' }, 'Open Invoices & payments and press “Payment link” on an unpaid invoice.')));
  else parts.push(h('div', { class: 'card' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Invoice'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Amount'), h('th', {}, 'Made on'), h('th', {}, 'Link'))),
    h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, h('b', {}, r.invoice_no)), h('td', {}, badge(r.status), r.error ? h('div', { class: 'muted', style: 'font-size:.85rem' }, r.error) : null),
      h('td', { class: 'num' }, money(r.amount)), h('td', {}, day(r.created_at)),
      h('td', {}, r.short_url ? h('code', { style: 'word-break:break-all' }, r.short_url) : '—')))))));
  root.replaceChildren(...parts);
}
crm.onPath(() => render());
render();
