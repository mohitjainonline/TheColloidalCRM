// Helpdesk app UI (N10). Runs in the shell's sandboxed frame; everything goes through window.crm (contract in
// apps/web/lib/appFrame.ts) and reaches only this app's routes. Pages: tickets, one ticket (action bar + timeline),
// dashboard, settings (categories + SLA, feedback, keywords, web form, assignment rules).
const root = document.getElementById('app');
const ctx = await crm.ready;
const perms = new Set(ctx.perms || []);
const can = (p) => perms.has('*') || perms.has(p);
const hasApp = (s) => (ctx.apps || []).includes(s);

// append / replaceChildren skip null / false (so "cond ? el : null" never shows the word "null")
for (const fn of ['append', 'prepend', 'replaceChildren']) {
  const orig = Element.prototype[fn];
  Element.prototype[fn] = function (...kids) { return orig.apply(this, kids.flat().filter((k) => k != null && k !== false)); };
}
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k === 'value') el.value = v; else if (k === 'checked') el.checked = !!v; else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};
const api = async (path, opts) => { const r = await crm.api(path, opts); if (r.status >= 400) throw new Error(r.data?.error?.message || 'Something went wrong'); return r.data; };
const safe = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { crm.toast(e.message, true); } };
const day = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const STATUS = { new: ['New', '#2563eb'], open: ['Open', '#7c3aed'], waiting: ['Waiting on customer', '#d97706'], resolved: ['Solved', '#16a34a'], closed: ['Closed', '#6b7280'] };
const PRIO = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' };
const SRC = { manual: 'By hand', whatsapp: 'WhatsApp', email: 'Email', form: 'Web form', feedback: 'Bad rating' };
const SLA = { on_time: ['On time', '#16a34a'], at_risk: ['At risk', '#d97706'], breached: ['Late', '#dc2626'], done: ['Done', '#6b7280'] };

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 14px}.muted{color:var(--muted)}.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:12px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}.right{margin-left:auto}.badge{display:inline-block;padding:2px 8px;border-radius:9px;font-size:.78rem;color:#fff;white-space:nowrap}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line);vertical-align:top}th{white-space:nowrap}tr.click{cursor:pointer}tr.click:hover{background:var(--soft)}
.tabs button.on{background:var(--accent-soft)}.notice{background:var(--warn-soft);border-radius:10px;padding:10px 14px;margin:8px 0}.form label{display:block;margin-top:10px;font-weight:600;font-size:.9rem}
.form input,.form select,.form textarea{width:100%;box-sizing:border-box}.form input[type=checkbox]{width:auto}textarea{font:inherit;min-height:80px}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.tl{border-left:2px solid var(--line);margin-left:6px;padding-left:12px}.tl .it{margin-bottom:10px}.tl .k{font-size:.78rem;color:var(--muted)}.tl .note{background:var(--warn-soft);border-radius:8px;padding:6px 8px}
.tl .cust{background:var(--soft);border-radius:8px;padding:6px 8px}.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:10px}.stat{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:10px}
.stat b{display:block;font-size:1.5rem}.overlay{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-start;justify-content:center;padding:20px 8px;overflow:auto;z-index:10}
.dialog{background:var(--surface);border-radius:14px;padding:16px;width:min(640px,100%)}.actbar{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0 12px}.actbar button{min-height:38px}
.bub{max-width:85%;padding:7px 10px;border-radius:12px;background:var(--soft);white-space:pre-wrap;margin:4px 0}.bub.out{margin-left:auto;background:var(--ok-soft,#dcfce7)}.chat{max-height:280px;overflow:auto;display:flex;flex-direction:column;border:1px solid var(--line);border-radius:10px;padding:6px;margin:8px 0}
.mono{font-family:ui-monospace,monospace;font-size:.82rem;word-break:break-all}.pre{white-space:pre-wrap}.card textarea,.card>input{width:100%;box-sizing:border-box}.scroll{overflow-x:auto}.scroll table{min-width:520px}.scroll td input:not([type=number]){min-width:130px}
@media(max-width:760px){.grid2{grid-template-columns:1fr}.hide-sm{display:none}th,td{padding:6px 4px}
.actbar{position:fixed;left:0;right:0;bottom:0;margin:0;padding:8px;background:var(--surface);border-top:1px solid var(--line);z-index:5;justify-content:space-around;flex-wrap:nowrap}.actbar button{flex:1;min-width:0;min-height:48px;padding:4px 2px;font-size:.8rem}
.page-t{padding-bottom:76px}}`));

let meta = null;
const loadMeta = async () => { meta = await api('/meta'); return meta; };
const sBadge = (s) => { const [l, c] = STATUS[s] || [s, '#888']; return h('span', { class: 'badge', style: `background:${c}` }, l); };
const slaBadge = (x) => { const [l, c] = SLA[x?.state] || ['', '#888']; return l ? h('span', { class: 'badge', style: `background:${c}` }, l) : null; };
const catLabel = (k) => meta.categories.find((c) => c.key === k)?.label || k;
const personName = (id) => (id ? (meta.people.find((p) => p.id === id)?.name || 'Someone') : 'Nobody yet');
function dialog(title, body, onOk, okLabel = 'Save') {
  const ov = h('div', { class: 'overlay', onclick: (e) => { if (e.target === ov) ov.remove(); } });
  const ok = h('button', { class: 'primary', onclick: safe(async () => { ok.disabled = true; try { if ((await onOk()) !== false) ov.remove(); } finally { ok.disabled = false; } }) }, okLabel);
  ov.append(h('div', { class: 'dialog form', role: 'dialog' }, h('h3', { style: 'margin-top:0' }, title), body, h('div', { class: 'row' }, h('button', { onclick: () => ov.remove() }, 'Cancel'), onOk ? ok : null)));
  document.body.append(ov);
  return ov;
}

// ------------------------------------------------------------ routing
async function render(path) {
  const p = path ?? ctx.path ?? '/';
  if (!can('helpdesk.read')) { root.replaceChildren(h('p', {}, 'You do not have access to the Helpdesk. Ask your owner (Settings → Roles).')); return; }
  await loadMeta();
  const t = /^\/t\/([0-9a-f-]{36})$/i.exec(p);
  if (t) return renderTicket(t[1]);
  if (p === '/dashboard') return renderDashboard();
  if (p === '/settings') return renderSettings();
  return renderList();
}
const go = (p) => { crm.navigate(p); render(p); };
crm.onPath((p) => render(p));

// ------------------------------------------------------------ tickets
let filters = { tab: 'open', q: '', mine: false };
async function renderList() {
  const qs = new URLSearchParams({ limit: '200' });
  if (filters.tab === 'open') qs.set('open', '1'); else if (filters.tab === 'late') { qs.set('open', '1'); qs.set('breached', '1'); } else if (filters.tab !== 'all') qs.set('status', filters.tab);
  if (filters.q) qs.set('q', filters.q);
  if (filters.mine && meta.me.id) qs.set('assignedTo', meta.me.id);
  const r = await api(`/tickets?${qs}`);
  const tab = (k, l) => h('button', { class: filters.tab === k ? 'on' : '', onclick: () => { filters.tab = k; renderList(); } }, l);
  const search = h('input', { placeholder: 'Search: number, customer, order, phone', value: filters.q, style: 'min-width:220px', onkeydown: (e) => { if (e.key === 'Enter') { filters.q = e.target.value.trim(); renderList(); } } });
  const rows = r.data.map((t) => h('tr', { class: 'click', onclick: () => go(`/t/${t.id}`) },
    h('td', {}, h('b', { style: 'white-space:nowrap' }, t.number), h('div', { class: 'muted', style: 'font-size:.8rem' }, SRC[t.source] || t.source)),
    h('td', {}, h('div', {}, t.title), h('div', { class: 'muted', style: 'font-size:.85rem' }, t.customer_name || t.phone || t.email || '')),
    h('td', { class: 'hide-sm' }, catLabel(t.category), t.priority !== 'normal' ? h('div', { class: 'muted', style: 'font-size:.8rem' }, PRIO[t.priority]) : null),
    h('td', {}, sBadge(t.status), ' ', slaBadge(t.sla)),
    h('td', { class: 'hide-sm' }, personName(t.assigned_user_id)), h('td', { class: 'hide-sm muted' }, day(t.last_activity_at))));
  root.replaceChildren(
    h('div', { class: 'row' }, h('div', {}, h('h2', {}, 'Helpdesk'), h('p', { class: 'sub' }, 'Complaints and questions from your customers. Solve them on time.')),
      h('div', { class: 'right row' }, meta.me.canManage ? h('button', { onclick: () => go('/settings') }, '⚙️ Settings') : null, meta.me.canWrite ? h('button', { class: 'primary', onclick: newTicket }, '+ New ticket') : null)),
    h('div', { class: 'row tabs' }, tab('open', `Open${r.statuses ? '' : ''}`), tab('new', 'New'), tab('waiting', 'Waiting'), tab('late', '⏰ Late'), tab('resolved', 'Solved'), tab('all', 'All'),
      h('label', { class: 'row', style: 'margin:0 0 0 8px' }, h('input', { type: 'checkbox', checked: filters.mine, onchange: (e) => { filters.mine = e.target.checked; renderList(); } }), ' Only mine'), h('span', { class: 'right' }, search)),
    r.data.length ? h('div', { class: 'card', style: 'padding:0' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Ticket'), h('th', {}, 'Problem'), h('th', { class: 'hide-sm' }, 'Category'), h('th', {}, 'Status'), h('th', { class: 'hide-sm' }, 'With'), h('th', { class: 'hide-sm' }, 'Last'))), h('tbody', {}, rows)))
      : h('div', { class: 'card', style: 'text-align:center;padding:28px' }, h('div', { style: 'font-size:2rem' }, '🎫'), h('h3', {}, filters.tab === 'open' ? 'No open tickets' : 'Nothing here'),
        h('p', { class: 'muted' }, 'Tickets come from a "Make ticket" button in WhatsApp chats and mail threads, your own web form (Settings), or by hand after a call.'),
        meta.me.canWrite ? h('button', { class: 'primary', onclick: newTicket }, '+ New ticket') : null));
}

function newTicket() {
  const st = { customer: null, orders: [], invoices: [] };
  const title = h('input', { placeholder: 'What is the problem? (short)', maxlength: '200' });
  const desc = h('textarea', { placeholder: 'Details (what the customer said)' });
  const cat = h('select', {}, meta.categories.map((c) => h('option', { value: c.key }, c.label)));
  const prio = h('select', {}, Object.entries(PRIO).map(([k, l]) => h('option', { value: k, selected: k === 'normal' }, l)));
  const order = h('select', {}, h('option', { value: '' }, 'No order'));
  const results = h('div');
  const chosen = h('div', { class: 'muted' }, 'No customer chosen');
  const name = h('input', { placeholder: 'Or a name (not a customer yet)' }), phone = h('input', { placeholder: 'Phone / WhatsApp', inputmode: 'tel' }), email = h('input', { placeholder: 'Email', type: 'email' });
  const q = h('input', { placeholder: 'Search your customers by name or code', oninput: async (e) => {
    const v = e.target.value.trim(); if (v.length < 2) { results.replaceChildren(); return; }
    const r = await api(`/customers?q=${encodeURIComponent(v)}`).catch(() => ({ data: [] }));
    results.replaceChildren(...r.data.map((c) => h('div', { class: 'card', style: 'padding:6px 10px;margin:4px 0;cursor:pointer', onclick: safe(async () => {
      st.customer = c; chosen.replaceChildren(h('b', {}, c.name), ` · ${c.phone || c.email || c.code}`); results.replaceChildren(); q.value = '';
      const o = await api(`/customers/${c.id}/orders`).catch(() => ({ orders: [], invoices: [] }));
      st.orders = o.orders; st.invoices = o.invoices;
      order.replaceChildren(h('option', { value: '' }, 'No order'), ...o.orders.map((x) => h('option', { value: `o:${x.id}` }, `Order ${x.number} · ${x.status}`)), ...o.invoices.map((x) => h('option', { value: `i:${x.id}` }, `Invoice ${x.number} · ${x.status}`)));
    }) }, h('b', {}, c.name), ` ${c.code}`)));
  } });
  dialog('New ticket', h('div', {}, h('label', {}, 'Customer'), q, results, chosen, h('details', {}, h('summary', { class: 'muted' }, 'Not a customer yet?'), name, phone, email),
    h('label', {}, 'Problem'), title, desc, h('div', { class: 'grid2' }, h('div', {}, h('label', {}, 'Category'), cat), h('div', {}, h('label', {}, 'Priority'), prio)), h('label', {}, 'Order / invoice (optional)'), order), async () => {
    const v = order.value;
    const o = v.startsWith('o:') ? st.orders.find((x) => `o:${x.id}` === v) : null, i = v.startsWith('i:') ? st.invoices.find((x) => `i:${x.id}` === v) : null;
    const r = await api('/tickets', { method: 'POST', body: { title: title.value.trim(), description: desc.value.trim() || null, customerId: st.customer?.id ?? null, customerName: st.customer ? null : (name.value.trim() || null),
      phone: st.customer ? null : (phone.value.trim() || null), email: st.customer ? null : (email.value.trim() || null), category: cat.value, priority: prio.value,
      orderId: o?.id ?? null, orderNo: o?.number ?? null, invoiceId: i?.id ?? null, invoiceNo: i?.number ?? null } });
    crm.toast(`Ticket ${r.ticket.number} made`); go(`/t/${r.ticket.id}`);
  }, 'Make ticket');
}

// ------------------------------------------------------------ one ticket
async function renderTicket(id) {
  const t = await api(`/tickets/${id}`);
  const comms = await api(`/tickets/${id}/comms`).catch(() => ({ call: {}, whatsapp: { connected: false }, email: { connected: false }, values: {} }));
  const patch = safe(async (body) => { await api(`/tickets/${id}`, { method: 'PATCH', body }); crm.toast('Saved'); renderTicket(id); });
  const sel = (opts, cur, on, dis) => h('select', { disabled: !!dis, onchange: (e) => on(e.target.value) }, opts.map(([v, l]) => h('option', { value: v, selected: v === cur }, l)));
  const write = meta.me.canWrite;
  const kindText = { created: 'Opened', assigned: 'Given to', status: 'Status', note: 'Note (team only)', whatsapp: 'WhatsApp sent', email: 'Email sent', call: 'Call', customer: 'Customer wrote', escalated: 'Escalated (late)', feedback: 'Customer rating', category: 'Category', priority: 'Priority' };
  const tl = t.activities.map((a) => h('div', { class: 'it' }, h('div', { class: 'k' }, `${kindText[a.kind] || a.kind} · ${day(a.at)}${a.byUser ? ` · ${personName(a.byUser)}` : ''}`),
    a.kind === 'assigned' ? h('div', {}, personName(a.detail.to)) : a.kind === 'status' ? h('div', {}, (STATUS[a.detail.to] || [a.detail.to])[0], a.detail.auto ? ' (automatic)' : '') : a.kind === 'feedback' ? h('div', {}, `${'⭐'.repeat(Math.max(0, Math.min(5, a.detail.rating || 0)))} ${a.detail.rating}${a.detail.nps ? '/10' : '/5'}`, a.body ? ` — ${a.body}` : '')
      : a.kind === 'call' ? h('div', {}, a.detail.outcome || '', a.body ? ` — ${a.body}` : '') : a.body ? h('div', { class: `pre ${a.kind === 'note' ? 'note' : a.kind === 'customer' ? 'cust' : ''}` }, a.body) : null));
  // WhatsApp
  const waBox = h('div');
  const showWa = () => {
    const w = comms.whatsapp;
    if (!t.phone) return waBox.replaceChildren(h('p', { class: 'muted' }, 'No WhatsApp number on this ticket.'));
    if (!w.connected) return waBox.replaceChildren(h('p', { class: 'muted' }, hasApp('whatsapp') ? 'Connect your WhatsApp number first (App Store → WhatsApp Business).' : 'Add the WhatsApp Business app to reply here.'),
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); crm.external(`https://wa.me/${String(t.phone).replace(/\D/g, '')}`); } }, 'Open in WhatsApp'));
    const chat = h('div', { class: 'chat' }, (w.messages || []).map((m) => h('div', { class: `bub ${m.direction === 'out' ? 'out' : ''}` }, m.body || `(${m.type})`, h('div', { class: 'muted', style: 'font-size:.7rem' }, day(m.at)))));
    const text = h('textarea', { placeholder: w.windowOpen ? 'Reply…' : 'More than 24 hours since the customer wrote: choose an approved template' , disabled: !w.windowOpen });
    const tpl = h('select', {}, h('option', { value: '' }, 'Approved template…'), (w.templates || []).map((x) => h('option', { value: x.id }, `${x.name} (${x.language})`)));
    const send = h('button', { class: 'primary', disabled: !meta.me.canSend, onclick: safe(async () => {
      const body = tpl.value ? { templateId: tpl.value, values: Object.fromEntries(((w.templates || []).find((x) => x.id === tpl.value)?.slots || []).map((s, i) => [s.key, [comms.values['customer.name'], t.number, comms.values['business.name']][i] || '-'])) } : { text: text.value.trim() };
      await api(`/tickets/${id}/whatsapp`, { method: 'POST', body }); crm.toast('Sent'); renderTicket(id);
    }) }, 'Send on WhatsApp');
    const draft = meta.me.canAi ? h('button', { onclick: safe(async () => { const r = await api(`/tickets/${id}/ai`, { method: 'POST', body: { task: 'reply', channel: 'whatsapp', language: 'hinglish' } }); text.value = r.text; crm.toast(r.advisory || 'AI draft'); }) }, '✨ AI draft') : null;
    waBox.replaceChildren(w.optedOut ? h('div', { class: 'notice' }, 'This number asked for no messages (STOP).') : null, chat, w.windowOpen ? text : null, h('div', { class: 'row' }, tpl, draft, send));
  };
  // Email
  const emBox = h('div');
  const showEm = () => {
    const m = comms.email;
    if (!t.email) return emBox.replaceChildren(h('p', { class: 'muted' }, 'No email address on this ticket.'));
    if (!m.connected) return emBox.replaceChildren(h('p', { class: 'muted' }, 'Connect your mailbox (Email app) to reply here, or '), h('a', { href: `mailto:${t.email}` }, 'write from your mail program'));
    const subject = h('input', { value: `[${t.number}] ${t.title}` }), body = h('textarea', { placeholder: 'Your reply' });
    emBox.replaceChildren(h('div', {}, (m.threads || []).slice(0, 5).map((th) => h('div', { class: 'muted', style: 'font-size:.85rem' }, `✉️ ${th.subject || '(no subject)'} · ${day(th.last_date || th.lastDate)}`))),
      subject, body, h('div', { class: 'row' }, meta.me.canAi ? h('button', { onclick: safe(async () => { const r = await api(`/tickets/${id}/ai`, { method: 'POST', body: { task: 'reply', channel: 'email' } }); body.value = r.text; }) }, '✨ AI draft') : null,
        h('button', { class: 'primary', disabled: !meta.me.canEmail, onclick: safe(async () => { await api(`/tickets/${id}/email`, { method: 'POST', body: { subject: subject.value.trim(), text: body.value } }); crm.toast('Sent'); renderTicket(id); }) }, 'Send email')));
  };
  const panel = h('div', { class: 'card' });
  const openPanel = (k) => { panel.replaceChildren(); if (k === 'wa') { showWa(); panel.append(h('h3', { style: 'margin-top:0' }, '💬 WhatsApp'), waBox); } else if (k === 'em') { showEm(); panel.append(h('h3', { style: 'margin-top:0' }, '✉️ Email'), emBox); }
    else if (k === 'note') { const n = h('textarea', { placeholder: 'Only your team sees this' }); panel.append(h('h3', { style: 'margin-top:0' }, '📝 Note'), n, h('button', { class: 'primary', onclick: safe(async () => { await api(`/tickets/${id}/notes`, { method: 'POST', body: { body: n.value } }); renderTicket(id); }) }, 'Save note')); }
    else if (k === 'call') { const out = sel([['connected', 'Spoke'], ['no_answer', 'No answer'], ['busy', 'Busy'], ['wrong_number', 'Wrong number'], ['callback', 'Call back']], 'connected', () => {}); const n = h('textarea', { placeholder: 'What was said' });
      panel.append(h('h3', { style: 'margin-top:0' }, '📞 Call'), t.phone ? h('p', {}, h('a', { href: `tel:${t.phone}` }, `Call ${t.phone}`), h('span', { class: 'muted' }, ' (from your phone), then log it:')) : h('p', { class: 'muted' }, 'No phone number.'), out, n,
        h('button', { class: 'primary', onclick: safe(async () => { await api(`/tickets/${id}/call-log`, { method: 'POST', body: { outcome: out.value, note: n.value } }); renderTicket(id); }) }, 'Log call')); }
    else if (k === 'ai') { panel.append(h('h3', { style: 'margin-top:0' }, '✨ AI summary'), h('p', { class: 'muted' }, 'Thinking…')); api(`/tickets/${id}/ai`, { method: 'POST', body: { task: 'summary' } }).then((r) => panel.replaceChildren(h('h3', { style: 'margin-top:0' }, '✨ AI summary'), h('div', { class: 'pre' }, r.text)), (e) => panel.replaceChildren(h('p', { class: 'notice' }, e.message))); }
    panel.scrollIntoView({ behavior: 'smooth' }); };
  const fb = t.feedback?.[0];
  root.replaceChildren(h('div', { class: 'page-t' },
    h('div', { class: 'row' }, h('button', { onclick: () => go('/') }, '← Tickets'), h('h2', { style: 'margin:0' }, `${t.number} · ${t.title}`)),
    h('div', { class: 'row' }, sBadge(t.status), slaBadge(t.sla), t.sla?.due ? h('span', { class: 'muted' }, `${t.sla.what === 'first_reply' ? 'Reply' : 'Solve'} by ${day(t.sla.due)}`) : null, h('span', { class: 'muted' }, `· ${SRC[t.source] || t.source} · opened ${day(t.created_at)}`),
      fb ? h('span', { class: 'muted' }, `· rating: ${fb.status === 'answered' ? `${fb.rating}` : fb.status}`) : null),
    h('div', { class: 'actbar' }, h('button', { onclick: () => openPanel('wa') }, '💬 WhatsApp'), h('button', { onclick: () => openPanel('em') }, '✉️ Email'), h('button', { onclick: () => openPanel('call') }, '📞 Call'),
      write ? h('button', { onclick: () => openPanel('note') }, '📝 Note') : null, meta.me.canAi ? h('button', { onclick: () => openPanel('ai') }, '✨ Summary') : null,
      write && t.status !== 'resolved' && t.status !== 'closed' ? h('button', { class: 'primary', onclick: () => patch({ status: 'resolved' }) }, '✅ Solved') : null),
    h('div', { class: 'grid2' },
      h('div', {}, panel, h('div', { class: 'card' }, h('h3', { style: 'margin-top:0' }, 'What happened'), t.description ? h('div', { class: 'pre', style: 'margin-bottom:10px' }, t.description) : null, h('div', { class: 'tl' }, tl))),
      h('div', { class: 'card form' },
        h('div', {}, h('b', {}, t.customer_name || 'No customer'), h('div', { class: 'muted' }, [t.phone, t.email].filter(Boolean).join(' · ')), t.order_no ? h('div', {}, `Order ${t.order_no}`) : null, t.invoice_no ? h('div', {}, `Invoice ${t.invoice_no}`) : null,
          t.order_id && hasApp('inventory') ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); crm.go && crm.go('inventory', `/orders/${t.order_id}`); } }, 'Open the order') : null),
        h('label', {}, 'Status'), sel(Object.entries(STATUS).map(([k, v]) => [k, v[0]]), t.status, (v) => patch({ status: v }), !write),
        h('label', {}, 'Category'), sel(meta.categories.map((c) => [c.key, c.label]), t.category, (v) => patch({ category: v }), !write),
        h('label', {}, 'Priority'), sel(Object.entries(PRIO), t.priority, (v) => patch({ priority: v }), !write),
        h('label', {}, 'With'), sel([['', 'Nobody yet'], ...meta.people.map((p) => [p.id, p.name])], t.assigned_user_id || '', (v) => patch({ assignedUserId: v || null }), !meta.me.canAssign),
        t.category === 'return' ? h('p', { class: 'notice' }, 'Return / replacement: arrange it in Inventory (open the order). A credit note from here comes later.') : null))));
}

// ------------------------------------------------------------ dashboard
async function renderDashboard() {
  const d = await api('/dashboard?days=30');
  const stat = (l, v, warn) => h('div', { class: 'stat' }, h('b', { style: warn ? 'color:#dc2626' : '' }, v ?? '—'), h('span', { class: 'muted' }, l));
  const table = (title, obj, label) => h('div', { class: 'card' }, h('h3', { style: 'margin-top:0' }, title), Object.keys(obj).length ? h('table', {}, h('tbody', {}, Object.entries(obj).sort((a, b) => b[1] - a[1]).map(([k, v]) => h('tr', {}, h('td', {}, label(k)), h('td', {}, String(v)))))) : h('p', { class: 'muted' }, 'Nothing yet.'));
  const aiOut = h('div', { class: 'pre' });
  root.replaceChildren(
    h('div', { class: 'row' }, h('div', {}, h('h2', {}, 'Helpdesk dashboard'), h('p', { class: 'sub' }, 'Last 30 days, only the tickets you can see.')), h('button', { class: 'right', onclick: () => go('/') }, '← Tickets')),
    h('div', { class: 'stats' }, stat('Open', d.open), stat('Late', d.breached, d.breached > 0), stat('At risk', d.atRisk), stat('Nobody has it', d.unassigned), stat('New (30 days)', d.created), stat('Solved', d.solved),
      stat('Avg hours to solve', d.avgSolveHours), stat('On time %', d.slaMet), stat('Rating (1–5)', d.csat.average), stat('NPS', d.nps.score)),
    h('div', { class: 'grid2', style: 'margin-top:12px' }, table('By category', d.byCategory, catLabel), table('Open, by person', d.byAgent, (k) => (k === 'unassigned' ? 'Nobody yet' : personName(k))), table('Where they came from', d.bySource, (k) => SRC[k] || k),
      h('div', { class: 'card' }, h('h3', { style: 'margin-top:0' }, 'Unhappy customers'), d.unhappy.length ? h('table', {}, h('tbody', {}, d.unhappy.map((u) => h('tr', {}, h('td', {}, u.name), h('td', {}, `${u.rating}/5`), h('td', { class: 'muted' }, u.comment || ''))))) : h('p', { class: 'muted' }, 'No bad ratings. 👍'))),
    meta.me.canAi ? h('div', { class: 'card' }, h('h3', { style: 'margin-top:0' }, '✨ What are the complaints about?'), h('button', { onclick: safe(async () => { aiOut.textContent = 'Thinking…'; const r = await api('/dashboard/ai', { method: 'POST', body: { days: 30 } }); aiOut.textContent = r.text; }) }, 'Ask the AI'), aiOut) : null);
}

// ------------------------------------------------------------ settings
async function renderSettings() {
  if (!meta.me.canManage) return renderList();
  const s = meta.settings;
  const [forms, rules, tpls] = await Promise.all([api('/forms'), api('/rules'), api('/whatsapp-templates').catch(() => ({ connected: false, data: [] }))]);
  const teamSel = (cur) => h('select', {}, h('option', { value: '' }, 'Rules / anyone'), meta.teams.map((t) => h('option', { value: t.id, selected: t.id === cur }, t.name)));
  const catRows = meta.categories.map((c) => ({ key: c.key, label: h('input', { value: c.label }), fr: h('input', { type: 'number', min: '1', value: String(c.firstReplyHours), style: 'width:80px' }), sv: h('input', { type: 'number', min: '1', value: String(c.solveHours), style: 'width:80px' }), team: teamSel(c.teamId) }));
  const tbody = h('tbody', {}, catRows.map((r) => h('tr', {}, h('td', {}, r.label), h('td', {}, r.fr), h('td', {}, r.sv), h('td', {}, r.team))));
  const newKey = h('input', { placeholder: 'key (e.g. warranty)' }), newLabel = h('input', { placeholder: 'Label' });
  const tplSel = (cur) => h('select', {}, h('option', { value: '' }, tpls.connected ? 'Choose an approved template…' : 'Connect WhatsApp first'), (tpls.data || []).map((x) => h('option', { value: x.id, selected: x.id === cur }, `${x.name} (${x.language}${x.category ? ` · ${x.category}` : ''})`)));
  const csatT = h('input', { type: 'checkbox', checked: s.csatTicket }), csatO = h('input', { type: 'checkbox', checked: s.csatOrder }), csatTpl = tplSel(s.csatTemplateId);
  const npsOn = h('input', { type: 'checkbox', checked: s.npsEnabled }), npsTpl = tplSel(s.npsTemplateId);
  const revOn = h('input', { type: 'checkbox', checked: s.reviewEnabled }), revLink = h('input', { value: s.reviewLink || '', placeholder: 'https://g.page/r/… (your Google review link)' });
  const kw = h('input', { value: (s.whatsappKeywords || []).join(', '), placeholder: 'complaint, shikayat, damaged' }), mw = h('input', { value: (s.mailWords || []).join(', '), placeholder: 'complaint, damaged, refund' });
  const words = (el) => el.value.split(',').map((x) => x.trim().toLowerCase()).filter((x) => x.length >= 3);
  root.replaceChildren(
    h('div', { class: 'row' }, h('h2', {}, 'Helpdesk settings'), h('button', { class: 'right', onclick: () => go('/') }, '← Tickets')),
    h('div', { class: 'card form' }, h('h3', { style: 'margin-top:0' }, 'Categories and their time (SLA)'), h('p', { class: 'muted' }, 'Hours to the first reply and to solve; late tickets go to the person above the owner. The team gets new tickets of that category in turn.'),
      h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Category'), h('th', {}, 'Reply (h)'), h('th', {}, 'Solve (h)'), h('th', {}, 'Team'))), tbody)),
      h('div', { class: 'row' }, newKey, newLabel, h('button', { onclick: () => { if (!/^[a-z][a-z0-9_]{1,29}$/.test(newKey.value) || !newLabel.value.trim()) return crm.toast('Key: small letters / digits; and a label', true); const r = { key: newKey.value, label: h('input', { value: newLabel.value }), fr: h('input', { type: 'number', value: '8', style: 'width:80px' }), sv: h('input', { type: 'number', value: '48', style: 'width:80px' }), team: teamSel(null) }; catRows.push(r); tbody.append(h('tr', {}, h('td', {}, r.label), h('td', {}, r.fr), h('td', {}, r.sv), h('td', {}, r.team))); newKey.value = ''; newLabel.value = ''; } }, '+ Add')),
      h('button', { class: 'primary', onclick: safe(async () => { await api('/categories', { method: 'PUT', body: catRows.map((r) => ({ key: r.key, label: r.label.value.trim(), firstReplyHours: Number(r.fr.value), solveHours: Number(r.sv.value), teamId: r.team.value || null })) }); crm.toast('Saved'); render('/settings'); }) }, 'Save categories')),
    h('div', { class: 'card form' }, h('h3', { style: 'margin-top:0' }, 'Feedback (ratings on WhatsApp)'),
      h('p', { class: 'muted' }, 'Make a UTILITY template in WhatsApp templates, e.g. "Hi {{1}}, how was your experience with ticket {{2}}? Reply 1 to 5." The blanks are filled with the customer\'s name, then the ticket / order number, then your business name. A rating of 1–2 opens a ticket by itself.'),
      h('label', {}, csatT, ' Ask after a ticket is solved'), h('label', {}, csatO, ' Ask after an order is delivered'), h('label', {}, 'Rating question (template)'), csatTpl,
      h('label', {}, npsOn, ' NPS every 3 months ("how likely are you to recommend us, 0–10")'), npsTpl,
      h('label', {}, revOn, ' After a good rating (4–5), send my Google review link'), revLink,
      h('button', { class: 'primary', onclick: safe(async () => { await api('/settings', { method: 'PUT', body: { csatTicket: csatT.checked, csatOrder: csatO.checked, csatTemplateId: csatTpl.value || null, npsEnabled: npsOn.checked, npsTemplateId: npsTpl.value || null, reviewEnabled: revOn.checked, reviewLink: revLink.value.trim() || null } }); crm.toast('Saved'); }) }, 'Save feedback')),
    h('div', { class: 'card form' }, h('h3', { style: 'margin-top:0' }, 'Tickets by themselves'), h('label', {}, 'WhatsApp: a customer\'s message with one of these words opens a ticket'), kw, h('label', {}, 'Email: a new mail with one of these words in the subject or sender opens a ticket'), mw,
      h('button', { class: 'primary', onclick: safe(async () => { await api('/settings', { method: 'PUT', body: { whatsappKeywords: words(kw), mailWords: words(mw) } }); crm.toast('Saved'); }) }, 'Save words')),
    h('div', { class: 'card' }, h('h3', { style: 'margin-top:0' }, 'Your web form'), forms.data.length ? forms.data.map((f) => h('div', { class: 'row' }, h('b', {}, f.name), h('span', { class: 'mono' }, f.link), h('button', { onclick: () => crm.copy(f.link) }, 'Copy link'))) : h('p', { class: 'muted' }, 'Customers can send you a problem from a link (on your website, WhatsApp status, a QR on the bill).'),
      !forms.data.length ? h('button', { class: 'primary', onclick: safe(async () => { await api('/forms', { method: 'POST', body: { name: 'Support form' } }); render('/settings'); }) }, '+ Make my form') : null),
    h('div', { class: 'card' }, h('h3', { style: 'margin-top:0' }, 'Assignment rules'), h('p', { class: 'muted' }, 'First matching rule wins; then the category\'s team; else nobody yet (managers see it).'),
      rules.data.length ? h('div', { class: 'scroll' }, h('table', {}, h('tbody', {}, rules.data.map((r) => h('tr', {}, h('td', {}, r.name), h('td', { class: 'muted' }, [r.conditions.categories?.map(catLabel).join(', '), r.conditions.words?.join(', ')].filter(Boolean).join(' · ') || 'everything'),
        h('td', {}, r.teamId ? meta.teams.find((x) => x.id === r.teamId)?.name || 'Team' : r.userIds.map(personName).join(', ')), h('td', {}, r.method === 'least_load' ? 'Least busy' : 'In turn'),
        h('td', {}, h('button', { onclick: safe(async () => { await api(`/rules/${r.id}`, { method: 'DELETE' }); render('/settings'); }) }, 'Remove'))))))) : null,
      h('button', { onclick: () => { const name = h('input', { placeholder: 'e.g. Billing to Accounts' }); const cats = h('select', { multiple: true, size: '5' }, meta.categories.map((c) => h('option', { value: c.key }, c.label))); const team = teamSel(null); const method = h('select', {}, h('option', { value: 'round_robin' }, 'In turn'), h('option', { value: 'least_load' }, 'Least busy'));
        dialog('New rule', h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Categories'), cats, h('label', {}, 'Team'), team, h('label', {}, 'How'), method), async () => {
          if (!team.value) { crm.toast('Choose a team', true); return false; }
          await api('/rules', { method: 'POST', body: { name: name.value.trim() || 'Rule', conditions: { categories: [...cats.selectedOptions].map((o) => o.value) }, teamId: team.value, method: method.value } }); render('/settings'); }); } }, '+ Add rule')));
}

render();
