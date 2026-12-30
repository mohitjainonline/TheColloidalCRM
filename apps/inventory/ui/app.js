// Inventory app UI: Orders, Invoices & payments, Stock. Runs inside the shell's sandboxed frame: no network, no login
// token. Everything goes through window.crm (contract in apps/web/lib/appFrame.ts) and reaches only this app's routes;
// customers and products (core's master data) come through the app's /lookup routes.
const root = document.getElementById('app');
const ctx = await crm.ready;
const perms = new Set(ctx.perms || []);
const can = (p) => perms.has('*') || perms.has(p);
const hasApp = (slug) => (ctx.apps || []).includes(slug);

// ------------------------------------------------------------------ small helpers
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const money = (v) => inr.format(Number(v || 0));
const qty = (v) => String(Number(v || 0));
const day = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const errText = (r) => r?.data?.error?.message || (r?.status === 403 ? 'You are not allowed to do this.' : 'Something went wrong. Please try again.');
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`);
async function api(path, opts) {
  const r = await crm.api(path, opts);
  if (r.status >= 400) throw Object.assign(new Error(errText(r)), { r });
  return r.data;
}
const ORDER_STATUS = { pending_approval: ['Needs approval', 'warn'], confirmed: ['Confirmed', 'info'], processing: ['Being packed', 'info'], dispatched: ['On the way', 'info'],
  delivered: ['Delivered', 'ok'], completed: ['Completed', 'ok'], cancelled: ['Cancelled', 'bad'], draft: ['Draft', ''] };
const INVOICE_STATUS = { issued: ['Unpaid', 'warn'], partially_paid: ['Part paid', 'info'], paid: ['Paid', 'ok'], credited: ['Credited', 'info'], void: ['Cancelled', 'bad'] };
const badge = (map, v) => { const [label, tone] = map[v] || [v, '']; return h('span', { class: `badge ${tone}` }, label); };
const NEXT = { confirmed: ['processing', 'Start packing'], processing: ['dispatched', 'Mark as sent'], dispatched: ['delivered', 'Mark as delivered'], delivered: ['completed', 'Complete'] };
const MOVES = { opening: 'Opening stock', adjustment: 'Manual change', reserve: 'Reserved for an order', release: 'Order cancelled', consume: 'Sent to customer' };
const METHODS = [['upi', 'UPI'], ['cash', 'Cash'], ['bank_transfer', 'Bank transfer'], ['cheque', 'Cheque']];

document.head.append(h('style', {}, `
h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 16px}.muted{color:var(--muted)}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.right{margin-left:auto}.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;overflow:auto}.num{text-align:right;white-space:nowrap}
tr.click{cursor:pointer}tr.click:hover{background:var(--soft)}.badge{display:inline-block;padding:2px 9px;border-radius:99px;font-size:.82rem;background:var(--line)}
.badge.ok{background:var(--ok-soft);color:var(--ok)}.badge.warn{background:var(--warn-soft);color:var(--warn)}.badge.bad{background:var(--bad-soft);color:var(--bad)}.badge.info{background:var(--accent-soft);color:var(--accent)}
button.small{padding:4px 10px;font-size:.88rem}button.danger{border-color:var(--bad);color:var(--bad)}button:disabled{opacity:.5;cursor:default}
.empty{text-align:center;padding:36px 16px}.empty .icon{font-size:2rem}.notice{background:var(--soft);border-radius:10px;padding:10px 14px;margin:10px 0}.notice.warn{background:var(--warn-soft)}
.err{color:var(--bad);margin-top:8px}label.f{display:block;margin:0 0 12px}label.f span{display:block;font-weight:600;margin-bottom:4px}label.f small{color:var(--muted)}
.overlay{position:fixed;inset:0;background:rgba(20,26,38,.45);display:flex;align-items:flex-start;justify-content:center;padding:40px 12px;overflow:auto;z-index:9}
.modal{background:var(--surface);border-radius:14px;max-width:520px;width:100%;padding:20px;box-shadow:0 10px 40px rgba(0,0,0,.2)}.modal.wide{max-width:780px}
.modal h3{margin:0 0 14px}.foot{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap}.tabs{margin-bottom:14px}`));

function modal(title, body, footer = [], wide = false) {
  const close = () => overlay.remove();
  const overlay = h('div', { class: 'overlay', onclick: (e) => { if (e.target === overlay) close(); } },
    h('div', { class: `modal${wide ? ' wide' : ''}`, role: 'dialog', 'aria-label': title }, h('h3', {}, title), body,
      h('div', { class: 'foot' }, ...footer, h('button', { onclick: close }, footer.length ? 'Close' : 'Done'))));
  document.body.append(overlay);
  return close;
}
const field = (label, input, hint) => h('label', { class: 'f' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);
const empty = (icon, title, text, action) => h('div', { class: 'card empty' }, h('div', { class: 'icon' }, icon), h('h3', {}, title), h('p', { class: 'muted' }, text), action || null);
const head = (title, sub, ...actions) => h('div', { class: 'row', style: 'margin-bottom:12px;align-items:flex-start' }, h('div', {}, h('h2', {}, title), h('p', { class: 'sub' }, sub)), h('div', { class: 'right row' }, ...actions));
const fail = (e) => crm.toast(e.message, true);

// ------------------------------------------------------------------ Orders
async function ordersPage() {
  const newBtn = can('order.create') ? h('button', { class: 'primary', onclick: newOrder }, '+ New order') : null;
  let rows;
  try { rows = (await api('/orders?limit=50')).data; } catch (e) { return [head('Orders', ''), h('p', { class: 'err' }, e.message)]; }
  const body = rows.length === 0
    ? empty('🧾', 'No orders yet', 'Create an order by choosing a customer and what they want; prices and GST are worked out for you. Customers and products are added in the main menu.',
        can('order.create') ? h('button', { class: 'primary', onclick: newOrder }, '+ Create the first order') : null)
    : h('div', { class: 'card' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Order'), h('th', {}, 'Customer'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Total'), h('th', {}, 'Date'))),
        h('tbody', {}, rows.map((o) => h('tr', { class: 'click', onclick: () => showOrder(o.id) },
          h('td', {}, h('b', {}, o.order_no)), h('td', {}, o.customer_name), h('td', {}, badge(ORDER_STATUS, o.status)), h('td', { class: 'num' }, money(o.total)), h('td', {}, day(o.created_at)))))));
  return [head('Orders', 'Orders from your customers. Prices and GST are worked out for you.', newBtn), body];
}

async function newOrder() {
  const [cs, ps] = await Promise.all([api('/lookup/customers?limit=100').catch(() => ({ data: [] })), api('/lookup/products?active=true&limit=100').catch(() => ({ data: [], stockTracking: false }))]);
  const tracking = ps.stockTracking;
  const customer = h('select', { required: true, 'aria-label': 'Customer' }, h('option', { value: '' }, 'Choose a customer…'), cs.data.map((c) => h('option', { value: c.id }, c.business_name)));
  const lines = h('div', {});
  const err = h('div', { class: 'err' });
  const addLine = () => {
    const warn = h('span', {});
    const product = h('select', { style: 'flex:1;min-width:200px', 'aria-label': 'Product' }, h('option', { value: '' }, 'Choose a product…'),
      ps.data.map((p) => h('option', { value: p.id }, `${p.name} · ${money(p.base_price)}${tracking && p.track_stock ? ` · ${qty(p.available)} in stock` : ''}`)));
    const n = h('input', { type: 'number', min: '0.001', step: 'any', value: '1', style: 'width:100px', 'aria-label': 'Quantity' });
    const check = () => { const p = ps.data.find((x) => x.id === product.value); warn.replaceChildren(p && tracking && p.track_stock && Number(n.value) > Number(p.available) ? h('span', { class: 'badge warn' }, `Only ${qty(p.available)} in stock`) : ''); };
    product.onchange = check; n.oninput = check;
    const line = h('div', { class: 'row line', style: 'margin-bottom:8px' }, product, n, h('button', { type: 'button', class: 'small', 'aria-label': 'Remove item', onclick: () => { if (lines.children.length > 1) line.remove(); } }, '✕'), warn);
    line._get = () => ({ productId: product.value, qty: Number(n.value) });
    lines.append(line);
  };
  addLine();
  const key = uuid();   // one key per form: a double click or a retry never makes two orders
  const save = h('button', { class: 'primary', onclick: async () => {
    const chosen = [...lines.children].map((l) => l._get()).filter((l) => l.productId);
    if (!customer.value || !chosen.length) { err.textContent = 'Choose a customer and at least one product.'; return; }
    save.disabled = true; err.textContent = '';
    try {
      const o = await api('/orders', { method: 'POST', body: { customerId: customer.value, lines: chosen, idempotencyKey: key } });
      crm.toast(`Order ${o.order_no} created: ${money(o.total)}`); close(); render();
    } catch (e) { err.textContent = e.message; save.disabled = false; }
  } }, 'Create order');
  const close = modal('New order', h('div', {},
    cs.data.length === 0 ? h('div', { class: 'notice' }, 'You have no customers yet. Add a customer first (Customers in the main menu).') : field('Customer', customer),
    h('div', { class: 'f' }, h('b', {}, 'Items'), lines, h('button', { type: 'button', class: 'small', onclick: addLine }, '+ Add another item')),
    ps.data.length === 0 ? h('div', { class: 'notice' }, 'You have no products yet. Add a product first (Products in the main menu).') : null,
    h('p', { class: 'muted' }, 'The total, discounts and GST are calculated when you create the order.'), err), [save], true);
}

async function showOrder(id) {
  let o;
  try { o = await api(`/orders/${id}`); } catch (e) { return fail(e); }
  const act = (label, path, body) => async () => {
    try { await api(path, { method: 'POST', body }); crm.toast(label); close(); render(); } catch (e) { fail(e); }
  };
  const btns = [];
  if (can('order.cancel') && !['cancelled', 'completed', 'delivered', 'dispatched'].includes(o.status))
    btns.push(h('button', { class: 'danger', onclick: () => { const reason = prompt('Why is this order being cancelled?'); if (reason && reason.trim().length >= 3) act('Order cancelled', `/orders/${o.id}/cancel`, { reason: reason.trim() })(); } }, 'Cancel order'));
  if (can('order.approve') && o.status === 'pending_approval') btns.push(h('button', { class: 'primary', onclick: act('Order approved', `/orders/${o.id}/approve`, {}) }, 'Approve'));
  if (can('order.update') && NEXT[o.status]) btns.push(h('button', { onclick: act(NEXT[o.status][1], `/orders/${o.id}/status`, { to: NEXT[o.status][0] }) }, NEXT[o.status][1]));
  if (can('invoice.write') && !['cancelled', 'pending_approval'].includes(o.status)) btns.push(h('button', { class: 'primary', onclick: act('Invoice created', `/orders/${o.id}/invoice`, {}) }, 'Create invoice'));
  // WhatsApp templates (P40): the WhatsApp app's send dialog, filled for this customer and order
  if (hasApp('whatsapp') && can('comms.send') && o.customer_id && crm.go) btns.push(h('button', { onclick: () => { close(); crm.go('whatsapp', `/send/${o.customer_id}/order/${o.id}`); } }, '📝 WhatsApp template'));
  const close = modal(`Order ${o.order_no}`, h('div', {},
    h('p', {}, badge(ORDER_STATUS, o.status), h('span', { class: 'muted' }, ` · ${o.customer_name} · ${day(o.created_at)}`)),
    h('div', { class: 'card' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Item'), h('th', { class: 'num' }, 'Qty'), h('th', { class: 'num' }, 'Price'), h('th', { class: 'num' }, 'GST'), h('th', { class: 'num' }, 'Amount'))),
      h('tbody', {}, (o.lines || []).map((l) => h('tr', {}, h('td', {}, l.name_snapshot), h('td', { class: 'num' }, qty(l.qty)), h('td', { class: 'num' }, money(l.unit_price)), h('td', { class: 'num' }, `${Number(l.tax_rate)}%`), h('td', { class: 'num' }, money(l.line_total))))))),
    h('p', { style: 'text-align:right;font-size:1.1rem' }, h('b', {}, `Total ${money(o.total)}`), h('span', { class: 'muted' }, ' (GST included)')),
    o.status === 'pending_approval' ? h('div', { class: 'notice warn' }, 'This order needs approval. Someone with approval rights needs to approve it.') : null), btns, true);
}

// ------------------------------------------------------------------ Invoices & payments
let invoiceFilter = 'all';
async function invoicesPage() {
  let rows;
  try { rows = (await api('/invoices?limit=100')).data; } catch (e) { return [head('Invoices & payments', ''), h('p', { class: 'err' }, e.message)]; }
  const open = (i) => ['issued', 'partially_paid'].includes(i.status);
  const today = new Date(new Date().toDateString());
  const overdue = (i) => !!i.due_date && open(i) && new Date(i.due_date) < today;
  const unpaid = rows.filter(open).reduce((s, i) => s + Number(i.balance), 0);
  const shown = rows.filter((i) => invoiceFilter === 'all' || (invoiceFilter === 'paid' ? i.status === 'paid' : open(i)));
  const sub = 'Invoices are made from orders. Record payments here as they arrive.';
  if (rows.length === 0) return [head('Invoices & payments', sub), empty('💰', 'No invoices yet', 'Open an order and choose “Create invoice”. It becomes a GST invoice you can download and share.')];
  const tab = (k, label) => h('button', { class: invoiceFilter === k ? 'primary small' : 'small', onclick: () => { invoiceFilter = k; render(); } }, label);
  return [head('Invoices & payments', sub),
    h('div', { class: 'row tabs' }, tab('all', 'All'), tab('unpaid', 'Waiting for payment'), tab('paid', 'Paid'), h('span', { class: 'right muted' }, 'To collect: ', h('b', {}, money(unpaid)))),
    h('div', { class: 'card' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Invoice'), h('th', {}, 'Customer'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Total'), h('th', { class: 'num' }, 'To pay'), h('th', {}, 'Due'), h('th', {}))),
      h('tbody', {}, shown.map((i) => h('tr', {},
        h('td', {}, h('b', {}, i.invoice_no), i.type === 'credit_note' ? h('span', { class: 'badge info', style: 'margin-left:6px' }, 'Credit note') : null,
          i.irn_status === 'active' ? h('span', { class: 'badge ok', style: 'margin-left:6px' }, 'IRN') : null, h('div', { class: 'muted', style: 'font-size:.85rem' }, day(i.issue_date))), h('td', {}, i.customer_name),
        h('td', {}, badge(INVOICE_STATUS, i.status)), h('td', { class: 'num' }, money(i.total)), h('td', { class: 'num' }, open(i) ? h('b', {}, money(i.balance)) : '—'),
        h('td', {}, overdue(i) ? h('span', { class: 'badge bad' }, `Overdue · ${day(i.due_date)}`) : day(i.due_date)),
        h('td', {}, h('div', { class: 'row', style: 'justify-content:flex-end' },
          can('payment.record') && open(i) ? h('button', { class: 'primary small', onclick: () => recordPayment(i) }, 'Record payment') : null,
          hasApp('payments') && can('payment.record') && open(i) ? h('button', { class: 'small', onclick: () => upiRequest(i) }, 'UPI request') : null,
          hasApp('payments') && can('payment.record') && open(i) ? h('button', { class: 'small', onclick: () => paymentLink(i) }, 'Payment link') : null,
          hasApp('whatsapp') && can('comms.send') && i.customer_id && crm.go ? h('button', { class: 'small', title: 'Send a WhatsApp template', onclick: () => crm.go('whatsapp', `/send/${i.customer_id}/invoice/${i.id}`) }, '📝 WhatsApp') : null,
          can('invoice.write') && open(i) && Number(i.amount_paid) === 0 && i.irn_status !== 'active' ? h('button', { class: 'small', onclick: () => voidInvoice(i) }, 'Cancel') : null,
          can('invoice.write') && i.type !== 'credit_note' && i.status !== 'void' ? h('button', { class: 'small', onclick: () => creditNote(i) }, 'Credit note') : null,
          i.status !== 'void' ? h('button', { class: 'small', onclick: () => einvoiceFor(i) }, 'E-invoice') : null,
          h('button', { class: 'small', onclick: () => crm.open(`/invoices/${i.id}/pdf`) }, 'PDF'))))))),
      shown.length === 0 ? h('p', { class: 'muted', style: 'padding:16px' }, 'Nothing here.') : null)];
}

function recordPayment(i) {
  const amount = h('input', { type: 'number', min: '0.01', max: String(Number(i.balance)), step: '0.01', value: String(Number(i.balance)), required: true });
  const method = h('select', {}, METHODS.map(([v, l]) => h('option', { value: v }, l)));
  method.value = 'bank_transfer';
  const reference = h('input', { maxlength: '100', placeholder: 'Optional: UTR, cheque number' });
  const err = h('div', { class: 'err' });
  const save = h('button', { class: 'primary', onclick: async () => {
    save.disabled = true; err.textContent = '';
    try {
      await api('/payments', { method: 'POST', body: { customerId: i.customer_id, invoiceId: i.id, amount: Number(amount.value).toFixed(2), method: method.value, ...(reference.value.trim() ? { reference: reference.value.trim() } : {}) } });
      crm.toast(`Payment of ${money(amount.value)} recorded`); close(); render();
    } catch (e) { err.textContent = e.message; save.disabled = false; }
  } }, 'Save payment');
  const close = modal(`Record payment · ${i.invoice_no}`, h('div', {},
    h('p', { class: 'muted', style: 'margin-top:0' }, `${i.customer_name} still owes `, h('b', {}, money(i.balance)), ' on this invoice.'),
    field('Amount received (₹)', amount, 'Change it if they paid only part.'), field('How did they pay?', method), field('Reference', reference), err), [save]);
}

// a Razorpay link from the Online payments app (asked through the shell); the payment is recorded here once Razorpay confirms it
async function paymentLink(i) {
  const r = await crm.action('payment_link', { invoiceId: i.id });
  if (r.status !== 201) return crm.toast(errText(r), true);
  const url = r.data.short_url;
  const box = h('input', { value: url, readonly: true, style: 'width:100%', onfocus: (e) => e.target.select() });
  modal(`Payment link · ${i.invoice_no}`, h('div', {}, h('p', {}, 'Send this link to your customer. The payment is recorded here automatically once they pay.'), box),
    [h('button', { onclick: async () => { try { await navigator.clipboard.writeText(url); crm.toast('Link copied'); } catch { box.focus(); crm.toast('Select the link and copy it', true); } } }, 'Copy link')]);
}

// a free UPI payment request (Online payments app): the customer pays into the merchant's own UPI ID; the invoice is marked
// paid only after the merchant confirms the UTR (Payments page)
async function upiRequest(i, accountId) {
  const r = await crm.action('upi_request', { invoiceId: i.id, ...(accountId ? { accountId } : {}) });
  if (r.status !== 200 && r.status !== 201) return crm.toast(errText(r), true);
  const d = r.data;
  const qr = h('div', { style: 'background:#fff;padding:8px;border-radius:10px;width:170px;border:1px solid var(--line)' }); qr.innerHTML = d.qrSvg;   // made by the payments app's server
  const digits = (d.whatsapp.customerNumber || '').replace(/\D/g, '');
  // several UPI IDs: choose where this payment goes (a new request to that ID replaces the waiting one)
  let pick = null;
  if ((d.accounts || []).length > 1) {
    pick = h('select', {}, d.accounts.map((a) => h('option', { value: a.id }, `${a.label} · ${a.upiId}${a.isDefault ? ' (default)' : ''}`)));
    pick.value = d.transaction.upi_account_id || d.accounts[0].id;
    pick.addEventListener('change', () => { close(); upiRequest(i, pick.value); });
  }
  const close = modal(`UPI request · ${i.invoice_no}`, h('div', {},
    h('p', { style: 'margin-top:0' }, `${money(d.transaction.amount)} to `, h('b', {}, d.transaction.payee_upi_id || 'your UPI ID'), `. Send the link to ${i.customer_name}; their UPI app opens with the amount filled in.`),
    pick ? field('Pay into', pick) : null,
    h('div', { class: 'row', style: 'align-items:flex-start' }, qr, h('div', { style: 'flex:1;min-width:200px' },
      h('code', { style: 'word-break:break-all;display:block' }, d.url),
      h('p', { class: 'muted' }, 'When they pay, they can send you the UTR. Check it in your bank statement and approve it on the Payments page; only then is the invoice paid.')))),
    [h('button', { onclick: () => crm.copy(d.url) }, 'Copy link'),
     digits ? h('button', { class: 'primary', onclick: () => crm.external(`https://wa.me/${digits}?text=${encodeURIComponent(d.whatsapp.text)}`) }, 'WhatsApp') : h('button', { onclick: () => crm.copy(d.whatsapp.text) }, 'Copy message')]);
}

async function voidInvoice(i) {
  const reason = prompt(`Why is invoice ${i.invoice_no} being cancelled?`);
  if (!reason || reason.trim().length < 3) return;
  try { await api(`/invoices/${i.id}/void`, { method: 'POST', body: { reason: reason.trim() } }); crm.toast('Invoice cancelled'); render(); } catch (e) { fail(e); }
}

// ------------------------------------------------------------------ N16: credit notes and e-invoice (free government portal)
async function creditNote(i) {
  let inv; try { inv = await api(`/invoices/${i.id}`); } catch (e) { return fail(e); }
  const reason = h('input', { maxlength: '300', placeholder: 'For example: goods returned, rate difference' });
  const rows = inv.lines.map((l) => ({ l, n: h('input', { type: 'number', min: '0', step: 'any', value: '0', style: 'width:90px', 'aria-label': `Quantity of ${l.description}` }) }));
  const err = h('div', { class: 'err' });
  const save = h('button', { class: 'primary', onclick: async (e) => {
    const lines = rows.filter((r) => Number(r.n.value) > 0).map((r) => ({ lineNo: r.l.line_no, qty: Number(r.n.value) }));
    if (reason.value.trim().length < 3) { err.textContent = 'Say why (at least 3 letters).'; return; }
    e.target.disabled = true;
    try { const n = await api(`/invoices/${i.id}/credit-note`, { method: 'POST', body: { reason: reason.value.trim(), ...(lines.length ? { lines } : {}) } }); crm.toast(`Credit note ${n.invoice_no}: ${money(n.total)}`); close(); render(); }
    catch (x) { err.textContent = x.message; e.target.disabled = false; }
  } }, 'Issue credit note');
  const close = modal(`Credit note against ${i.invoice_no}`, h('div', {},
    h('p', { class: 'muted', style: 'margin-top:0' }, 'GST is reversed in proportion. Leave all quantities at 0 to credit everything not credited yet (with shipping).'),
    field('Reason', reason), h('table', {}, h('tbody', {}, rows.map(({ l, n }) => h('tr', {}, h('td', {}, l.description), h('td', { class: 'num muted' }, `of ${qty(l.qty)}`), h('td', {}, n))))), err), [save], true);
}

const ADDR = [['legal_name', 'Legal name'], ['line1', 'Address line 1'], ['line2', 'Address line 2'], ['city', 'City / place'], ['pincode', 'PIN code'], ['state_code', 'State code (2 digits)']];
const addressForm = (a) => {
  const ins = Object.fromEntries(ADDR.map(([k]) => [k, h('input', { value: (a && a[k]) || '' })]));
  return { el: h('div', {}, ADDR.map(([k, l]) => field(l, ins[k]))), get: () => Object.fromEntries(Object.entries(ins).map(([k, v]) => [k, v.value.trim() || null])) };
};

async function einvoiceFor(i) {
  let x, inv;
  try { [x, inv] = await Promise.all([api(`/invoices/${i.id}/einvoice`), api(`/invoices/${i.id}`)]); } catch (e) { return fail(e); }
  const btns = [];
  const done = (msg) => { crm.toast(msg); close(); render(); };
  const body = h('div', {});
  if (inv.irn_status === 'active') {
    body.append(h('div', { class: 'notice' }, h('b', {}, 'IRN: '), h('code', { style: 'word-break:break-all' }, inv.irn), h('div', {}, `Ack no ${inv.ack_no || '—'} · ${inv.ack_date || '—'}`),
      h('div', { class: 'muted' }, 'The invoice is locked. The PDF shows the IRN and the signed QR code.')));
    if (can('invoice.write')) {
      const reason = h('select', {}, [['1', 'Duplicate'], ['2', 'Data entry mistake'], ['3', 'Order cancelled'], ['4', 'Others']].map(([v, l]) => h('option', { value: v }, l)));
      const remark = h('input', { maxlength: '100' });
      body.append(h('h4', {}, 'Cancelled it on the portal?'), h('p', { class: 'muted' }, 'The portal allows cancelling only within 24 hours. After that, issue a credit note.'), field('Reason', reason), field('Remark', remark));
      btns.push(h('button', { class: 'danger', onclick: async () => { try { await api(`/invoices/${i.id}/irn/cancel`, { method: 'POST', body: { reason: reason.value, remark: remark.value.trim() } }); done('IRN cancellation recorded'); } catch (e) { fail(e); } } }, 'Record cancellation'));
    }
  } else {
    body.append(x.errors.length ? h('div', { class: 'notice warn' }, h('b', {}, 'Fix these before uploading:'), h('ul', {}, x.errors.map((m) => h('li', {}, m))))
      : h('div', { class: 'notice' }, 'Ready. Download the file and upload it on einvoice1.gst.gov.in (bulk upload).'),
      x.warnings.length ? h('ul', { class: 'muted' }, x.warnings.map((m) => h('li', {}, m))) : null);
    if (!x.errors.length) btns.push(h('button', { class: 'primary', onclick: () => crm.open(`/invoices/${i.id}/einvoice.json`) }, 'Download JSON'));
    if (can('invoice.write')) {
      const b = addressForm(typeof inv.buyer_snapshot === 'string' ? JSON.parse(inv.buyer_snapshot) : inv.buyer_snapshot);
      const t = Object.fromEntries([['vehicle_no', 'Vehicle number'], ['transporter_id', 'Transporter ID (GSTIN)'], ['transporter_name', 'Transporter name'], ['distance_km', 'Distance (km, 0 = from PIN codes)']]
        .map(([k, l]) => [k, { l, el: h('input', { value: inv[k] ?? '' }) }]));
      const irn = h('input', { placeholder: '64 characters' }), ack = h('input'), ackDt = h('input', { placeholder: '2026-12-30 18:05:00' }), qr = h('textarea', { rows: '3', style: 'width:100%' });
      const saveTransport = async () => {
        const d = t.distance_km.el.value.trim();
        try { await api(`/invoices/${i.id}/einvoice-details`, { method: 'PUT', body: { transport: { vehicle_no: t.vehicle_no.el.value.trim() || null, transporter_id: t.transporter_id.el.value.trim() || null,
          transporter_name: t.transporter_name.el.value.trim() || null, distance_km: d === '' ? null : Number(d) } } }); done('Transport saved'); } catch (e) { fail(e); }
      };
      body.append(h('details', {}, h('summary', {}, 'Buyer billing address on this invoice'), b.el,
        h('button', { class: 'small', onclick: async () => { try { await api(`/invoices/${i.id}/einvoice-details`, { method: 'PUT', body: { buyer: b.get() } }); done('Address saved'); } catch (e) { fail(e); } } }, 'Save address')),
        h('details', {}, h('summary', {}, 'E-way bill Part B (transport)'), Object.values(t).map((v) => field(v.l, v.el)), h('button', { class: 'small', onclick: saveTransport }, 'Save transport')),
        h('details', {}, h('summary', {}, 'Type the IRN by hand'), field('IRN', irn), field('Ack no', ack), field('Ack date', ackDt), field('Signed QR code', qr),
          h('button', { class: 'small', onclick: async () => { try { await api(`/invoices/${i.id}/irn`, { method: 'PUT', body: { irn: irn.value.trim(), ackNo: ack.value.trim() || null, ackDate: ackDt.value.trim() || null, signedQr: qr.value.trim() || null } }); done('IRN saved'); } catch (e) { fail(e); } } }, 'Save IRN')));
    }
  }
  const close = modal(`E-invoice · ${i.invoice_no}`, body, btns, true);
}

async function einvoicePage() {
  const sub = 'GST e-invoice through the free government portal: download the JSON, upload it there, bring the IRN back.';
  let st, units, prods;
  try { [st, units, prods] = await Promise.all([api('/settings'), api('/einvoice/units'), api('/einvoice/products')]); } catch (e) { return [head('E-invoice', sub), h('p', { class: 'err' }, e.message)]; }
  const admin = can('settings.manage');
  const put = async (body) => { try { await api('/settings', { method: 'PUT', body }); crm.toast('Saved'); render(); } catch (e) { fail(e); } };
  const band = h('select', { disabled: !admin, onchange: (e) => put({ einvoice: { aatoBand: e.target.value } }) },
    [['below_5cr', 'Up to Rs 5 crore (4-digit HSN)'], ['5cr_to_10cr', 'Rs 5 to 10 crore (6-digit HSN)'], ['10cr_plus', 'Rs 10 crore or more (6-digit HSN, 30-day limit)']].map(([v, l]) => h('option', { value: v }, l)));
  band.value = st.einvoice.aatoBand;
  const box = (...kids) => h('div', { class: 'card', style: 'padding:14px;margin-bottom:14px' }, ...kids);
  const settings = box(
    h('label', { class: 'row' }, h('input', { type: 'checkbox', disabled: !admin, checked: st.einvoice.enabled, onchange: (e) => put({ einvoice: { enabled: e.target.checked } }) }), 'E-invoice is on (B2B invoices with a wrong HSN are not issued)'),
    h('label', { class: 'row' }, h('input', { type: 'checkbox', disabled: !admin, checked: st.roundOff, onchange: (e) => put({ roundOff: e.target.checked }) }), 'Round invoice totals to the rupee'),
    field('Turnover (AATO) band', band, 'E-invoice is required from Rs 5 crore aggregate turnover in any year since 2017-18.'));
  const from = h('input', { type: 'date' }), to = h('input', { type: 'date' });
  const report = h('div', {});
  const check = async () => {
    if (!from.value || !to.value) return crm.toast('Pick both dates', true);
    try {
      const r = await api('/einvoice/export', { method: 'POST', body: { from: from.value, to: to.value } });
      report.replaceChildren(h('p', {}, `${r.count} ready.`), r.problems.length ? h('div', { class: 'notice warn' }, h('b', {}, 'Not included (fix first):'), h('ul', {}, r.problems.map((p) => h('li', {}, `${p.invoiceNo}: ${p.errors.join('; ')}`)))) : null);
    } catch (e) { fail(e); }
  };
  const exportBox = box(h('h3', {}, '1. Download for the portal'), h('p', { class: 'muted' }, 'B2B invoices of these dates that have no IRN yet.'), h('div', { class: 'row' }, from, to, h('button', { onclick: check }, 'Check'),
    h('button', { class: 'primary', onclick: () => (from.value && to.value ? crm.open(`/einvoice/export.json?from=${from.value}&to=${to.value}`) : crm.toast('Pick both dates', true)) }, 'Download JSON')), report);
  const file = h('input', { type: 'file', accept: '.json,application/json' });
  const doImport = async () => {
    const f = file.files[0]; if (!f) return crm.toast('Choose the file', true);
    let data; try { data = JSON.parse(await f.text()); } catch { return crm.toast('This is not a JSON file', true); }
    try { const r = await api('/einvoice/import', { method: 'POST', body: { data } }); modal('Import result', h('ul', {}, r.report.map((x) => h('li', {}, `${x.docNo || '?'}: ${x.status}${x.message ? ' — ' + x.message : ''}`)))); } catch (e) { fail(e); }
  };
  const importBox = box(h('h3', {}, '2. Bring the IRN back'), h('p', { class: 'muted' }, 'Upload the JSON the portal gives after generating the IRNs. Each IRN, ack and signed QR is saved on its invoice.'), file,
    can('invoice.write') ? h('button', { class: 'primary', onclick: doImport }, 'Import') : null);
  const uqcSel = (value, onchange) => { const s = h('select', { disabled: !admin, onchange }, h('option', { value: '' }, '—'), Object.entries(units.uqc).map(([k, v]) => h('option', { value: k }, `${k} · ${v}`))); s.value = value || ''; return s; };
  const setUnit = (u) => (e) => { const map = { ...units.map, [u]: e.target.value }; if (!e.target.value) delete map[u]; api('/einvoice/units', { method: 'PUT', body: { map } }).then(() => { crm.toast('Saved'); render(); }, fail); };
  const unitBox = box(h('h3', {}, 'Units → GST unit codes (UQC)'), units.units.length
    ? h('table', {}, h('tbody', {}, units.units.map((u) => h('tr', {}, h('td', {}, u.unit), h('td', {}, uqcSel(u.uqc, setUnit(u.unit)))))))
    : h('p', { class: 'muted' }, 'Units appear here once you have orders.'));
  const prodRow = (p) => {
    const save = (body) => api(`/einvoice/products/${p.id}`, { method: 'PUT', body }).then(() => crm.toast('Saved'), fail);
    const kind = h('select', { disabled: !admin, onchange: (e) => save({ isService: e.target.value === '' ? null : e.target.value === 'service' }) },
      h('option', { value: '' }, `Auto (${p.service_guess ? 'service' : 'goods'})`), h('option', { value: 'goods' }, 'Goods'), h('option', { value: 'service' }, 'Service'));
    kind.value = p.is_service === null ? '' : p.is_service ? 'service' : 'goods';
    const cess = h('input', { value: p.cess_rate ? String(Number(p.cess_rate)) : '', style: 'width:70px', disabled: !admin, onchange: (e) => save({ cessRate: e.target.value.trim() || null }) });
    return h('tr', {}, h('td', {}, p.name), h('td', {}, p.hsn_sac || '—', p.hsn_problem ? h('div', { class: 'badge warn' }, p.hsn_problem) : null), h('td', {}, kind),
      h('td', {}, uqcSel(p.uqc, (e) => save({ uqc: e.target.value || null })), p.uqc ? null : h('div', { class: 'muted' }, `auto: ${p.uqc_guess || 'none'}`)), h('td', {}, cess));
  };
  const prodBox = box(h('h3', {}, 'Products'), h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Product'), h('th', {}, 'HSN/SAC'), h('th', {}, 'Goods / service'), h('th', {}, 'UQC'), h('th', {}, 'Cess %'))), h('tbody', {}, prods.data.map(prodRow))),
    h('p', { class: 'muted' }, 'HSN codes are changed in Products.'));
  const cust = h('select', {}, h('option', { value: '' }, 'Choose a customer…'));
  api('/lookup/customers?limit=100').then((r) => cust.append(...r.data.map((c) => h('option', { value: c.id }, c.business_name))), () => {});
  const custForm = h('div', {});
  cust.onchange = async () => {
    if (!cust.value) return;
    let a; try { a = await api(`/customers/${cust.value}/addresses`); } catch (e) { return fail(e); }
    const bill = addressForm(a.billing), ship = addressForm(a.shipping);
    const save = async () => { const s = ship.get(); try { await api(`/customers/${cust.value}/addresses`, { method: 'PUT', body: { billing: bill.get(), shipping: Object.values(s).some(Boolean) ? s : null } }); crm.toast('Addresses saved'); } catch (e) { fail(e); } };
    custForm.replaceChildren(h('div', { class: 'row', style: 'align-items:flex-start' }, h('div', { style: 'flex:1;min-width:220px' }, h('h4', {}, 'Billing'), bill.el),
      h('div', { style: 'flex:1;min-width:220px' }, h('h4', {}, 'Shipping (if different)'), ship.el)), h('button', { class: 'primary', onclick: save }, 'Save addresses'));
  };
  const custBox = box(h('h3', {}, 'Customer addresses for invoices'), h('p', { class: 'muted' }, 'Used on new invoices (the portal needs address, city, PIN code and state).'), cust, custForm);
  return [head('E-invoice', sub), settings, exportBox, importBox, unitBox, prodBox, custBox];
}

// ------------------------------------------------------------------ Stock
let stockQuery = '';
async function stockPage() {
  const sub = 'How much of each product you have, and how much is already promised to orders.';
  let res, settings;
  try {
    [res, settings] = await Promise.all([api(`/lookup/products?limit=100${stockQuery ? `&q=${encodeURIComponent(stockQuery)}` : ''}`), api('/settings')]);
  } catch (e) { return [head('Stock', sub), h('p', { class: 'err' }, e.message)]; }
  const toggle = can('settings.manage') ? h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: settings.stockTracking, onchange: async (e) => {
    try { await api('/settings', { method: 'PUT', body: { stockTracking: e.target.checked } }); crm.toast(e.target.checked ? 'Stock is now checked on every order' : 'Stock is no longer checked on orders'); render(); }
    catch (x) { fail(x); e.target.checked = !e.target.checked; }
  } }), 'Check stock on orders') : null;
  const search = h('input', { placeholder: 'Search by name or code', value: stockQuery, 'aria-label': 'Search' });
  let t; search.oninput = () => { clearTimeout(t); t = setTimeout(() => { stockQuery = search.value.trim(); render().then(() => { const s = root.querySelector('input[aria-label=Search]'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }); }, 300); };
  if (res.data.length === 0 && !stockQuery) return [head('Stock', sub, toggle), empty('📦', 'Add products first', 'Stock is kept for each product. Add your products (Products in the main menu), then come back here to say how many you have.')];
  return [head('Stock', sub, toggle),
    settings.stockTracking ? null : h('div', { class: 'notice' }, 'Orders do not check stock right now. Turn on “Check stock on orders” when your counts are ready, and orders will reserve stock and never oversell.'),
    h('p', {}, search),
    h('div', { class: 'card' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Product'), h('th', { class: 'num' }, 'In stock'), h('th', { class: 'num' }, 'Promised to orders'), h('th', { class: 'num' }, 'Free to sell'), h('th', {}))),
      h('tbody', {}, res.data.map((p) => h('tr', {},
        h('td', {}, h('b', {}, p.name), h('div', { class: 'muted', style: 'font-size:.85rem' }, p.sku, p.track_stock ? '' : ' · stock not tracked')),
        h('td', { class: 'num' }, qty(p.onHand)), h('td', { class: 'num' }, qty(p.reserved)),
        h('td', { class: 'num' }, h('span', { class: `badge ${Number(p.available) <= 0 ? 'bad' : 'ok'}` }, qty(p.available))),
        h('td', {}, h('div', { class: 'row', style: 'justify-content:flex-end' },
          can('inventory.write') ? [h('button', { class: 'primary small', onclick: () => adjust(p, 'add') }, '+ Add stock'), h('button', { class: 'small', onclick: () => adjust(p, 'remove') }, 'Remove')] : null,
          h('button', { class: 'small', onclick: () => history(p) }, 'History'))))))),
      res.data.length === 0 ? h('p', { class: 'muted', style: 'padding:16px' }, `No product matches “${stockQuery}”.`) : null)];
}

function adjust(p, mode) {
  const n = h('input', { type: 'number', min: '0.001', step: 'any', required: true });
  const reason = h('input', { required: true, minlength: '3', maxlength: '500' });
  const err = h('div', { class: 'err' });
  const save = h('button', { class: 'primary', onclick: async () => {
    if (!Number(n.value) || reason.value.trim().length < 3) { err.textContent = 'Enter how many, and why (at least 3 letters).'; return; }
    save.disabled = true; err.textContent = '';
    try {
      const r = await api('/stock/adjust', { method: 'POST', body: { productId: p.id, qty: Number(n.value) * (mode === 'add' ? 1 : -1), reason: reason.value.trim(),
        type: Number(p.onHand) === 0 && mode === 'add' ? 'opening' : 'adjustment' } });
      crm.toast(`${p.name}: ${qty(r.onHand)} in stock`); close(); render();
    } catch (e) { err.textContent = e.message; save.disabled = false; }
  } }, 'Save');
  const close = modal(`${mode === 'add' ? 'Add stock' : 'Remove stock'} · ${p.name}`, h('div', {},
    h('p', { class: 'muted', style: 'margin-top:0' }, 'Now in stock: ', h('b', {}, qty(p.onHand))),
    field(mode === 'add' ? 'How many are you adding?' : 'How many are you removing?', n),
    field('Why?', reason, mode === 'add' ? 'For example: received from supplier, opening stock.' : 'For example: damaged, counted less.'), err), [save]);
}

async function history(p) {
  let rows;
  try { rows = (await api(`/stock/${p.id}/movements`)).data; } catch (e) { return fail(e); }
  modal(`History · ${p.name}`, rows.length === 0 ? h('p', { class: 'muted' }, 'No stock changes yet.') : h('div', { class: 'card' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'What happened'), h('th', { class: 'num' }, 'Change'), h('th', {}, 'Note'))),
    h('tbody', {}, rows.map((m) => h('tr', {}, h('td', {}, day(m.created_at)), h('td', {}, MOVES[m.movement_type] || m.movement_type),
      h('td', { class: 'num' }, `${Number(m.qty) > 0 ? '+' : ''}${qty(m.qty)}`), h('td', {}, m.reason || '')))))), [], true);
}

// ------------------------------------------------------------------ Tally (export files for TallyPrime)
async function tallyPage() {
  const sub = 'Send invoices, credit notes and payments to Tally: two files to import in TallyPrime (Gateway of Tally → Import). Masters first, then vouchers.';
  let st, hist;
  try { [st, hist] = await Promise.all([api('/tally/settings'), api('/tally/exports')]); } catch (e) { return [head('Tally', sub), h('p', { class: 'err' }, e.message)]; }
  const admin = can('settings.manage');
  const box = (...kids) => h('div', { class: 'card', style: 'padding:14px;margin-bottom:14px' }, ...kids);
  const inp = (v) => h('input', { value: v, disabled: !admin, maxlength: 100 });
  const company = inp(st.company), partyGroup = inp(st.partyGroup);
  const L = Object.fromEntries(Object.entries(st.ledgers).map(([k, v]) => [k, inp(v)]));
  const V = Object.fromEntries(Object.entries(st.voucherTypes).map(([k, v]) => [k, inp(v)]));
  const mode = h('select', { disabled: !admin }, h('option', { value: 'inventory' }, 'Item invoice (stock items with quantity and rate)'), h('option', { value: 'accounting' }, 'Accounting invoice (sales ledger only, no stock items)'));
  mode.value = st.mode;
  const createLedgers = h('input', { type: 'checkbox', disabled: !admin, checked: st.createLedgers });
  const LABELS = { sales: 'Sales account', cgst: 'Output CGST', sgst: 'Output SGST', igst: 'Output IGST', cess: 'Output Cess', roundOff: 'Round off', freight: 'Shipping / freight charges',
    cash: 'Cash payments', bank: 'Bank transfer, cheque and other payments', upi: 'UPI payments (a bank ledger)', gateway: 'Online gateway payments' };
  const save = async () => {
    const val = (o) => Object.fromEntries(Object.entries(o).map(([k, el]) => [k, el.value.trim()]));
    try { await api('/tally/settings', { method: 'PUT', body: { company: company.value.trim(), partyGroup: partyGroup.value.trim(), mode: mode.value, createLedgers: createLedgers.checked, ledgers: val(L), voucherTypes: val(V) } }); crm.toast('Saved'); } catch (e) { fail(e); }
  };
  const settings = box(h('h3', {}, 'Your Tally names'), h('p', { class: 'muted' }, 'Use the names exactly as they are in your Tally company. Ask your CA if unsure.'),
    field('Tally company name', company, 'As shown in Tally. Leave empty to import into the company that is open.'),
    field('Invoice mode', mode),
    ...Object.entries(LABELS).map(([k, l]) => field(l, L[k])),
    field('Customers go under the group', partyGroup, 'Each customer becomes a ledger named "Customer name (code)".'),
    field('Voucher type for invoices', V.sales), field('Voucher type for credit notes', V.creditNote), field('Voucher type for payments', V.receipt),
    h('label', { class: 'row' }, createLedgers, 'Also create these account and GST ledgers in the masters file (Tally keeps yours if they exist and you choose to ignore duplicates)'),
    admin ? h('button', { class: 'primary', onclick: save }, 'Save') : null);

  const modeSel = h('select', {}, h('option', { value: 'since_last' }, 'Everything new since the last export'), h('option', { value: 'range' }, 'A date range'));
  const from = h('input', { type: 'date' }), to = h('input', { type: 'date' });
  const report = h('div', {});
  const body = (extra) => ({ mode: modeSel.value, ...(modeSel.value === 'range' ? { from: from.value, to: to.value } : {}), ...extra });
  const show = (r) => report.replaceChildren(
    h('p', {}, `${r.counts.invoices} invoices, ${r.counts.creditNotes} credit notes, ${r.counts.receipts} payments, ${r.counts.parties} customers, ${r.counts.items} items.`),
    r.problems.length ? h('div', { class: 'notice warn' }, h('b', {}, 'Fix these first (nothing was exported):'), h('ul', {}, r.problems.map((p) => h('li', {}, `${p.number}: ${p.errors.join('; ')}`)))) : null,
    r.warnings.length ? h('div', { class: 'notice' }, h('ul', {}, r.warnings.map((w) => h('li', {}, w)))) : null,
    r.recorded ? h('div', { class: 'notice' }, 'Export saved. Download both files and import the masters file first: ',
      h('button', { class: 'small', onclick: () => crm.open(`/tally/exports/${r.export.id}/masters.xml`) }, '1. Masters'), ' ',
      h('button', { class: 'small', onclick: () => crm.open(`/tally/exports/${r.export.id}/vouchers.xml`) }, '2. Vouchers')) : null);
  const run = async (dryRun, allowRepeat = false) => {
    if (modeSel.value === 'range' && (!from.value || !to.value)) return crm.toast('Pick both dates', true);
    try {
      const r = await api('/tally/export', { method: 'POST', body: body({ dryRun, allowRepeat }) });
      if (r.empty) return report.replaceChildren(h('p', { class: 'muted' }, 'Nothing new to send.'));
      show(r); if (r.recorded) setTimeout(render, 0);
    } catch (e) {
      if (e.r?.data?.error?.code === 'already_sent') {
        modal('Already sent to Tally', h('p', {}, e.message), [h('button', { class: 'danger', onclick: () => { document.querySelector('.overlay')?.remove(); run(false, true); } }, 'Export anyway')]);
      } else fail(e);
    }
  };
  const exportBox = box(h('h3', {}, 'Export'), h('div', { class: 'row' }, modeSel, from, to, h('button', { onclick: () => run(true) }, 'Check'), h('button', { class: 'primary', onclick: () => run(false) }, 'Export')),
    h('p', { class: 'muted' }, 'Cancelled invoices are left out. Exporting the same documents twice adds them twice in Tally.'), report);
  const histBox = box(h('h3', {}, 'What was sent'), hist.data.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Which'), h('th', { class: 'num' }, 'Invoices'), h('th', { class: 'num' }, 'Credit notes'), h('th', { class: 'num' }, 'Payments'), h('th', {}, 'Files'))),
    h('tbody', {}, hist.data.map((x) => h('tr', {}, h('td', {}, `${day(x.created_at)}${x.created_by === ctx.userId ? ' (you)' : ''}`),
      h('td', {}, x.mode === 'range' ? `${day(x.from_date)} – ${day(x.to_date)}` : 'New since the last export'),
      h('td', { class: 'num' }, x.counts?.invoices ?? 0), h('td', { class: 'num' }, x.counts?.creditNotes ?? 0), h('td', { class: 'num' }, x.counts?.receipts ?? 0),
      h('td', {}, h('button', { class: 'small', onclick: () => crm.open(`/tally/exports/${x.id}/masters.xml`) }, 'Masters'), ' ', h('button', { class: 'small', onclick: () => crm.open(`/tally/exports/${x.id}/vouchers.xml`) }, 'Vouchers'))))))
    : h('p', { class: 'muted' }, 'Nothing sent yet.'));
  return [head('Tally', sub), exportBox, histBox, settings];
}

// ------------------------------------------------------------------ routing
let path = ctx.path || '/';
let rendering = 0;
async function render() {
  const mine = ++rendering;
  const [, section, id] = path.split('/');
  const page = section === 'invoices' ? invoicesPage : section === 'stock' ? stockPage : section === 'einvoice' ? einvoicePage : section === 'tally' ? tallyPage : ordersPage;
  const parts = await page();
  if (mine !== rendering) return;   // the person moved on meanwhile
  document.querySelectorAll('.overlay').forEach((o) => o.remove());
  root.replaceChildren(...parts.flat().filter(Boolean));
  if (section === 'orders' && id) showOrder(id);   // deep link to one order
}
crm.onPath((p) => { path = p || '/'; render(); });
render();
