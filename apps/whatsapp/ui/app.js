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
 outside_24h_window_template_required: 'Not sent: more than 24 hours since the customer wrote (WhatsApp rules).', customer_opted_out: 'Not sent: the customer asked to stop messages.', connection_disconnected: 'Not sent: WhatsApp is disconnected.' };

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
    h('b', {}, isNew(c) ? '🟢 ' : '', c.business_name || c.contact_address), h('div', { class: 'muted', style: 'font-size:.85rem' }, c.business_name ? c.contact_address : 'Not a customer yet'))));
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
  paneEl.replaceChildren(back, h('b', { style: 'margin-bottom:8px' }, cur.business_name || cur.contact_address), bubbles,
    !can('comms.send') ? null : cur.window_open ? form : h('div', { class: 'notice' }, 'The customer has not written in the last 24 hours, so WhatsApp does not allow a free-form reply yet.'));
  drawBubbles(true);
}

async function render(path) {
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
  if (!visible() || !can('comms.read')) return;
  const before = convs ? convs.length : 0;
  await loadList();
  if (!drawn) { if (convs.length && (before === 0 || !drawn)) render(); return; }
  drawList();
}, 5000);
setInterval(async () => {
  if (!visible() || !cur || !drawn) return;
  if (await loadMsgs()) { seen.set(cur.id, cur.last_message_at); drawBubbles(false); }
}, 3000);
crm.onPath((p) => { if (drawn && cur && idOf(p) === cur.id) return; if (drawn && !idOf(p)) { cur = null; mark(); drawList(); drawPane(); return; } render(p); });   // our own navigate() comes back here: nothing to do
render();
