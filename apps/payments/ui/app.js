// Online payments app UI: UPI collection (dashboard, requests, verification, settings) and gateway payment links. Runs in the
// shell's sandboxed frame; everything goes through window.crm (contract in apps/web/lib/appFrame.ts). Requests themselves
// are made from an invoice (Inventory app: "UPI request").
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
const when = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '—');
const LINK = { creating: ['Being made', ''], created: ['Sent, waiting', 'warn'], partially_paid: ['Part paid', 'info'], paid: ['Paid', 'ok'], expired: ['Expired', ''], cancelled: ['Cancelled', ''], failed: ['Could not make', 'bad'] };
const UPI = { pending: ['Waiting for payment', 'warn'], utr_submitted: ['Check UTR', 'info'], approving: ['Recording…', 'info'], paid: ['Paid', 'ok'], rejected: ['UTR rejected', 'bad'], expired: ['Expired', ''], failed: ['Failed', 'bad'] };
const badge = (map, v) => { const [l, t] = map[v] || [v, '']; return h('span', { class: `badge ${t}` }, l); };
const errText = (r) => r?.data?.error?.message || 'Something went wrong';

document.head.append(h('style', {}, `h2{margin:0 0 4px}h3{margin:18px 0 8px}.sub{color:var(--muted);margin:0 0 16px}.muted{color:var(--muted)}.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;overflow:auto}
.num{text-align:right;white-space:nowrap}.badge{display:inline-block;padding:2px 9px;border-radius:99px;font-size:.82rem;background:var(--line)}.badge.ok{background:var(--ok-soft);color:var(--ok)}
.badge.warn{background:var(--warn-soft);color:var(--warn)}.badge.bad{background:var(--bad-soft);color:var(--bad)}.badge.info{background:var(--accent-soft);color:var(--accent)}.notice{background:var(--soft);border-radius:10px;padding:12px 14px;margin:0 0 14px}
.notice.warn{background:var(--warn-soft)}.empty{text-align:center;padding:36px 16px}ol{margin:6px 0 0 18px;padding:0}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.right{margin-left:auto}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:0 0 16px}.tile{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:12px}
.tile b{display:block;font-size:1.25rem;margin-top:2px}.tile small{color:var(--muted)}tr.click{cursor:pointer}tr.click:hover{background:var(--soft)}button.small{padding:4px 10px;font-size:.88rem}
label.f{display:block;margin:0 0 12px}label.f span{display:block;font-weight:600;margin-bottom:4px}label.f small{color:var(--muted)}.err{color:var(--bad);margin-top:8px}.filters input,.filters select{width:auto}
.qr{background:#fff;padding:8px;border-radius:10px;width:180px;border:1px solid var(--line)}.qr svg{display:block;width:100%;height:auto}.hist li{margin:4px 0}.panel{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px;margin:0 0 14px}`));

const MERCHANT_NOTE = 'Use a merchant UPI ID. Google Pay / PhonePe can block QR codes or links with an amount to a personal UPI ID. A business UPI ID (bank current account, PhonePe Business, Paytm for Business, BharatPe…) works and is free.';
const looksPersonal = (v) => /^\d{10}@/.test(String(v || '').trim());   // mobile-number IDs are usually personal
const field = (label, input, hint) => h('label', { class: 'f' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);

// ------------------------------------------------------------------ dashboard + requests
const filters = { status: '', invoiceNo: '', method: '', accountId: '', from: '', to: '' };
async function dashboard() {
  const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();
  const range = new URLSearchParams(Object.entries({ from: filters.from, to: filters.to, accountId: filters.accountId }).filter(([, v]) => v)).toString();
  const [settings, dash, list, st, links] = await Promise.all([crm.api('/upi/settings'), crm.api(`/upi/dashboard${range ? `?${range}` : ''}`), crm.api(`/upi/transactions${qs ? `?${qs}` : ''}`), crm.api('/status'), crm.api('/requests?limit=50')]);
  const parts = [h('h2', {}, 'Payments'), h('p', { class: 'sub' }, 'Payment requests to your customers. UPI payments go straight to your own UPI ID; an invoice is marked paid only after you confirm the payment.')];
  if (settings.status === 200 && !settings.data) parts.push(h('div', { class: 'notice warn' }, h('b', {}, 'Add your UPI ID to start collecting by UPI. '),
    can('settings.manage') ? h('button', { class: 'small', onclick: () => go('/upi/settings') }, 'UPI settings') : 'Ask an admin to add it (UPI settings).'));
  if (dash.status === 200) {
    const d = dash.data;
    const tile = (label, v, sub) => h('div', { class: 'tile' }, h('small', {}, label), h('b', {}, v), sub ? h('small', {}, sub) : null);
    parts.push(h('div', { class: 'tiles' },
      tile('Requested', money(d.requested.amount), `${d.requested.count} requests`), tile('Received', money(d.received.amount), `${d.received.count} paid`),
      tile('Pending', money(d.pending.amount), `${d.pending.count} open · ${d.toVerify.count} to check`), tile('Failed / expired', String(d.failedOrExpired.count), money(d.failedOrExpired.amount)),
      tile('Collected today', money(d.today.amount), `${d.today.count} payments`), tile('This month', money(d.thisMonth.amount), `${d.thisMonth.count} payments`)));
  }
  const input = (k, attrs) => { const el = h('input', { ...attrs, value: filters[k] }); el.addEventListener('change', () => { filters[k] = el.value.trim(); render(); }); return el; };
  const status = h('select', {}, [['', 'Any status'], ...Object.entries(UPI).map(([k, [l]]) => [k, l])].map(([v, l]) => h('option', { value: v }, l)));
  status.value = filters.status; status.addEventListener('change', () => { filters.status = status.value; render(); });
  const method = h('select', {}, [['', 'Any method'], ['upi_direct', 'UPI (direct)']].map(([v, l]) => h('option', { value: v }, l)));
  method.value = filters.method; method.addEventListener('change', () => { filters.method = method.value; render(); });
  const accts = settings.status === 200 && settings.data ? settings.data.accounts || [] : [];
  const account = h('select', {}, [['', 'Any UPI ID'], ...accts.map((x) => [x.id, `${x.label} · ${x.upiId}`])].map(([v, l]) => h('option', { value: v }, l)));
  account.value = filters.accountId; account.addEventListener('change', () => { filters.accountId = account.value; render(); });
  parts.push(h('div', { class: 'row filters', style: 'margin-bottom:10px' }, status, method, accts.length > 1 ? account : null, input('invoiceNo', { placeholder: 'Invoice number', size: 14 }),
    h('span', { class: 'muted' }, 'From'), input('from', { type: 'date' }), h('span', { class: 'muted' }, 'to'), input('to', { type: 'date' })));
  const rows = list.status === 200 ? list.data.data : [];
  if (list.status !== 200) parts.push(h('p', {}, errText(list)));
  else if (!rows.length) parts.push(h('div', { class: 'card empty' }, h('div', { style: 'font-size:2rem' }, '💸'), h('h3', {}, 'No UPI requests here'),
    h('p', { class: 'muted' }, 'Open Invoices & payments and press “UPI request” on an unpaid invoice.')));
  else parts.push(h('div', { class: 'card' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Invoice'), h('th', {}, 'Customer'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Amount'), h('th', {}, 'Paid to'), h('th', {}, 'UTR'), h('th', {}, 'Made on'))),
    h('tbody', {}, rows.map((r) => h('tr', { class: 'click', onclick: () => go(`/upi/${r.id}`) },
      h('td', {}, h('b', {}, r.invoice_no), h('div', { class: 'muted', style: 'font-size:.82rem' }, r.reference)), h('td', {}, r.customer_name), h('td', {}, badge(UPI, r.status)),
      h('td', { class: 'num' }, money(r.amount)), h('td', {}, r.payee_upi_id || '—'), h('td', {}, r.upi_txn_id || '—'), h('td', {}, day(r.created_at))))))));

  // gateway links (Razorpay), as before
  const lrows = links.status === 200 ? links.data.data : [];
  if (lrows.length || (st.status === 200 && st.data.connected)) {
    parts.push(h('h3', {}, 'Gateway payment links'), lrows.length ? h('div', { class: 'card' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Invoice'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Amount'), h('th', {}, 'Made on'), h('th', {}, 'Link'))),
      h('tbody', {}, lrows.map((r) => h('tr', {}, h('td', {}, h('b', {}, r.invoice_no)), h('td', {}, badge(LINK, r.status), r.error ? h('div', { class: 'muted', style: 'font-size:.85rem' }, r.error) : null),
        h('td', { class: 'num' }, money(r.amount)), h('td', {}, day(r.created_at)), h('td', {}, r.short_url ? h('code', { style: 'word-break:break-all' }, r.short_url) : '—')))))) : h('p', { class: 'muted' }, 'No gateway links yet.'));
  }
  root.replaceChildren(...parts);
}

// ------------------------------------------------------------------ one request: details, share, verify, history
async function detail(id) {
  const r = await crm.api(`/upi/transactions/${id}`);
  if (r.status !== 200) { root.replaceChildren(h('p', {}, errText(r)), h('button', { onclick: () => go('/') }, '← Back')); return; }
  const t = r.data;
  const parts = [h('p', {}, h('button', { class: 'small', onclick: () => go('/') }, '← All payments')),
    h('h2', {}, `${money(t.amount)} · ${t.invoice_no}`), h('p', { class: 'sub' }, t.customer_name, ' · ', badge(UPI, t.status), ' · reference ', h('b', {}, t.reference), t.payee_upi_id ? [' · paid to ', h('b', {}, t.payee_upi_id)] : null)];

  if (t.status === 'utr_submitted' && can('payment.record')) {
    const remarks = h('input', { placeholder: 'Optional note, e.g. seen in HDFC statement', maxlength: '300' });
    const err = h('div', { class: 'err' });
    parts.push(h('div', { class: 'panel', style: 'border-color:var(--accent)' },
      h('b', {}, `The customer says they paid. UTR: ${t.upi_txn_id}`),
      h('p', { class: 'muted' }, `Open your bank statement or UPI business app and look for ${money(t.amount)} with this UTR (or the reference ${t.reference}). Approve only when you see the money.`),
      field('Note', remarks), err,
      h('div', { class: 'row' },
        h('button', { class: 'primary', onclick: async (e) => { e.target.disabled = true; const a = await crm.api(`/upi/transactions/${id}/approve`, { method: 'POST', body: remarks.value.trim() ? { remarks: remarks.value.trim() } : {} });
          if (a.status !== 200) { err.textContent = errText(a); e.target.disabled = false; return; } crm.toast('Payment confirmed; the invoice is updated'); detail(id); } }, 'Approve: money received'),
        h('button', { onclick: async () => { const reason = prompt('Why is this UTR rejected? (the customer can send another one)'); if (!reason || reason.trim().length < 3) return;
          const x = await crm.api(`/upi/transactions/${id}/reject`, { method: 'POST', body: { reason: reason.trim() } }); if (x.status !== 200) return crm.toast(errText(x), true); crm.toast('Rejected'); detail(id); } }, 'Reject'))));
  }
  if ((t.status === 'pending' || t.status === 'rejected') && can('payment.record')) {
    // the merchant found the payment themselves (e.g. the customer told them on the phone)
    const utr = h('input', { inputmode: 'numeric', maxlength: '12', placeholder: '12-digit UTR from your bank statement' });
    const err = h('div', { class: 'err' });
    parts.push(h('details', { class: 'panel' }, h('summary', {}, 'Already received? Record it with the UTR'),
      h('p', { class: 'muted' }, 'Only if you can see the money in your bank statement.'), field('UTR', utr), err,
      h('button', { class: 'primary', onclick: async (e) => { e.target.disabled = true; const a = await crm.api(`/upi/transactions/${id}/approve`, { method: 'POST', body: { utr: utr.value.trim() } });
        if (a.status !== 200) { err.textContent = errText(a); e.target.disabled = false; return; } crm.toast('Payment confirmed; the invoice is updated'); detail(id); } }, 'Approve')));
  }
  if (t.status === 'pending' || t.status === 'rejected') {
    const s = await crm.api(`/upi/transactions/${id}/share`);
    if (s.status === 200) {
      const qr = h('div', { class: 'qr' }); qr.innerHTML = s.data.qrSvg;   // made by the app's server from the UPI link
      parts.push(h('div', { class: 'panel' }, h('b', {}, 'Send to the customer'),
        h('div', { class: 'row', style: 'align-items:flex-start;margin-top:8px' }, qr,
          h('div', { style: 'flex:1;min-width:220px' },
            h('p', { class: 'muted', style: 'margin-top:0' }, 'The payment page opens their UPI app (Google Pay, PhonePe, Paytm…) with the amount filled in.'),
            h('code', { style: 'word-break:break-all;display:block;margin-bottom:8px' }, s.data.url),
            h('div', { class: 'row' },
              h('button', { onclick: () => crm.copy(s.data.url) }, 'Copy link'),
              h('button', { onclick: () => crm.copy(s.data.whatsapp.text) }, 'Copy message'),
              can('payment.record') ? h('button', { class: 'primary', onclick: async (e) => { e.target.disabled = true; const w = await crm.api(`/upi/transactions/${id}/send`, { method: 'POST' }); e.target.disabled = false;
                if (w.status !== 200) return crm.toast(errText(w), true);
                if (w.data.sent) return crm.toast('Sent on WhatsApp');
                if (w.data.waMe) { crm.toast('Opening WhatsApp with the message ready'); crm.external(w.data.waMe); }
                else crm.toast('This customer has no WhatsApp number. Copy the link instead.', true); } }, 'Send on WhatsApp') : null,
              h('button', { onclick: () => crm.external(s.data.url) }, 'Open page'))))));
    }
  }
  parts.push(h('h3', {}, 'History'), h('ul', { class: 'hist' }, (t.history || []).map((x) => h('li', {}, h('b', {}, when(x.at)), ' · ', x.action.replace(/_/g, ' '), ' → ', badge(UPI, x.newStatus),
    x.remarks ? h('span', { class: 'muted' }, ` · ${x.remarks}`) : null, h('span', { class: 'muted' }, ` · by ${x.actionBy === 'customer' ? 'the customer' : x.actionBy === 'system' ? 'the system' : 'your team'}`)))));
  root.replaceChildren(...parts);
}

// ------------------------------------------------------------------ settings
async function settings() {
  const r = await crm.api('/upi/settings');
  const s = r.data || {};
  const accounts = s.accounts || [];
  const editable = can('settings.manage');
  const lock = (els) => { if (!editable) els.forEach((el) => el.setAttribute('disabled', '')); };

  // business details shown on the payment page (one set per workspace)
  const f = {
    businessName: h('input', { maxlength: '100', value: s.businessName || ctx.workspace || '', required: true }),
    instructions: h('textarea', { maxlength: '500', rows: '3' }, s.instructions || ''),
    linkDays: h('input', { type: 'number', min: '1', max: '90', value: String(s.linkDays || 7) }),
    isActive: h('input', { type: 'checkbox', style: 'width:auto;margin:0', ...(s.isActive === false ? {} : { checked: true }) })
  };
  lock(Object.values(f));
  const err = h('div', { class: 'err' });
  const save = h('button', { class: 'primary', onclick: async () => {
    save.disabled = true; err.textContent = '';
    const x = await crm.api('/upi/settings', { method: 'PUT', body: { businessName: f.businessName.value.trim(), instructions: f.instructions.value.trim() || null, linkDays: Number(f.linkDays.value) || 7, isActive: f.isActive.checked } });
    save.disabled = false;
    if (x.status !== 200) { err.textContent = errText(x); return; }
    crm.toast('Saved');
  } }, 'Save');

  // the UPI IDs: one is the default; a request can be sent to any of them
  const add = { label: h('input', { maxlength: '40', placeholder: 'e.g. HDFC current, Shop 2' }), upiId: h('input', { maxlength: '120', placeholder: 'yourshop@okicici', autocomplete: 'off' }),
    merchantName: h('input', { maxlength: '50', value: s.merchantName || ctx.workspace || '' }), isDefault: h('input', { type: 'checkbox', style: 'width:auto;margin:0' }) };
  const addErr = h('div', { class: 'err' });
  const addBtn = h('button', { class: 'primary', onclick: async () => {
    addBtn.disabled = true; addErr.textContent = '';
    const x = await crm.api('/upi/accounts', { method: 'POST', body: { ...(add.label.value.trim() ? { label: add.label.value.trim() } : {}), upiId: add.upiId.value.trim(), merchantName: add.merchantName.value.trim(), isDefault: add.isDefault.checked } });
    addBtn.disabled = false;
    if (x.status !== 201) { addErr.textContent = errText(x); return; }
    if (looksPersonal(x.data.upiId)) crm.toast('Added. This looks like a personal UPI ID: customers\' payments may be blocked. Use a merchant UPI ID.', true); else crm.toast('UPI ID added');
    settings();
  } }, 'Add UPI ID');
  const act = async (path, method, okText) => { const x = await crm.api(path, { method }); if (x.status >= 300) return crm.toast(errText(x), true); crm.toast(okText); settings(); };
  const edit = (a) => {
    const label = prompt('Name for this UPI ID (e.g. HDFC current)', a.label); if (label === null) return;
    const name = prompt('Name customers see in their UPI app', a.merchantName); if (name === null) return;
    crm.api(`/upi/accounts/${a.id}`, { method: 'PUT', body: { label: label.trim() || a.label, merchantName: name.trim() || a.merchantName } })
      .then((x) => { if (x.status !== 200) return crm.toast(errText(x), true); crm.toast('Saved; links already sent keep the old details'); settings(); });
  };
  const list = accounts.length ? h('div', { class: 'card' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'UPI ID'), h('th', {}, 'Shown as'), h('th', {}))),
    h('tbody', {}, accounts.map((a) => h('tr', {},
      h('td', {}, h('b', {}, a.label), a.isDefault ? h('span', { class: 'badge info', style: 'margin-left:6px' }, 'Default') : null),
      h('td', {}, a.upiId, looksPersonal(a.upiId) ? h('div', { class: 'muted', style: 'font-size:.82rem;color:var(--warn)' }, 'looks personal') : null), h('td', {}, a.merchantName),
      h('td', {}, editable ? h('div', { class: 'row', style: 'justify-content:flex-end' },
        a.isDefault ? null : h('button', { class: 'small', onclick: () => act(`/upi/accounts/${a.id}/default`, 'POST', `${a.label} is now the default`) }, 'Make default'),
        h('button', { class: 'small', onclick: () => edit(a) }, 'Edit'),
        accounts.length > 1 ? h('button', { class: 'small', onclick: () => confirm(`Remove ${a.upiId}? Links already sent to customers keep working.`) && act(`/upi/accounts/${a.id}`, 'DELETE', 'Removed') }, 'Remove') : null) : null)))))) 
    : h('p', { class: 'muted' }, 'No UPI ID yet.');

  root.replaceChildren(h('h2', {}, 'UPI settings'),
    h('p', { class: 'sub' }, 'Customers pay straight into your UPI ID. One never holds the money and takes no fee.'),
    h('div', { class: 'notice warn' }, h('b', {}, 'Note: '), MERCHANT_NOTE),
    h('h3', {}, 'Your UPI IDs'),
    h('p', { class: 'muted', style: 'margin-top:0' }, 'Add one or more (e.g. two bank accounts or two shops). New requests go to the default; you can pick another one when you make a request.'),
    list,
    editable ? h('details', { class: 'panel', style: 'margin-top:12px', ...(accounts.length ? {} : { open: true }) }, h('summary', {}, h('b', {}, 'Add UPI ID')),
      h('div', { style: 'margin-top:10px' }, field('UPI ID (VPA)', add.upiId, 'Shown on the QR and in the customer\'s UPI app.'), field('Name customers see in the UPI app', add.merchantName, 'Usually your business name as your bank has it.'),
        field('Name for you (optional)', add.label), h('label', { class: 'row', style: 'margin-bottom:12px' }, add.isDefault, ' Make it the default'), addErr, addBtn)) : null,
    h('h3', {}, 'Payment page'),
    h('div', { class: 'panel' },
      field('Business name on the payment page', f.businessName),
      field('Payment instructions (optional)', f.instructions, 'E.g. "Please pay the exact amount. Questions: 98xxxxxx."'),
      field('A request stays payable for (days)', f.linkDays),
      h('label', { class: 'row', style: 'margin-bottom:12px' }, f.isActive, ' UPI payments on'),
      err, accounts.length ? (editable ? save : h('p', { class: 'muted' }, 'Only an admin can change these settings.')) : h('p', { class: 'muted' }, 'Add a UPI ID first.')));
}

// in-app navigation: the shell's address bar follows (deep links and back / forward work)
let current = ctx.path || '/';
function go(path) { current = path; crm.navigate(path); render(); }

async function render() {
  if (!can('payment.read')) { root.replaceChildren(h('p', {}, 'You do not have access to payments.')); return; }
  const m = /^\/upi\/([0-9a-f-]{36})$/.exec(current);
  if (current === '/upi/settings') return settings();
  if (m) return detail(m[1]);
  return dashboard();
}
crm.onPath((path) => { current = path || '/'; render(); });
render();
