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
const WHY = { outside_24h_window_template_required: 'Not sent: more than 24 hours since the customer wrote (WhatsApp rules).', customer_opted_out: 'Not sent: the customer asked to stop messages.', connection_disconnected: 'Not sent: WhatsApp is disconnected.' };

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:#5b6475;margin:0 0 16px}.muted{color:#5b6475}.card{background:#fff;border:1px solid #e6e9f0;border-radius:12px;padding:12px}
.chat{display:grid;grid-template-columns:minmax(200px,280px) 1fr;gap:12px;min-height:70vh}.conv{padding:9px 10px;border-radius:9px;cursor:pointer}.conv:hover{background:#f5f7fb}.conv.on{background:#e5eeff}
.bubbles{flex:1;overflow:auto;display:flex;flex-direction:column;gap:6px;max-height:60vh;padding:4px}.bubble{max-width:75%;padding:8px 11px;border-radius:12px;background:#f1f3f8;white-space:pre-wrap}
.bubble.out{align-self:flex-end;background:#dcf5e3}.err{color:#b11;font-size:.8rem}.notice{background:#fff3d6;border-radius:10px;padding:10px 14px;margin-top:10px}.empty{text-align:center;padding:36px 16px}
.row{display:flex;gap:8px;margin-top:10px}@media(max-width:700px){.chat{grid-template-columns:1fr}}`));

let convs = null; let cur = null; let msgs = []; let status = null;
const listEl = h('div', { class: 'card' }); const paneEl = h('div', { class: 'card', style: 'display:flex;flex-direction:column' });

async function loadList() {
  const r = await crm.api('/conversations?limit=100');
  if (r.status !== 200) { crm.toast(r.data?.error?.message || 'Could not load chats', true); convs = convs || []; return; }
  convs = r.data.data;
  if (cur) cur = convs.find((c) => c.id === cur.id) || cur;
}
async function loadMsgs() { if (!cur) return; const r = await crm.api(`/conversations/${cur.id}/messages`); if (r.status === 200) msgs = r.data.data; }

function drawList() {
  listEl.replaceChildren(...convs.map((c) => h('div', { class: `conv ${cur && cur.id === c.id ? 'on' : ''}`, onclick: async () => { cur = c; msgs = []; drawPane(); await loadMsgs(); drawPane(); drawList(); } },
    h('b', {}, c.business_name || c.contact_address), h('div', { class: 'muted', style: 'font-size:.85rem' }, c.business_name ? c.contact_address : 'Not a customer yet'))));
}
function drawPane() {
  if (!cur) { paneEl.replaceChildren(h('p', { class: 'muted' }, 'Choose a chat on the left.')); return; }
  const input = h('input', { style: 'flex:1', placeholder: 'Type a reply…', maxlength: '1000', 'aria-label': 'Reply' });
  const btn = h('button', { class: 'primary' }, 'Send');
  const form = h('form', { class: 'row', onsubmit: async (e) => {
    e.preventDefault(); const text = input.value.trim(); if (!text) return; btn.disabled = true;
    const r = await crm.api(`/conversations/${cur.id}/messages`, { method: 'POST', body: { text } });
    btn.disabled = false;
    if (r.status !== 202) { crm.toast(r.data?.error?.message || 'Could not send', true); return; }
    input.value = ''; await loadMsgs(); drawPane();
  } }, input, btn);
  const bubbles = h('div', { class: 'bubbles' }, msgs.map((m) => h('div', { class: `bubble ${m.direction}` }, m.body || '',
    h('div', { class: 'muted', style: 'font-size:.75rem' }, time(m.created_at), m.direction === 'out' ? ` · ${m.status}` : ''),
    m.error ? h('div', { class: 'err' }, WHY[m.error] || 'Could not be sent') : null)));
  paneEl.replaceChildren(h('b', { style: 'margin-bottom:8px' }, cur.business_name || cur.contact_address), bubbles,
    !can('comms.send') ? null : cur.window_open ? form : h('div', { class: 'notice' }, 'The customer has not written in the last 24 hours, so WhatsApp does not allow a free-form reply yet.'));
  bubbles.scrollTop = bubbles.scrollHeight;
}

async function render() {
  if (!can('comms.read')) { root.replaceChildren(h('p', {}, 'You do not have access to chats.')); return; }
  const st = await crm.api('/status'); status = st.status === 200 ? st.data : null;
  await loadList();
  const head = [h('h2', {}, 'WhatsApp chats'), h('p', { class: 'sub' }, 'Customers who message your business number.')];
  if (status && !status.connected) {
    root.replaceChildren(...head, h('div', { class: 'card empty' }, h('div', { style: 'font-size:2rem' }, '💬'), h('h3', {}, 'Connect your WhatsApp number'),
      h('p', { class: 'muted' }, 'Open the App Store, find WhatsApp Business and press “Finish setup”. Chats appear here once your number is connected.')));
    return;
  }
  if (!convs.length) {
    root.replaceChildren(...head, h('div', { class: 'card empty' }, h('div', { style: 'font-size:2rem' }, '💬'), h('h3', {}, 'No chats yet'),
      h('p', { class: 'muted' }, 'When a customer messages your WhatsApp Business number, the conversation shows up here and you can reply.')));
    return;
  }
  drawList(); drawPane();
  root.replaceChildren(...head, h('div', { class: 'chat' }, listEl, paneEl));
}
setInterval(async () => { if (!convs || !convs.length) return; await loadList(); drawList(); }, 15000);
setInterval(async () => { if (!cur) return; await loadMsgs(); drawPane(); }, 8000);
crm.onPath(() => render());
render();
