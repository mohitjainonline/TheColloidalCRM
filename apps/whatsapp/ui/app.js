// WhatsApp app UI: the team's Chats inbox. Runs in the shell's sandboxed frame; everything goes through window.crm
// (contract in apps/web/lib/appFrame.ts) and reaches only this app's routes.
const root = document.getElementById('app');
const ctx = await crm.ready;
const perms = new Set(ctx.perms || []);
const can = (p) => perms.has('*') || perms.has(p);

const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k === 'value') el.value = v; else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};
const time = (v) => new Date(v).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
/** Why a message was not sent, in plain words. Meta's own reason (a short title, never a secret) is shown when we have no better text. */
const why = (e) => WHY[e] || (/auth|token|expired|session/i.test(e) ? WHY.access_token_invalid : `Could not be sent (${String(e).replace(/EAA[A-Za-z0-9]+/g, '…').slice(0, 60)})`);
const WHY = { access_token_invalid: 'Not sent: WhatsApp did not accept the access token (it may have expired). Reconnect the number: App Store → WhatsApp Business → setup.',
  permission_missing: 'Not sent: the access token does not have WhatsApp permissions.', recipient_not_allowed: 'Not sent: a Meta test number can only message the numbers added in Meta (Step 1 → Recipient).',
  recipient_unreachable: 'Not sent: this number cannot receive WhatsApp messages.', too_many_to_this_number: 'Not sent: too many messages to this number in a short time. Try again later.',
  number_restricted: 'Not sent: Meta has restricted your WhatsApp number.', number_not_registered: 'Not sent: your WhatsApp number is not registered with Meta yet.',
 outside_24h_window_template_required: 'Not sent: more than 24 hours since the customer wrote (WhatsApp rules). Send an approved template instead.',
  template_not_found: 'Not sent: Meta does not have this template in this language as approved (refresh the templates page).', template_values_mismatch: 'Not sent: the values do not match the template\'s variables (refresh the templates page).',
  template_paused: 'Not sent: Meta has paused this template.', template_disabled: 'Not sent: Meta has disabled this template.', template_policy: 'Not sent: the filled-in text breaks WhatsApp\'s rules.',
  template_values_format: 'Not sent: a value has a format WhatsApp does not accept.', template_text_too_long: 'Not sent: the message is too long once filled in.',
  marketing_not_delivered: 'Not delivered: Meta held back this offer to protect the customer\'s experience. Try later or send a UTILITY template.', customer_stopped_marketing: 'Not delivered: the customer turned off offers from you in WhatsApp.',
  template_send_unavailable: 'Not sent: templates cannot be sent from here yet.', customer_opted_out: 'Not sent: the customer asked to stop messages.', connection_disconnected: 'Not sent: WhatsApp is disconnected.' };

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 16px}.muted{color:var(--muted)}.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:12px}
.chat{display:grid;grid-template-columns:minmax(200px,280px) 1fr;gap:12px;min-height:70vh}.conv{padding:9px 10px;border-radius:9px;cursor:pointer}.conv:hover{background:var(--soft)}.conv.on{background:var(--accent-soft)}
.bubbles{flex:1;overflow:auto;display:flex;flex-direction:column;gap:6px;max-height:60vh;padding:4px}.bubble{max-width:75%;padding:8px 11px;border-radius:12px;background:var(--soft);white-space:pre-wrap}
.bubble.out{align-self:flex-end;background:var(--ok-soft)}.err{color:var(--bad);font-size:.8rem}.notice{background:var(--warn-soft);border-radius:10px;padding:10px 14px;margin-top:10px}.empty{text-align:center;padding:36px 16px}
.row{display:flex;gap:8px;margin-top:10px}.row input{flex:1;min-width:0}.back{display:none;margin-bottom:8px}.conv b{display:block}@media(max-width:700px){.chat{grid-template-columns:1fr;min-height:0}.chat.has-cur>.list{display:none}.chat:not(.has-cur)>.pane{display:none}.back{display:inline-block}.bubbles{max-height:none;height:calc(100vh - 260px);min-height:240px}.bubble{max-width:85%}.conv{padding:12px 10px;border-bottom:1px solid var(--line);border-radius:0}}`));

let convs = null; let cur = null; let msgs = []; let status = null; let drawn = false;
const seen = new Map();                 // conversation id -> last_message_at when the person last looked (green dot for newer)
const listEl = h('div', { class: 'card list' }); const paneEl = h('div', { class: 'card pane', style: 'display:flex;flex-direction:column' });
const chatEl = h('div', { class: 'chat' }, listEl, paneEl);
const mark = () => chatEl.classList.toggle('has-cur', !!cur);
const bubbles = h('div', { class: 'bubbles' });
const idOf = (p) => (/^\/c\/([0-9a-f-]{36})$/i.exec(p || '') || [])[1] || null;

async function loadList() {
  const r = await crm.api('/conversations?limit=100');
  if (r.status !== 200) { if (!convs) crm.toast(r.data?.error?.message || 'Could not load chats', true); convs = convs || []; return; }
  convs = r.data.data;
  if (cur) cur = convs.find((c) => c.id === cur.id) || cur;
}
async function loadMsgs() { if (!cur) return false; const r = await crm.api(`/conversations/${cur.id}/messages`); if (r.status !== 200) return false;
  const sig = (l) => l.map((m) => `${m.id}:${m.status}:${m.error || ''}`).join('|');
  const changed = sig(r.data.data) !== sig(msgs); msgs = r.data.data; return changed; }
const isNew = (c) => c.last_message_at && (!cur || cur.id !== c.id) && (!seen.has(c.id) || new Date(c.last_message_at) > new Date(seen.get(c.id)));

async function open(c) {
  cur = c; seen.set(c.id, c.last_message_at); msgs = []; crm.navigate(`/c/${c.id}`);
  mark(); drawPane(); drawList(); await loadMsgs(); drawBubbles(true);
}
function drawList() {
  listEl.replaceChildren(...convs.map((c) => h('div', { class: `conv ${cur && cur.id === c.id ? 'on' : ''}`, onclick: () => open(c) },
    h('b', {}, isNew(c) ? '🟢 ' : '', c.business_name || c.contact_address), h('div', { class: 'muted', style: 'font-size:.85rem' }, c.business_name ? c.contact_address : c.lead_name ? `🎯 Lead: ${c.lead_name}` : 'Not a customer yet'))));
}
/** Only the bubbles are redrawn on updates, so a half-typed reply and the scroll position stay as they are. */
function drawBubbles(toBottom) {
  const atBottom = bubbles.scrollHeight - bubbles.scrollTop - bubbles.clientHeight < 40;
  bubbles.replaceChildren(...msgs.map((m) => h('div', { class: `bubble ${m.direction}` }, m.body || '',
    h('div', { class: 'muted', style: 'font-size:.75rem' }, time(m.created_at), m.direction === 'out' ? ` · ${m.status}` : ''),
    m.error ? h('div', { class: 'err' }, why(m.error)) : null)));
  if (toBottom || atBottom) bubbles.scrollTop = bubbles.scrollHeight;
}
function drawPane() {
  if (!cur) { paneEl.replaceChildren(h('p', { class: 'muted' }, 'Choose a chat on the left.')); return; }
  const back = h('button', { class: 'back', type: 'button', onclick: () => { cur = null; mark(); crm.navigate('/'); drawList(); drawPane(); } }, '← Chats');
  const input = h('input', { style: 'flex:1', placeholder: 'Type a reply…', maxlength: '1000', 'aria-label': 'Reply' });
  const btn = h('button', { class: 'primary' }, 'Send');
  const form = h('form', { class: 'row', onsubmit: async (e) => {
    e.preventDefault(); const text = input.value.trim(); if (!text) return; btn.disabled = true;
    const r = await crm.api(`/conversations/${cur.id}/messages`, { method: 'POST', body: { text } });
    btn.disabled = false;
    if (r.status !== 202) { crm.toast(r.data?.error?.message || 'Could not send', true); return; }
    input.value = ''; await loadMsgs(); drawBubbles(true);
  } }, input, btn);
  bubbles.replaceChildren();
  // an approved template goes any time, also after 24 hours (only to known customers)
  const tplBtn = can('comms.send') && cur.customer_id ? h('button', { class: 'ghost small', type: 'button', style: 'margin-top:8px',
    onclick: () => openSend({ customer: { id: cur.customer_id, name: cur.business_name || cur.contact_address, whatsapp: cur.contact_address } }) }, '📝 Send a template') : null;
  // N10: the chat becomes a Helpdesk ticket (or opens the customer's open one)
  const ticketBtn = (ctx.apps || []).includes('helpdesk') && can('helpdesk.write') ? h('button', { class: 'ghost small', type: 'button', style: 'margin:8px 0 0 6px', onclick: async () => {
    const r = await crm.api(`/conversations/${cur.id}/ticket`, { method: 'POST', body: {} });
    if (r.status >= 400) return crm.toast(r.data?.error?.message || 'Could not make the ticket', true);
    crm.toast(r.data.existing ? `Open ticket ${r.data.ticket.number}` : `Ticket ${r.data.ticket.number} made`);
    if (crm.go) crm.go('helpdesk', `/t/${r.data.ticket.id}`);
  } }, '🎫 Make ticket') : null;
  paneEl.replaceChildren(back, h('b', { style: 'margin-bottom:8px' }, cur.business_name || cur.contact_address, !cur.business_name && cur.lead_name ? h('span', { class: 'muted', style: 'font-weight:400' }, ` · 🎯 Lead: ${cur.lead_name}`) : null), bubbles,
    !can('comms.send') ? null : cur.window_open ? form : h('div', { class: 'notice' }, 'The customer has not written in the last 24 hours, so WhatsApp allows only an approved template. Use “Send a template”.'), tplBtn, ticketBtn);
  drawBubbles(true);
}

let page = 'chats';
async function render(path) {
  const p = path ?? ctx.path;
  if (p === '/catalog') { page = 'catalog'; drawn = false; return renderCatalog(); }
  if (p === '/templates') { page = 'templates'; drawn = false; return renderTemplates(); }
  if (p === '/templates/new') { page = 'templates'; drawn = false; return renderTemplateForm(null); }
  const te = /^\/templates\/(\d{1,30})\/edit$/.exec(p || ''); if (te) { page = 'templates'; drawn = false; return renderTemplateForm(te[1]); }
  // "Send template" from the customer page (/send/<customer>) or an order / invoice (/send/<customer>/order/<id>)
  const sm = /^\/send\/([0-9a-f-]{36})(?:\/(order|invoice)\/([0-9a-f-]{36}))?$/i.exec(p || '');
  if (sm) {
    page = 'templates'; drawn = false; await renderTemplates(); crm.navigate('/templates');
    if (!can('comms.send')) { crm.toast('You do not have permission to send WhatsApp messages', true); return; }
    const c = await crm.api(`/templates/customers/${sm[1]}`);
    if (c.status !== 200) { crm.toast(c.data?.error?.message || 'Customer not found', true); return; }
    return openSend({ customer: c.data, orderId: sm[2] === 'order' ? sm[3] : '', invoiceId: sm[2] === 'invoice' ? sm[3] : '' });
  }
  page = 'chats';
  if (!can('comms.read')) { root.replaceChildren(h('p', {}, 'You do not have access to chats.')); return; }
  const st = await crm.api('/status'); status = st.status === 200 ? st.data : null;
  await loadList();
  const head = [h('h2', {}, 'WhatsApp chats'), h('p', { class: 'sub' }, 'Customers who message your business number. New messages show up here by themselves.')];
  drawn = false;
  if (status && !status.connected) {
    root.replaceChildren(...head, h('div', { class: 'card empty' }, h('div', { style: 'font-size:2rem' }, '💬'), h('h3', {}, 'Connect your WhatsApp number'),
      h('p', { class: 'muted' }, 'Open the App Store, find WhatsApp Business and press “Finish setup”. Chats appear here once your number is connected.')));
    return;
  }
  if (!convs.length) {
    root.replaceChildren(...head, h('div', { class: 'card empty' }, h('div', { style: 'font-size:2rem' }, '💬'), h('h3', {}, 'No chats yet'),
      h('p', { class: 'muted' }, 'When a customer messages your WhatsApp Business number, the conversation shows up here (no need to refresh) and you can reply.')));
    return;
  }
  // a link to one chat (from the bell): open it; otherwise keep what was open
  const want = idOf(path ?? ctx.path);
  for (const c of convs) if (!seen.has(c.id)) seen.set(c.id, c.last_message_at);
  const target = want ? convs.find((c) => c.id === want) : null;
  if (target) { cur = target; seen.set(target.id, target.last_message_at); msgs = []; await loadMsgs(); }
  drawList(); drawPane(); mark();
  root.replaceChildren(...head, chatEl);
  drawn = true;
}

// live updates while the page is visible: the list every 5 s (a first chat appears by itself), the open chat every 3 s
const visible = () => document.visibilityState !== 'hidden';
setInterval(async () => {
  if (!visible() || !can('comms.read') || page !== 'chats') return;
  const before = convs ? convs.length : 0;
  await loadList();
  if (!drawn) { if (convs.length && (before === 0 || !drawn)) render(); return; }
  drawList();
}, 5000);
setInterval(async () => {
  if (!visible() || !cur || !drawn || page !== 'chats') return;
  if (await loadMsgs()) { seen.set(cur.id, cur.last_message_at); drawBubbles(false); }
}, 3000);
crm.onPath((p) => { if (p === '/catalog' || page === 'catalog' || /^\/templates/.test(p || '') || page === 'templates') return render(p); if (drawn && cur && idOf(p) === cur.id) return; if (drawn && !idOf(p)) { cur = null; mark(); drawList(); drawPane(); return; } render(p); });   // our own navigate() comes back here: nothing to do
// ------------------------------------------------------------------ WhatsApp catalog: products with photos, synced from the CRM
async function renderCatalog() {
  if (!can('product.read')) { root.replaceChildren(h('p', {}, 'You do not have access to products.')); return; }
  const r = await crm.api('/catalog');
  const c = r.status === 200 ? r.data : { auto: { connected: false }, catalogId: null, synced: 0, skipped: 0, errors: [] };
  const a = c.auto || { connected: false };
  const note = h('div', { class: 'muted', style: 'margin-top:8px' });
  const sync = h('button', { type: 'button', class: 'primary', onclick: async () => {
    sync.disabled = true; note.textContent = 'Sending your products to WhatsApp…';
    const x = await crm.api('/catalog/sync', { method: 'POST' });
    sync.disabled = false;
    if (x.status !== 200) { note.textContent = x.data?.error?.message || 'Sync failed.'; return; }
    const d = x.data;
    note.textContent = `Sent ${d.sent}, unchanged ${d.unchanged}${d.removed ? `, removed ${d.removed}` : ''}${d.skipped.length ? `, skipped ${d.skipped.length} without a photo` : ''}${d.problems.length ? `, ${d.problems.length} refused by Meta` : ''}.`;
    crm.toast('Catalog updated'); setTimeout(renderCatalog, 1500);
  } }, 'Sync now');
  if (!can('product.write')) sync.setAttribute('disabled', '');
  const PROBLEM = {
    no_catalog: 'No catalog was shared when your WhatsApp number was connected. Connect with Facebook again (App Store → WhatsApp Business → setup) and allow the catalog.',
    catalog_not_reachable: 'One cannot open the catalog chosen in Facebook. Connect with Facebook again and allow the catalog.',
    catalog_not_created: 'One could not create a catalog in your Meta business. Connect with Facebook again and allow catalogs.'
  };
  // what One set up for this workspace when the number was connected
  const status = !a.connected ? h('div', { class: 'notice' }, h('b', {}, 'Connect your WhatsApp number first. '), 'App Store → WhatsApp Business → setup → Connect with Facebook. One sets up your catalog there for you.')
    : a.catalogId ? h('div', {},
        h('b', {}, `Catalog: ${a.catalogName || a.catalogId}`), ' ', h('span', { class: 'muted' }, a.made ? '(made by One in your Meta business)' : '(chosen when you connected with Facebook)'),
        h('p', { class: 'muted', style: 'margin:6px 0' }, a.commerceEnabled ? 'Shown in your WhatsApp chats, with the cart on.' : 'One could not switch on the catalog icon and cart for your number yet; they are switched on again at the next connect.'),
        h('p', { class: 'muted', style: 'margin:6px 0' }, 'If customers do not see the catalog in WhatsApp, open WhatsApp Manager → Catalog and check that this catalog is connected to your number.'))
    : h('div', { class: 'notice' }, h('b', {}, 'No catalog yet. '), PROBLEM[a.problem] || PROBLEM.no_catalog);
  const counts = c.catalogId ? h('div', {},
    h('p', { class: 'muted', style: 'margin:6px 0' }, `In the catalog: ${c.synced} · without a photo (not sent): ${c.skipped}${c.lastSyncAt ? ` · last sync ${new Date(c.lastSyncAt).toLocaleString('en-IN')}` : ''}`),
    (c.errors || []).length ? h('div', { class: 'notice' }, h('b', {}, `${c.errors.length} product(s) refused by Meta: `), c.errors.slice(0, 5).map((e) => e.message).join(' · ')) : null,
    h('p', { class: 'muted', style: 'margin:6px 0' }, 'Changes to a product (name, price, photos, on/off) are sent by themselves. Products need a photo (Products → open a product → Photos).'),
    h('div', { class: 'row' }, sync), note) : null;

  // advanced: a catalog id typed by hand (overrides the one set up with the number)
  const idIn = h('input', { value: c.manualCatalogId || '', placeholder: 'catalog id', inputmode: 'numeric', style: 'flex:1;min-width:0' });
  const save = h('button', { type: 'button', onclick: async () => {
    const v = idIn.value.trim();
    const x = await crm.api('/catalog', { method: 'PUT', body: { catalogId: v || null } });
    if (x.status !== 200) return crm.toast(x.data?.error?.message || 'Could not save', true);
    crm.toast(v ? 'Saved' : 'Using the catalog set up with your number'); renderCatalog();
  } }, 'Save');
  if (!can('integration.manage')) { idIn.setAttribute('disabled', ''); save.setAttribute('disabled', ''); }
  root.replaceChildren(
    h('h2', {}, 'WhatsApp catalog'),
    h('p', { class: 'sub' }, 'Your products, with photos, in your WhatsApp catalog. Customers browse them in WhatsApp and send a cart; it becomes an order here with their own prices, GST, stock and credit.'),
    h('div', { class: 'card' }, status, counts),
    h('details', { class: 'card', style: 'margin-top:12px' }, h('summary', {}, 'Advanced: use another catalog'),
      h('p', { class: 'muted' }, 'Only if you want a different catalog than the one set up with your WhatsApp number. Leave empty to use that one.'),
      h('div', { class: 'row' }, idIn, save)));
}

// ------------------------------------------------------------------ WhatsApp templates (P40): made here, approved by Meta, sent any time
document.head.append(h('style', {}, `.tpl{display:grid;grid-template-columns:1fr minmax(240px,340px);gap:14px}.tpl label{display:block;margin-top:10px;font-weight:600}.tpl input,.tpl textarea,.tpl select{width:100%;box-sizing:border-box}
.wa{background:#e5ddd5;border-radius:12px;padding:14px;min-height:80px}.wa .msg{background:#fff;color:#111;border-radius:8px;padding:8px 10px;white-space:pre-wrap;box-shadow:0 1px 1px rgba(0,0,0,.1)}.wa .msg b{display:block;margin-bottom:4px}.wa .foot{color:#667;font-size:.8rem;margin-top:6px}.wa .btn{background:#fff;border-radius:8px;text-align:center;color:#0a7cff;padding:7px;margin-top:4px;font-size:.9rem}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:.78rem;background:var(--soft)}.b-APPROVED{background:var(--ok-soft)}.b-REJECTED,.b-DISABLED,.b-FAILED{background:var(--bad-soft,#fde2e2)}.b-PENDING,.b-PAUSED,.b-IN_APPEAL{background:var(--warn-soft)}
.probs{color:var(--bad);font-size:.85rem;margin:8px 0 0;padding-left:18px}.tbl{width:100%;border-collapse:collapse}.tbl td,.tbl th{padding:8px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.overlay{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-start;justify-content:center;padding:24px 10px;overflow:auto;z-index:10}.dialog{background:var(--surface);border-radius:14px;padding:16px;width:min(560px,100%)}
.dialog label{display:block;margin-top:10px;font-weight:600}.dialog input,.dialog select{width:100%;box-sizing:border-box}.chips{display:flex;gap:6px;flex-wrap:wrap}
@media(max-width:800px){.tpl{grid-template-columns:1fr}.tbl .hide-m{display:none}}`));

const CAT_HELP = { UTILITY: 'UTILITY: about something the customer already has with you: an order, a bill, a payment, a delivery. No offers.', MARKETING: 'MARKETING: offers, new products, back in stock, festive wishes. Goes only to customers who have written to you.', AUTHENTICATION: 'AUTHENTICATION: one-time login codes. Meta writes the text.' };
const LANG_NAME = { en: 'English', hi: 'Hindi', en_US: 'English (US)', en_GB: 'English (UK)', mr: 'Marathi', gu: 'Gujarati', bn: 'Bengali', ta: 'Tamil', te: 'Telugu', kn: 'Kannada', ml: 'Malayalam', pa: 'Punjabi', ur: 'Urdu' };
const varsOf = (t) => [...new Set([...(t || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
let tplData = null;

/** A WhatsApp-like bubble from the text One renders (header first line if any, footer, buttons in [brackets] on the last line). */
function waBubble(text, draft) {
  const lines = String(text || '').split('\n');
  const btnLine = lines.length && /^\[.*\]$/.test(lines[lines.length - 1]) ? lines.pop() : null;
  const header = draft && draft.header && draft.header.text ? lines.shift() : null;
  const footer = draft && draft.footer ? lines.pop() : null;
  const btns = btnLine ? [...btnLine.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1].replace(/:.*$/, '')) : [];
  return h('div', { class: 'wa' }, h('div', { class: 'msg' }, header ? h('b', {}, header) : null, lines.join('\n'), footer ? h('div', { class: 'foot' }, footer) : null), ...btns.map((b) => h('div', { class: 'btn' }, b)));
}

async function renderTemplates() {
  if (!can('comms.read')) { root.replaceChildren(h('p', {}, 'You do not have access to WhatsApp.')); return; }
  root.replaceChildren(h('h2', {}, 'WhatsApp templates'), h('p', { class: 'muted' }, 'Loading…'));
  const r = await crm.api('/templates'); tplData = r.status === 200 ? r.data : null;
  if (!tplData) { root.replaceChildren(h('h2', {}, 'WhatsApp templates'), h('div', { class: 'notice' }, r.data?.error?.message || 'Could not load templates.')); return; }
  const head = [h('h2', {}, 'WhatsApp templates'), h('p', { class: 'sub' }, 'Messages approved by Meta. Only these can be sent when a customer has not written in the last 24 hours: order updates, bills with a payment link, reminders, offers.')];
  if (!tplData.connected) {
    root.replaceChildren(...head, h('div', { class: 'card empty' }, h('div', { style: 'font-size:2rem' }, '📝'), h('h3', {}, 'Connect your WhatsApp number'),
      h('p', { class: 'muted' }, 'App Store → WhatsApp Business → setup → Connect with Facebook. Your templates live in your own WhatsApp account and show up here.'))); return;
  }
  const refreshBtn = h('button', { class: 'ghost', onclick: async () => { refreshBtn.disabled = true; const x = await crm.api('/templates/refresh', { method: 'POST' }); refreshBtn.disabled = false;
    if (x.status !== 200) crm.toast(x.data?.error?.message || 'Could not refresh', true); else { crm.toast('Updated from Meta'); renderTemplates(); } } }, '↻ Refresh from Meta');
  const actions = h('div', { class: 'row', style: 'margin:0 0 12px' }, tplData.canManage ? h('button', { class: 'primary', onclick: () => crm.navigate('/templates/new') }, '+ New template') : null, refreshBtn);
  const list = tplData.data;
  const table = list.length ? h('div', { class: 'card' }, h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Template'), h('th', { class: 'hide-m' }, 'Category'), h('th', {}, 'Status'), h('th', {}, ''))),
    h('tbody', {}, ...list.map((t) => h('tr', {},
      h('td', {}, h('b', {}, t.name), h('div', { class: 'muted', style: 'font-size:.85rem' }, LANG_NAME[t.language] || t.language)),
      h('td', { class: 'hide-m' }, t.category),
      h('td', {}, h('span', { class: `badge b-${t.status}` }, t.status), h('div', { class: 'muted', style: 'font-size:.82rem' }, t.statusText),
        t.reasonText ? h('div', { class: 'err' }, t.reasonText) : null, t.detail ? h('div', { class: 'muted', style: 'font-size:.82rem' }, `Meta: ${t.detail}`) : null,
        t.quality && t.quality !== 'UNKNOWN' ? h('div', { class: 'muted', style: 'font-size:.82rem' }, `Quality: ${t.quality.toLowerCase()}`) : null),
      h('td', { style: 'white-space:nowrap' },
        t.status === 'APPROVED' && tplData.canSend ? h('button', { class: 'primary small', onclick: () => openSend({ template: t }) }, 'Send') : null, ' ',
        tplData.canManage && t.editable ? h('button', { class: 'ghost small', onclick: () => crm.navigate(`/templates/${t.id}/edit`) }, 'Edit') : null, ' ',
        tplData.canManage ? h('button', { class: 'ghost small', onclick: async () => {
          if (!confirm(`Delete "${t.name}" (${LANG_NAME[t.language] || t.language}) from your WhatsApp account? Meta may not let you use this name again for some weeks.`)) return;
          const x = await crm.api(`/templates/${t.id}`, { method: 'DELETE' }); if (x.status !== 204) return crm.toast(x.data?.error?.message || 'Could not delete', true);
          crm.toast('Deleted'); renderTemplates(); } }, 'Delete') : null))))))
    : h('div', { class: 'card empty' }, h('h3', {}, 'No templates yet'), h('p', { class: 'muted' }, 'Start with the ready-made ones below: one click sends them to Meta for approval.'));
  root.replaceChildren(...head, tplData.refreshError ? h('div', { class: 'notice' }, tplData.refreshError.message) : '', actions, table, await starterCard());
}

/** Ready-made templates in English and Hindi: tick, press one button, Meta reviews them in the subscriber's own account. */
async function starterCard() {
  if (!tplData.canManage) return '';
  const r = await crm.api('/templates/starters'); if (r.status !== 200) return '';
  const picks = new Map(); const langs = { en: true, hi: true };
  const rows = r.data.data.map((s) => {
    const box = h('input', { type: 'checkbox', style: 'width:auto' }); box.checked = s.drafts.some((d) => !d.status); picks.set(s.key, box);
    return h('div', { style: 'padding:8px 0;border-bottom:1px solid var(--line)' },
      h('label', { style: 'display:flex;gap:8px;align-items:center;font-weight:600;margin:0' }, box, s.label, h('span', { class: 'badge' }, s.category)),
      h('div', { class: 'chips', style: 'margin-top:4px' }, ...s.drafts.map((d) => h('span', { class: `badge b-${d.status || ''}` }, `${LANG_NAME[d.language]}: ${d.status ? d.status.toLowerCase() : 'not yet'}`))),
      h('details', {}, h('summary', { class: 'muted', style: 'font-size:.85rem' }, 'See the text'), ...s.drafts.map((d) => h('div', { style: 'margin-top:6px' }, h('div', { class: 'muted', style: 'font-size:.8rem' }, LANG_NAME[d.language]), waBubble(d.preview)))));
  });
  const lang = (k) => { const b = h('input', { type: 'checkbox', style: 'width:auto' }); b.checked = true; b.onchange = () => { langs[k] = b.checked; }; return h('label', { style: 'display:inline-flex;gap:6px;margin-right:14px;font-weight:400' }, b, LANG_NAME[k]); };
  const go = h('button', { class: 'primary', onclick: async () => {
    const keys = [...picks].filter(([, b]) => b.checked).map(([k]) => k); const languages = Object.keys(langs).filter((k) => langs[k]);
    if (!keys.length || !languages.length) return crm.toast('Tick at least one template and one language', true);
    go.disabled = true; go.textContent = 'Sending to Meta…';
    const x = await crm.api('/templates/starters', { method: 'POST', body: { keys, languages } });
    go.disabled = false; go.textContent = 'Submit to Meta for approval';
    if (x.status !== 200) return crm.toast(x.data?.error?.message || 'Could not submit', true);
    const failed = x.data.results.filter((y) => y.status === 'FAILED');
    crm.toast(failed.length ? `${failed.length} not accepted: ${failed[0].error}` : 'Sent to Meta. Approval usually takes a few minutes to a few hours; this page shows it.', !!failed.length);
    renderTemplates();
  } }, 'Submit to Meta for approval');
  return h('div', { class: 'card', style: 'margin-top:14px' }, h('h3', { style: 'margin-top:0' }, 'Ready-made templates (English + Hindi)'),
    h('p', { class: 'muted' }, 'Written to pass Meta\'s review: order confirmed, dispatched, invoice with UPI payment link, payment reminder, payment received, back in stock, new product. When you send one, One fills in the customer, order, amount and payment link.'),
    ...rows, h('div', { style: 'margin-top:10px' }, lang('en'), lang('hi')), h('p', {}, go));
}

/** New or edit: Meta's rules checked as you type, with a WhatsApp-like preview. */
async function renderTemplateForm(id) {
  if (!tplData) { const r = await crm.api('/templates'); tplData = r.status === 200 ? r.data : null; }
  if (!tplData || !tplData.canManage) { root.replaceChildren(h('p', {}, 'Only people who manage integrations can make templates.')); return; }
  const ex = id ? tplData.data.find((t) => t.id === id) : null;
  if (id && !ex) { crm.navigate('/templates'); return; }
  const d = ex ? JSON.parse(JSON.stringify(ex.draft)) : { name: '', language: 'en', category: 'UTILITY', header: null, body: { text: '', examples: [] }, footer: '', buttons: [], auth: null };
  if (!d.auth) d.auth = { securityNote: true, expiryMinutes: 10 };
  const fields = { ...(ex ? ex.fields : {}) };
  const sel = (opts, v, on) => { const s = h('select', { onchange: (e) => on(e.target.value) }, ...opts.map(([k, l]) => h('option', { value: k }, l))); s.value = v; return s; };
  const inp = (v, on, a = {}) => h('input', { value: v ?? '', oninput: (e) => on(e.target.value), ...a });
  const preview = h('div'); const probs = h('ul', { class: 'probs' }); const varsBox = h('div'); const btnBox = h('div'); const nonAuth = h('div'); const authBox = h('div');
  let timer = null;
  const payload = () => ({ ...d, footer: d.footer || null, auth: d.category === 'AUTHENTICATION' ? d.auth : null });
  const check = () => { clearTimeout(timer); timer = setTimeout(async () => {
    const x = await crm.api('/templates/check', { method: 'POST', body: payload() });
    if (x.status !== 200) return;
    probs.replaceChildren(...x.data.problems.map((p) => h('li', {}, p.message)));
    preview.replaceChildren(waBubble(x.data.preview, d));
  }, 300); };
  const drawVars = () => {
    const vs = varsOf(d.body.text);
    d.body.examples = vs.map((n) => d.body.examples[n - 1] || '');
    varsBox.replaceChildren(...(vs.length ? [h('p', { class: 'muted', style: 'margin:8px 0 0;font-size:.85rem' }, 'For each variable: an example for Meta\'s review, and what One fills in when you send.')] : []),
      ...vs.map((n) => h('div', { class: 'row', style: 'margin-top:6px;align-items:center;flex-wrap:wrap' }, h('b', { style: 'min-width:44px' }, `{{${n}}}`),
        inp(d.body.examples[n - 1], (v) => { d.body.examples[n - 1] = v; check(); }, { placeholder: 'example, e.g. Sharma Stores' }),
        sel([['', 'I type it when sending'], ...tplData.fields], fields[`body.${n}`] || '', (v) => { if (v) fields[`body.${n}`] = v; else delete fields[`body.${n}`]; }))));
  };
  const drawButtons = () => {
    btnBox.replaceChildren(...d.buttons.map((b, i) => h('div', { class: 'card', style: 'margin-top:6px;padding:8px' },
      h('div', { class: 'row', style: 'margin:0;align-items:center' }, h('b', {}, b.type === 'QUICK_REPLY' ? 'Quick reply' : b.type === 'URL' ? 'Website' : 'Call'),
        inp(b.text, (v) => { b.text = v; check(); }, { placeholder: 'button text (max 25)', maxlength: '25' }),
        h('button', { class: 'ghost small', type: 'button', onclick: () => { d.buttons.splice(i, 1); drawButtons(); check(); } }, '✕')),
      b.type === 'URL' ? h('div', { class: 'row' }, inp(b.url, (v) => { b.url = v; check(); }, { placeholder: 'https://… (may end with {{1}})' }), inp(b.example, (v) => { b.example = v; check(); }, { placeholder: 'example for {{1}}' })) : null,
      b.type === 'PHONE_NUMBER' ? h('div', { class: 'row' }, inp(b.phone, (v) => { b.phone = v; check(); }, { placeholder: '+919810012345' })) : null)),
      h('div', { class: 'row', style: 'flex-wrap:wrap' }, ...[['QUICK_REPLY', '+ Quick reply'], ['URL', '+ Website button'], ['PHONE_NUMBER', '+ Call button']].map(([t, l]) =>
        h('button', { class: 'ghost small', type: 'button', onclick: () => { d.buttons.push(t === 'URL' ? { type: t, text: '', url: 'https://' } : t === 'PHONE_NUMBER' ? { type: t, text: 'Call us', phone: '' } : { type: t, text: '' }); drawButtons(); check(); } }, l))));
  };
  const catHelp = h('p', { class: 'muted', style: 'margin:4px 0 0;font-size:.85rem' });
  const showCat = () => { catHelp.textContent = CAT_HELP[d.category]; nonAuth.style.display = d.category === 'AUTHENTICATION' ? 'none' : ''; authBox.style.display = d.category === 'AUTHENTICATION' ? '' : 'none'; };
  const body = h('textarea', { rows: '6', maxlength: '1024', placeholder: 'Hello {{1}}, your order {{2}} is ready…', oninput: (e) => { d.body.text = e.target.value; drawVars(); check(); } }); body.value = d.body.text;
  const addVar = h('button', { class: 'ghost small', type: 'button', onclick: () => { const n = varsOf(d.body.text).length + 1; d.body.text += `{{${n}}}`; body.value = d.body.text; drawVars(); check(); } }, '+ Add variable');
  const sec = h('input', { type: 'checkbox', style: 'width:auto', onchange: (e) => { d.auth.securityNote = e.target.checked; check(); } }); sec.checked = !!d.auth.securityNote;
  authBox.append(h('label', { style: 'font-weight:400;display:flex;gap:8px;align-items:center' }, sec, 'Add "For your security, do not share this code."'),
    h('label', {}, 'Code expires after (minutes)'), inp(d.auth.expiryMinutes, (v) => { d.auth.expiryMinutes = v ? Number(v) : null; check(); }, { inputmode: 'numeric' }));
  nonAuth.append(
    h('label', {}, 'Header (optional, one line)'), inp(d.header?.text, (v) => { d.header = v ? { text: v, example: d.header?.example } : null; check(); }, { maxlength: '60', placeholder: 'e.g. Order update' }),
    h('div', { class: 'muted', style: 'font-size:.82rem' }, 'It may hold one {{1}}; then give an example:'), inp(d.header?.example, (v) => { if (d.header) d.header.example = v; check(); }, { placeholder: 'example for {{1}} in the header' }),
    h('label', {}, 'Message'), body, h('div', { class: 'row' }, addVar, h('span', { class: 'muted', style: 'font-size:.82rem' }, 'Bold: *text* · italic: _text_')), varsBox,
    h('label', {}, 'Footer (optional)'), inp(d.footer, (v) => { d.footer = v; check(); }, { maxlength: '60', placeholder: 'e.g. Reply STOP to unsubscribe' }),
    h('label', {}, 'Buttons (optional)'), btnBox);
  const save = h('button', { class: 'primary', onclick: async () => {
    save.disabled = true;
    const x = ex ? await crm.api(`/templates/${ex.id}`, { method: 'PUT', body: { draft: payload(), fields } }) : await crm.api('/templates', { method: 'POST', body: { draft: payload(), fields } });
    save.disabled = false;
    if (x.status !== 200 && x.status !== 201) {
      const ps = x.data?.error?.details?.problems; if (ps) probs.replaceChildren(...ps.map((p) => h('li', {}, p.message)));
      return crm.toast(x.data?.error?.message || 'Could not save', true);
    }
    crm.toast('Sent to Meta for review. Approval usually takes minutes to a few hours.'); tplData = null; crm.navigate('/templates');
  } }, ex ? 'Save and send for review again' : 'Submit to Meta for approval');
  root.replaceChildren(h('h2', {}, ex ? `Edit ${ex.name} (${LANG_NAME[ex.language] || ex.language})` : 'New template'),
    h('p', { class: 'sub' }, ex ? 'Meta reviews the template again after a change. The name and language cannot change.' : 'Meta reviews every template before it can be sent (usually minutes, at most a day).'),
    h('div', { class: 'tpl' },
      h('div', { class: 'card' },
        h('label', {}, 'Name'), inp(d.name, (v) => { d.name = v.toLowerCase().replace(/[^a-z0-9_]/g, '_'); check(); }, { placeholder: 'order_update', disabled: !!ex }),
        h('div', { class: 'muted', style: 'font-size:.82rem' }, 'Small letters, numbers and _ only; customers do not see it.'),
        h('label', {}, 'Language'), ex ? h('div', {}, LANG_NAME[d.language] || d.language) : sel(tplData.languages, d.language, (v) => { d.language = v; check(); }),
        h('label', {}, 'Category'), sel([['UTILITY', 'Utility (orders, bills, payments)'], ['MARKETING', 'Marketing (offers, new products)'], ['AUTHENTICATION', 'Authentication (one-time codes)']], d.category, (v) => { d.category = v; showCat(); check(); }), catHelp,
        nonAuth, authBox, probs,
        h('div', { class: 'row' }, h('button', { class: 'ghost', type: 'button', onclick: () => crm.navigate('/templates') }, 'Cancel'), save)),
      h('div', {}, h('b', {}, 'Preview'), h('p', { class: 'muted', style: 'margin:4px 0 8px;font-size:.85rem' }, 'With your examples, as the customer will see it.'), preview)));
  drawVars(); drawButtons(); showCat(); check();
}

/** Send an approved template to a customer: One fills in the values, you check the preview; it goes even after 24 hours. */
async function openSend({ template = null, customer = null, orderId = '', invoiceId = '' } = {}) {
  const ov = h('div', { class: 'overlay', onclick: (e) => { if (e.target === ov) ov.remove(); } }); const dlg = h('div', { class: 'dialog', role: 'dialog' }); ov.append(dlg); document.body.append(ov);
  const close = () => ov.remove();
  if (!tplData) { const r = await crm.api('/templates'); tplData = r.status === 200 ? r.data : { data: [], fields: [] }; }
  const approved = tplData.data.filter((t) => t.status === 'APPROVED');
  const st = { template, customer, orderId, invoiceId, productId: '', values: {}, prep: null };
  let ctxData = null;
  const sendBody = () => ({ customerId: st.customer.id, ...(st.orderId ? { orderId: st.orderId } : {}), ...(st.invoiceId ? { invoiceId: st.invoiceId } : {}), ...(st.productId ? { productId: st.productId } : {}), values: st.values });
  const prepare = async () => {
    if (!st.template || !st.customer) return draw();
    const x = await crm.api(`/templates/${st.template.id}/prepare`, { method: 'POST', body: sendBody() });
    if (x.status !== 200) { crm.toast(x.data?.error?.message || 'Could not prepare', true); return; }
    st.prep = x.data; draw();
  };
  const draw = async () => {
    const parts = [h('h3', { style: 'margin-top:0' }, 'Send a WhatsApp template')];
    if (!approved.length) parts.push(h('div', { class: 'notice' }, 'No approved template yet. Make one on the WhatsApp templates page (the ready-made ones take one click).'));
    const tSel = h('select', { onchange: (e) => { st.template = approved.find((t) => t.id === e.target.value) || null; st.values = {}; st.prep = null; prepare(); } },
      h('option', { value: '' }, 'Choose…'), ...approved.map((t) => h('option', { value: t.id }, `${t.name} · ${LANG_NAME[t.language] || t.language}`)));
    tSel.value = st.template ? st.template.id : '';
    parts.push(h('label', {}, 'Template'), tSel);
    if (st.customer) parts.push(h('label', {}, 'To'), h('div', {}, h('b', {}, st.customer.name), ' ', h('span', { class: 'muted' }, st.prep?.customer?.whatsapp || st.customer.whatsapp || '')));
    else {
      const q = h('input', { placeholder: 'Search a customer by name or code' }); const res = h('div');
      let t2 = null;
      q.oninput = () => { clearTimeout(t2); t2 = setTimeout(async () => { const x = await crm.api(`/templates/customers?q=${encodeURIComponent(q.value)}`); if (x.status !== 200) return;
        res.replaceChildren(...x.data.data.map((c) => h('div', { class: 'conv', onclick: () => { st.customer = c; ctxData = null; prepare(); } }, h('b', {}, c.name), h('span', { class: 'muted' }, ` ${c.whatsapp || 'no WhatsApp number'}`)))); }, 250); };
      parts.push(h('label', {}, 'To'), q, res); q.oninput();
    }
    if (st.template && st.customer && st.prep) {
      const used = new Set(Object.values(st.prep.template.fields || {}).map((f) => f.split('.')[0]));
      if (['order', 'invoice', 'pay', 'product'].some((k) => used.has(k)) && !ctxData) { const x = await crm.api(`/templates/context/${st.customer.id}`); ctxData = x.status === 200 ? x.data : { orders: [], invoices: [], products: [] }; }
      const pick = (label, list, key, first) => { const s = h('select', { onchange: (e) => { st[key] = e.target.value; st.values = {}; prepare(); } }, h('option', { value: '' }, first), ...list.map((o) => h('option', { value: o.id }, o.label))); s.value = st[key]; return [h('label', {}, label), s]; };
      if (used.has('order')) parts.push(...pick('Order', ctxData.orders, 'orderId', 'Latest order'));
      if (used.has('invoice') || used.has('pay')) parts.push(...pick('Invoice', ctxData.invoices, 'invoiceId', 'Latest unpaid invoice'));
      if (used.has('product')) parts.push(...pick('Product', ctxData.products, 'productId', 'Choose a product'));
      for (const s of st.prep.slots) parts.push(h('label', {}, `${s.label}${s.field ? ` · ${(tplData.fields.find((f) => f[0] === s.field) || [])[1] || s.field}` : ''}`),
        h('input', { value: s.value, oninput: (e) => { st.values[s.key] = e.target.value; }, onchange: () => prepare() }));
      parts.push(h('label', {}, 'Preview'), waBubble(st.prep.preview, st.prep.template.draft));
      if (st.prep.consent === 'opted_out') parts.push(h('div', { class: 'notice' }, 'This customer wrote STOP: no WhatsApp messages to them.'));
      else if (st.template.category === 'MARKETING' && st.prep.consent !== 'opted_in') parts.push(h('div', { class: 'notice' }, 'Offers go only to customers who have written to you on WhatsApp. Use a UTILITY template for this customer.'));
      if (st.prep.missing.length) parts.push(h('div', { class: 'err' }, `Fill in: ${st.prep.missing.join(', ')}`));
    }
    const send = h('button', { class: 'primary', disabled: !(st.template && st.customer && st.prep), onclick: async () => {
      send.disabled = true;
      const x = await crm.api(`/templates/${st.template.id}/send`, { method: 'POST', body: sendBody() });
      send.disabled = false;
      if (x.status !== 202) return crm.toast(x.data?.error?.message || 'Could not send', true);
      if (x.data.status === 'failed') crm.toast(why(x.data.error), true); else crm.toast('Sent');
      close(); crm.navigate(`/c/${x.data.conversationId}`);
    } }, 'Send');
    parts.push(h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { class: 'ghost', type: 'button', onclick: close }, 'Cancel'), send));
    dlg.replaceChildren(...parts);
  };
  if (st.template && st.customer) await prepare(); else await draw();
}

render();
