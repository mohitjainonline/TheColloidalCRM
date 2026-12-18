// Marketing app UI (N5 + N6 marketing agent). Runs in the shell's sandboxed frame; everything goes through window.crm
// (contract in apps/web/lib/appFrame.ts) and reaches only this app's routes. Pages: campaigns (list), one campaign
// (report, people), the new-campaign wizard (segment → channel → text → preview → send), segments, festival calendar,
// settings.
const root = document.getElementById('app');
const ctx = await crm.ready;
const perms = new Set(ctx.perms || []);
const can = (p) => perms.has('*') || perms.has(p);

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
const dateOnly = (v) => (v ? new Date(`${v}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '');
const money = (v) => `₹${Number(v || 0).toLocaleString('en-IN')}`;
const STATUS = { draft: ['Draft', '#6b7280'], pending_approval: ['Waiting for approval', '#d97706'], scheduled: ['Scheduled', '#2563eb'], sending: ['Sending', '#7c3aed'], sent: ['Sent', '#16a34a'], cancelled: ['Cancelled', '#9ca3af'], rejected: ['Not approved', '#dc2626'] };
const OPS_TEXT = { eq: 'is', ne: 'is not', gt: 'more than', gte: 'at least', lt: 'less than', lte: 'at most', contains: 'contains', in: 'is any of', set: 'is set', not_set: 'is not set' };
const OPS_FOR = { number: ['gte', 'lte', 'gt', 'lt', 'eq'], days: ['gte', 'lte', 'gt', 'lt'], text: ['contains', 'eq', 'set', 'not_set'], choice: ['in', 'eq', 'ne', 'set', 'not_set'], multi: ['in', 'not_set', 'set'], bool: ['eq'] };

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 14px}.muted{color:var(--muted)}.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:10px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}.right{margin-left:auto}.badge{display:inline-block;padding:2px 8px;border-radius:9px;font-size:.78rem;color:#fff;white-space:nowrap}
.notice{background:var(--warn-soft);border-radius:10px;padding:10px 14px;margin:8px 0}.ok{background:var(--ok-soft,#dcfce7);border-radius:10px;padding:10px 14px;margin:8px 0}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line);vertical-align:top}tr.click{cursor:pointer}tr.click:hover{background:var(--soft)}
.form label{display:block;margin-top:10px;font-weight:600;font-size:.9rem}.form input,.form select,.form textarea{width:100%;box-sizing:border-box}.form input[type=checkbox],.form input[type=radio]{width:auto;margin-right:6px}
textarea{font:inherit;min-height:90px}.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px}.stat{border:1px solid var(--line);border-radius:10px;padding:10px;background:var(--surface)}.stat b{font-size:1.3rem;display:block}
.rule{display:grid;grid-template-columns:1.4fr 1fr 1.4fr auto;gap:6px;align-items:center;margin:6px 0}.rule select,.rule input{width:100%;box-sizing:border-box}
.steps{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 12px}.steps span{padding:4px 10px;border-radius:14px;background:var(--soft);font-size:.82rem}.steps span.on{background:var(--accent-soft);font-weight:600}
.bub{max-width:420px;padding:8px 11px;border-radius:12px;background:var(--ok-soft,#dcfce7);white-space:pre-wrap;margin:4px 0}.mail{border:1px solid var(--line);border-radius:10px;padding:10px;white-space:pre-wrap;margin:4px 0}
.overlay{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-start;justify-content:center;padding:20px 8px;overflow:auto;z-index:10}.dialog{background:var(--surface);border-radius:14px;padding:16px;width:min(680px,100%)}
.ev{display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-bottom:1px solid var(--line)}.ev .d{min-width:120px;font-weight:600}.tabs button.on{background:var(--accent-soft)}
@media(max-width:760px){.rule{grid-template-columns:1fr 1fr}.rule button{grid-column:span 2}.hide-sm{display:none}th,td{padding:6px 4px}.ev{flex-direction:column;gap:2px}}`));

let meta = null;
const loadMeta = async () => { meta = await api('/meta'); return meta; };
const statusBadge = (s) => { const [t, c] = STATUS[s] || [s, '#888']; return h('span', { class: 'badge', style: `background:${c}` }, t); };
function dialog(title, body, onOk, okLabel = 'Save') {
  const ov = h('div', { class: 'overlay', onclick: (e) => { if (e.target === ov) ov.remove(); } });
  const ok = h('button', { class: 'primary', onclick: safe(async () => { ok.disabled = true; try { if ((await onOk()) !== false) ov.remove(); } finally { ok.disabled = false; } }) }, okLabel);
  ov.append(h('div', { class: 'dialog', role: 'dialog' }, h('h3', { style: 'margin-top:0' }, title), body, h('div', { class: 'row' }, h('button', { onclick: () => ov.remove() }, 'Close'), onOk ? ok : null)));
  document.body.append(ov);
  return ov;
}
const nav = (p) => { crm.navigate(p); render(p); };
const tabs = (on) => h('div', { class: 'row tabs' },
  h('button', { class: on === 'c' ? 'on' : '', onclick: () => nav('/') }, '📣 Campaigns'), h('button', { class: on === 's' ? 'on' : '', onclick: () => nav('/segments') }, '🎯 Segments'),
  h('button', { class: on === 'k' ? 'on' : '', onclick: () => nav('/calendar') }, '🗓️ Festival calendar'), meta.me.canManage ? h('button', { class: on === 'x' ? 'on' : '', onclick: () => nav('/settings') }, '⚙️ Settings') : null,
  meta.me.canSend ? h('button', { class: 'primary right', onclick: () => nav('/new') }, '+ New campaign') : null);

// ------------------------------------------------------------ routing
async function render(path) {
  const p = path ?? ctx.path ?? '/';
  if (!can('marketing.read')) { root.replaceChildren(h('p', {}, 'You do not have access to Marketing. Ask your owner (Settings → Roles).')); return; }
  await loadMeta();
  const c = /^\/c\/([0-9a-f-]{36})$/i.exec(p);
  if (c) return renderCampaign(c[1]);
  if (p === '/new') return renderWizard();
  if (p === '/segments') return renderSegments();
  if (p === '/calendar') return renderCalendar();
  if (p === '/settings') return renderSettings();
  return renderCampaigns();
}
crm.onPath((p) => render(p));

const setupNotes = () => [
  !meta.channels.whatsapp && !meta.channels.email ? h('div', { class: 'notice' }, 'Connect where campaigns go out: WhatsApp Business (approved templates) or the Email app (your business mailbox). App Store → add and connect.') : null,
  meta.channels.whatsapp && !meta.templates.length ? h('div', { class: 'notice' }, 'No approved WhatsApp template yet. Make one in WhatsApp templates, or write one with the AI in a new campaign.') : null
];

// ------------------------------------------------------------ campaigns
async function renderCampaigns() {
  const list = (await api('/campaigns')).data;
  root.replaceChildren(h('h2', {}, 'Marketing'), h('p', { class: 'sub' }, 'Send WhatsApp templates or emails to the right customers and leads, and see what came of it.'), tabs('c'), ...setupNotes(),
    list.length ? h('div', { class: 'card' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Campaign'), h('th', { class: 'hide-sm' }, 'To'), h('th', {}, 'Status'), h('th', { class: 'hide-sm' }, 'When'))),
      h('tbody', {}, list.map((c) => h('tr', { class: 'click', onclick: () => nav(`/c/${c.id}`) },
        h('td', {}, h('b', {}, c.name), h('div', { class: 'muted' }, `${c.channel === 'whatsapp' ? '💬 WhatsApp' : '✉️ Email'} · ${c.source === 'leads' ? 'leads' : 'customers'}${c.variantB ? ' · A/B' : ''}`)),
        h('td', { class: 'hide-sm' }, c.recipients ? `${c.recipients} people` : '—'), h('td', {}, statusBadge(c.status)), h('td', { class: 'hide-sm' }, day(c.sentAt || c.scheduledAt || c.createdAt)))))))
      : h('div', { class: 'card' }, h('p', {}, 'No campaigns yet.'), meta.me.canSend ? h('button', { class: 'primary', onclick: () => nav('/new') }, 'Make the first campaign') : null,
        h('p', { class: 'muted' }, 'Ideas: dealers who have not ordered for 60 days; everyone who bought paint, before Diwali; leads that are "Interested" but quiet for a week.')));
}

async function renderCampaign(id) {
  const r = await api(`/campaigns/${id}/report`);
  const c = r.campaign; const s = r.status;
  const stat = (label, v, sub) => h('div', { class: 'stat' }, h('b', {}, v), label, sub ? h('div', { class: 'muted' }, sub) : null);
  const people = h('div');
  const showPeople = safe(async (status) => {
    const p = await api(`/campaigns/${id}/recipients${status ? `?status=${status}` : ''}`);
    people.replaceChildren(h('div', { class: 'row' }, ['', 'sent', 'read', 'replied', 'skipped', 'failed', 'unsubscribed'].map((k) => h('button', { class: status === k || (!status && !k) ? 'on' : '', onclick: () => showPeople(k) }, k || 'All'))),
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Status'), h('th', { class: 'hide-sm' }, 'Note'))),
        h('tbody', {}, p.data.map((x) => h('tr', {}, h('td', {}, x.name, h('div', { class: 'muted' }, `${x.address || ''}${c.variantB ? ` · ${x.variant}` : ''}`)), h('td', {}, x.repliedAt ? '💬 replied' : x.status), h('td', { class: 'hide-sm' }, x.reply ? `“${x.reply}”` : x.reason || ''))))),
      p.total > p.data.length ? h('p', { class: 'muted' }, `Showing ${p.data.length} of ${p.total}.`) : null);
  });
  const actions = h('div', { class: 'row' },
    c.status === 'draft' && meta.me.canSend ? h('button', { class: 'primary', onclick: safe(async () => {
      const pv = await api(`/campaigns/${id}/preview`, { method: 'POST' });
      dialog('Check before sending', h('div', {}, h('p', {}, `${pv.reachable} of ${pv.count} people can be reached${pv.noAddress ? ` (${pv.noAddress} without ${c.channel === 'whatsapp' ? 'a WhatsApp number' : 'an email'})` : ''}${pv.unsubscribed ? `, ${pv.unsubscribed} unsubscribed` : ''}.`),
        ...pv.sample.slice(0, 5).map((x) => c.channel === 'email' ? h('div', { class: 'mail' }, h('b', {}, `${x.name} · ${x.subject}`), '\n', x.text) : h('div', {}, h('b', {}, `${x.name} (${x.to})`), h('div', { class: 'muted' }, Object.entries(x.values).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'Blanks filled from the CRM')))),
      async () => { const out = await api(`/campaigns/${id}/submit`, { method: 'POST' }); crm.toast(out.approvalNeeded ? `Sent for approval (${out.recipients} people)` : `Scheduled for ${out.recipients} people`); renderCampaign(id); }, c.scheduledAt ? 'Schedule' : 'Send');
    }) }, '▶ Check and send') : null,
    c.status === 'pending_approval' && meta.me.canManage ? h('button', { class: 'primary', onclick: safe(async () => { await api(`/campaigns/${id}/approve`, { method: 'POST' }); crm.toast('Approved'); renderCampaign(id); }) }, '✓ Approve') : null,
    c.status === 'pending_approval' && meta.me.canManage ? h('button', { onclick: () => { const t = h('input', { placeholder: 'Why not?' }); dialog('Not approve', t, async () => { await api(`/campaigns/${id}/reject`, { method: 'POST', body: { reason: t.value } }); renderCampaign(id); }, 'Not approve'); } }, '✗ Not approve') : null,
    ['draft', 'pending_approval', 'scheduled', 'sending'].includes(c.status) && meta.me.canSend ? h('button', { onclick: safe(async () => { if (!confirm('Cancel this campaign? Messages not sent yet will not go.')) return; await api(`/campaigns/${id}/cancel`, { method: 'POST' }); renderCampaign(id); }) }, 'Cancel campaign') : null,
    s.replied && meta.me.canAi ? h('button', { onclick: safe(async () => { const a = await api('/ai', { method: 'POST', body: { task: 'replies', campaignId: id } }); dialog('What people wrote back (AI)', h('div', {}, h('p', { style: 'white-space:pre-wrap' }, a.summary), a.followUps?.length ? h('ul', {}, a.followUps.map((f) => h('li', {}, f))) : null), null); }) }, '✨ Summarise replies') : null);
  root.replaceChildren(h('p', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); nav('/'); } }, '← Campaigns')),
    h('h2', {}, c.name, ' ', statusBadge(c.status)),
    h('p', { class: 'sub' }, `${c.channel === 'whatsapp' ? `💬 WhatsApp · template ${c.template?.name || ''}` : `✉️ Email · “${c.subject || ''}”`} · ${c.source === 'leads' ? 'leads' : 'customers'}${c.offerCode ? ` · offer ${c.offerCode}` : ''}${c.scheduledAt ? ` · planned ${day(c.scheduledAt)}` : ''}`),
    c.status === 'pending_approval' ? h('div', { class: 'notice' }, 'This campaign waits for the owner / admin to approve it (Marketing → Settings sets the limit).') : null,
    c.rejectReason ? h('div', { class: 'notice' }, `Not approved: ${c.rejectReason}`) : null,
    actions,
    c.status !== 'draft' ? h('div', { class: 'stats' }, stat('people', s.total), stat('sent', s.sent), c.channel === 'whatsapp' ? stat('delivered', s.delivered) : null, c.channel === 'whatsapp' ? stat('read', s.read) : null,
      stat('replied', s.replied), stat('skipped', s.skipped, 'STOP, no number, no consent…'), stat('failed', s.failed), c.channel === 'email' ? stat('unsubscribed', s.unsubscribed) : null) : null,
    r.orders ? h('div', { class: 'card' }, h('b', {}, `Orders in the ${r.orders.days} days after it went out`), h('div', { class: 'stats' }, stat('customers ordered', r.orders.buyers, `${r.orders.conversion}% of those reached`), stat('orders', r.orders.orders), stat('amount', money(r.orders.revenue))),
      c.variantB ? h('p', { class: 'muted' }, Object.entries(r.orders.variants).map(([v, x]) => `${v}: ${x.buyers} ordered (${x.conversion}%), ${money(x.revenue)}`).join(' · ')) : null) : null,
    r.leads ? h('div', { class: 'card' }, h('b', {}, `Leads in the ${r.leads.days} days after it went out`), h('div', { class: 'stats' }, stat('won', r.leads.won, `${r.leads.conversion}%`), stat('won value', money(r.leads.value)), stat('moved forward', r.leads.movedForward)),
      c.variantB ? h('p', { class: 'muted' }, Object.entries(r.leads.variants).map(([v, x]) => `${v}: ${x.won} won (${x.conversion}%)`).join(' · ')) : null) : null,
    c.variantB && r.variants ? h('p', { class: 'muted' }, `A/B — ${Object.entries(r.variants).map(([v, x]) => `${v}: ${x.sent} sent, ${x.read ?? 0} read, ${x.replied} replied`).join(' · ')}`) : null,
    c.status !== 'draft' ? h('div', { class: 'card' }, h('b', {}, 'People'), people) : null);
  if (c.status !== 'draft') showPeople('');
}

// ------------------------------------------------------------ rules editor (segments + wizard)
function rulesEditor(source, rules, onChange) {
  const box = h('div'); let fields = [];
  const valueInput = (f, r) => {
    if (!f || r.op === 'set' || r.op === 'not_set') return h('span', { class: 'muted' }, '');
    if (f.type === 'bool') { const s = h('select', { onchange: (e) => { r.value = e.target.value === 'true'; onChange(rules); } }, h('option', { value: 'true' }, 'yes'), h('option', { value: 'false' }, 'no')); s.value = String(r.value ?? true); if (r.value === undefined) r.value = true; return s; }
    if ((f.type === 'choice' || f.type === 'multi') && f.options?.length) {
      const multi = r.op === 'in';
      const s = h('select', { multiple: multi ? true : null, onchange: (e) => { r.value = multi ? [...e.target.selectedOptions].map((o) => o.value) : e.target.value; onChange(rules); } }, f.options.map((o) => h('option', { value: o.value }, o.label)));
      for (const o of s.options) o.selected = multi ? (r.value || []).includes(o.value) : r.value === o.value;
      return s;
    }
    return h('input', { type: f.type === 'number' || f.type === 'days' ? 'number' : 'text', value: r.value ?? '', placeholder: f.type === 'days' ? 'days' : '', oninput: (e) => { r.value = f.type === 'number' || f.type === 'days' ? Number(e.target.value) : e.target.value; onChange(rules); } });
  };
  const draw = () => box.replaceChildren(
    rules.map((r, i) => { const f = fields.find((x) => x.key === r.field);
      const fs = h('select', { onchange: (e) => { r.field = e.target.value; const nf = fields.find((x) => x.key === r.field); r.op = OPS_FOR[nf.type][0]; r.value = undefined; draw(); onChange(rules); } }, fields.map((x) => h('option', { value: x.key }, x.label)));
      fs.value = r.field;
      const os = h('select', { onchange: (e) => { r.op = e.target.value; draw(); onChange(rules); } }, (OPS_FOR[f?.type] || ['eq']).map((o) => h('option', { value: o }, OPS_TEXT[o])));
      os.value = r.op;
      return h('div', { class: 'rule' }, fs, os, valueInput(f, r), h('button', { onclick: () => { rules.splice(i, 1); draw(); onChange(rules); } }, '✕'));
    }),
    h('div', { class: 'row' }, h('button', { onclick: () => { const f = fields[0]; rules.push({ field: f.key, op: OPS_FOR[f.type][0] }); draw(); onChange(rules); } }, '+ Add a rule'), h('span', { class: 'muted' }, rules.length ? 'All rules must be true.' : 'No rules: everyone you can see.')));
  api(`/fields?source=${source}`).then((r) => { fields = r.fields; draw(); }).catch((e) => box.replaceChildren(h('div', { class: 'notice' }, e.message)));
  return box;
}
function countBox() {
  const el = h('div', { class: 'ok' }, 'Counting…');
  let t = null;
  const update = (source, rules) => { clearTimeout(t); t = setTimeout(async () => {
    try { const p = await api('/segments/preview', { method: 'POST', body: { source, rules } });
      el.replaceChildren(h('b', {}, `${p.count} ${source}`), ` · ${p.withWhatsapp} with WhatsApp · ${p.withEmail} with email`, p.sample.length ? h('div', { class: 'muted' }, p.sample.slice(0, 8).map((x) => x.name).join(', ') + (p.count > 8 ? '…' : '')) : null);
    } catch (e) { el.replaceChildren(e.message); } }, 400); };
  return { el, update };
}
const aiSegment = (source, rules, redraw) => meta.me.canAi ? h('button', { onclick: () => {
  const t = h('textarea', { placeholder: 'e.g. jo dealers 60 din se nahi aaye aur paint kharidte the' });
  dialog('Segment from plain words (AI)', t, async () => { const r = await api('/ai', { method: 'POST', body: { task: 'segment', goal: t.value, source } }); rules.splice(0, rules.length, ...r.rules); redraw(); crm.toast(r.explain || 'Rules added: check them'); }, 'Make rules');
} }, '✨ From plain words') : null;

// ------------------------------------------------------------ segments
async function renderSegments() {
  const list = (await api('/segments')).data;
  root.replaceChildren(h('h2', {}, 'Segments'), h('p', { class: 'sub' }, 'Saved groups of customers or leads by rules. The people in them are worked out again each time you use one.'), tabs('s'),
    meta.me.canSend ? h('button', { class: 'primary', onclick: () => editSegment(null) }, '+ New segment') : null,
    h('div', { class: 'card' }, list.length ? h('table', {}, h('tbody', {}, list.map((s) => h('tr', { class: 'click', onclick: () => editSegment(s) }, h('td', {}, h('b', {}, s.name), h('div', { class: 'muted' }, `${s.source} · ${s.rules.length} rule(s)`))))))
      : h('div', { style: 'text-align:center;padding:20px' }, h('div', { style: 'font-size:2rem' }, '🎯'), h('h3', {}, 'No segments yet'),
          h('p', { class: 'muted' }, 'A segment is a group by rules, for example "customers with no order in 60 days" or "leads in Interested". Make one, then send it a campaign.'),
          meta.me.canSend ? h('button', { class: 'primary', onclick: () => editSegment(null) }, '+ Make the first segment') : null)));
}
function editSegment(s) {
  const source = h('select', {}, h('option', { value: 'customers' }, 'Customers'), meta.sources.leads ? h('option', { value: 'leads' }, 'Leads') : null);
  source.value = s?.source || 'customers';
  const name = h('input', { value: s?.name || '', placeholder: 'e.g. Dealers, no order for 60 days' });
  const rules = s ? JSON.parse(JSON.stringify(s.rules)) : [];
  const count = countBox(); const holder = h('div');
  const redraw = () => holder.replaceChildren(rulesEditor(source.value, rules, () => count.update(source.value, rules)), aiSegment(source.value, rules, redraw));
  source.onchange = () => { rules.length = 0; redraw(); count.update(source.value, rules); };
  redraw(); count.update(source.value, rules);
  dialog(s ? 'Segment' : 'New segment', h('div', { class: 'form' }, h('label', {}, 'Name'), name, h('label', {}, 'Who'), source, h('label', {}, 'Rules'), holder, count.el,
    s ? h('p', {}, h('a', { href: '#', onclick: safe(async (e) => { e.preventDefault(); if (!confirm('Delete this segment?')) return; await api(`/segments/${s.id}`, { method: 'DELETE' }); document.querySelector('.overlay')?.remove(); renderSegments(); }) }, 'Delete segment')) : null),
  meta.me.canSend ? async () => { const body = { name: name.value, source: source.value, rules }; await api(s ? `/segments/${s.id}` : '/segments', { method: s ? 'PUT' : 'POST', body }); crm.toast('Saved'); renderSegments(); } : null);
}

// ------------------------------------------------------------ the new-campaign wizard
async function renderWizard() {
  if (!meta.me.canSend) { root.replaceChildren(h('p', {}, 'You cannot send campaigns. Ask your owner (Settings → Roles).')); return; }
  const segs = (await api('/segments')).data;
  const st = { step: 1, name: '', source: 'customers', segmentId: '', rules: [], channel: meta.channels.whatsapp ? 'whatsapp' : 'email', templateId: '', values: {}, subject: '', body: '', ab: false, variantB: { subject: '', body: '', templateId: '' }, offerCode: '', when: 'now', scheduledAt: '' };
  const body = h('div', { class: 'form' });
  const steps = () => h('div', { class: 'steps' }, ['Who', 'Channel', 'Message', 'When'].map((t, i) => h('span', { class: st.step === i + 1 ? 'on' : '' }, `${i + 1}. ${t}`)));
  const draw = () => {
    const parts = [steps()];
    if (st.step === 1) {
      const name = h('input', { value: st.name, placeholder: 'e.g. Diwali offer for dealers', oninput: (e) => { st.name = e.target.value; } });
      const src = h('select', { onchange: (e) => { st.source = e.target.value; st.rules = []; st.segmentId = ''; draw(); } }, h('option', { value: 'customers' }, 'Customers'), meta.sources.leads ? h('option', { value: 'leads' }, 'Leads') : null);
      src.value = st.source;
      const seg = h('select', { onchange: (e) => { st.segmentId = e.target.value; const s = segs.find((x) => x.id === st.segmentId); st.rules = s ? JSON.parse(JSON.stringify(s.rules)) : []; draw(); } },
        h('option', { value: '' }, 'My own rules (below)'), segs.filter((s) => s.source === st.source).map((s) => h('option', { value: s.id }, s.name)));
      seg.value = st.segmentId;
      const count = countBox(); count.update(st.source, st.rules);
      parts.push(h('label', {}, 'Campaign name'), name, h('label', {}, 'Send to'), src, h('label', {}, 'Segment'), seg,
        st.segmentId ? h('p', { class: 'muted' }, 'Using the saved segment (edit it under Segments).') : h('div', {}, rulesEditor(st.source, st.rules, () => count.update(st.source, st.rules)), aiSegment(st.source, st.rules, draw)), count.el);
    }
    if (st.step === 2) {
      const opt = (v, label, on) => h('label', {}, h('input', { type: 'radio', name: 'ch', checked: st.channel === v, disabled: !on, onchange: () => { st.channel = v; draw(); } }), label, on ? '' : ' (connect it first)');
      parts.push(h('label', {}, 'How'), opt('whatsapp', '💬 WhatsApp template', meta.channels.whatsapp), opt('email', `✉️ Email${meta.channels.mailbox ? ` from ${meta.channels.mailbox}` : ''}`, meta.channels.email),
        h('p', { class: 'muted' }, st.channel === 'whatsapp' ? 'WhatsApp allows only approved templates for messages like this. Offers (MARKETING) reach only people who have written to you on WhatsApp; anyone who wrote STOP is skipped.' : 'Every email has an unsubscribe link; people who unsubscribe never get a campaign email again.'),
        h('label', {}, 'Offer code (optional)'), h('input', { value: st.offerCode, placeholder: 'e.g. DIWALI10', oninput: (e) => { st.offerCode = e.target.value; } }),
        h('p', { class: 'muted' }, 'The code is only text in the message ({{offer.code}}). The discount itself is not applied to orders automatically yet.'));
    }
    if (st.step === 3) {
      if (st.channel === 'whatsapp') {
        const tSel = h('select', { onchange: (e) => { st.templateId = e.target.value; st.values = {}; draw(); } }, h('option', { value: '' }, 'Choose an approved template…'), meta.templates.map((t) => h('option', { value: t.id }, `${t.name} · ${t.language} · ${t.category}`)));
        tSel.value = st.templateId;
        const t = meta.templates.find((x) => x.id === st.templateId);
        parts.push(h('label', {}, 'Template'), tSel, meta.me.canAi ? h('button', { onclick: aiTemplate }, '✨ Write a new template with AI') : null);
        if (t) for (const s of t.slots) {
          const linked = t.fields[s.key];
          parts.push(h('label', {}, `Blank ${s.label}${linked ? ` — filled with ${linked} (or type your own)` : ''}`), h('input', { value: st.values[s.key] || '', placeholder: linked ? `{{${linked}}}` : 'e.g. {{offer.code}} or plain text', oninput: (e) => { st.values[s.key] = e.target.value; } }));
        }
        parts.push(h('label', {}, h('input', { type: 'checkbox', checked: st.ab, onchange: (e) => { st.ab = e.target.checked; draw(); } }), 'A/B test with a second template (half get each)'));
        if (st.ab) { const b = h('select', { onchange: (e) => { st.variantB.templateId = e.target.value; } }, h('option', { value: '' }, 'Template B…'), meta.templates.map((x) => h('option', { value: x.id }, x.name))); b.value = st.variantB.templateId; parts.push(b); }
      } else {
        parts.push(h('label', {}, 'Subject'), h('input', { value: st.subject, oninput: (e) => { st.subject = e.target.value; } }),
          h('label', {}, 'Email text'), h('textarea', { value: st.body, oninput: (e) => { st.body = e.target.value; } }),
          h('p', { class: 'muted' }, 'You can use {{customer.name}}, {{business.name}} and {{offer.code}}. The unsubscribe line is added at the end.'),
          meta.me.canAi ? h('button', { onclick: aiEmail }, '✨ Write with AI') : null,
          h('label', {}, h('input', { type: 'checkbox', checked: st.ab, onchange: (e) => { st.ab = e.target.checked; draw(); } }), 'A/B test with a second text (half get each)'));
        if (st.ab) parts.push(h('label', {}, 'Subject B'), h('input', { value: st.variantB.subject, oninput: (e) => { st.variantB.subject = e.target.value; } }), h('label', {}, 'Text B'), h('textarea', { value: st.variantB.body, oninput: (e) => { st.variantB.body = e.target.value; } }));
      }
    }
    if (st.step === 4) {
      const now = h('label', {}, h('input', { type: 'radio', name: 'w', checked: st.when === 'now', onchange: () => { st.when = 'now'; draw(); } }), 'As soon as it is sent / approved');
      const later = h('label', {}, h('input', { type: 'radio', name: 'w', checked: st.when === 'later', onchange: () => { st.when = 'later'; draw(); } }), 'At a set time');
      parts.push(h('label', {}, 'When'), now, later, st.when === 'later' ? h('input', { type: 'datetime-local', value: st.scheduledAt, oninput: (e) => { st.scheduledAt = e.target.value; } }) : null,
        h('p', { class: 'muted' }, `Messages go out at a steady pace (WhatsApp ${meta.settings.waPerMinute} / minute, email ${meta.settings.emailPerMinute} / minute, ${meta.settings.emailPerDay} emails a day). Campaigns to more than ${meta.settings.approvalAbove} people wait for the owner / admin.`));
    }
    parts.push(h('div', { class: 'row' }, st.step > 1 ? h('button', { onclick: () => { st.step--; draw(); } }, '← Back') : null,
      st.step < 4 ? h('button', { class: 'primary', onclick: () => { st.step++; draw(); } }, 'Next →') : h('button', { class: 'primary', onclick: safe(save) }, 'Save and check')));
    body.replaceChildren(parts);
  };
  const aiTemplate = () => {
    const goal = h('textarea', { placeholder: 'What should it say? e.g. Diwali offer for dealers, 10% off with a code' });
    const lang = h('select', {}, h('option', { value: 'hinglish' }, 'Hinglish'), h('option', { value: 'hi' }, 'Hindi'), h('option', { value: 'en' }, 'English'));
    const out = h('div');
    const ov = dialog('New WhatsApp template (AI draft)', h('div', { class: 'form' }, h('label', {}, 'Goal'), goal, h('label', {}, 'Language'), lang, out), async () => {
      const r = await api('/ai', { method: 'POST', body: { task: 'whatsapp', goal: goal.value, language: lang.value, offerCode: st.offerCode || null } });
      const d = r.drafts[0];
      const bodyT = h('textarea', { value: d.body });
      out.replaceChildren(h('label', {}, `Name: ${d.name} · ${d.category}`), bodyT, h('p', { class: 'muted' }, d.variables.map((v) => `{{${v.n}}} = ${v.meaning} (e.g. ${v.example})`).join(' · ')),
        h('button', { class: 'primary', onclick: safe(async () => { await api('/templates', { method: 'POST', body: { name: d.name, category: d.category, language: lang.value === 'en' ? 'en' : 'hi', body: bodyT.value, footer: d.footer, variables: d.variables } });
          crm.toast('Sent to Meta for approval. It appears here once approved (usually minutes to a day).'); ov.remove(); }) }, 'Send to Meta for approval'));
      return false;
    }, 'Draft it');
  };
  const aiEmail = safe(async () => {
    const r = await api('/ai', { method: 'POST', body: { task: 'email', goal: st.name || 'campaign', offerCode: st.offerCode || null, variants: st.ab ? 2 : 1 } });
    st.subject = r.drafts[0].subject; st.body = r.drafts[0].body;
    if (st.ab && r.drafts[1]) { st.variantB.subject = r.drafts[1].subject; st.variantB.body = r.drafts[1].body; }
    draw(); crm.toast('AI draft: read and change it');
  });
  const save = async () => {
    const payload = { name: st.name || 'Campaign', source: st.source, ...(st.segmentId ? { segmentId: st.segmentId } : { rules: st.rules }), channel: st.channel, offerCode: st.offerCode || null,
      ...(st.channel === 'whatsapp' ? { templateId: st.templateId || null, values: st.values } : { subject: st.subject, body: st.body }),
      variantB: st.ab ? (st.channel === 'whatsapp' ? { templateId: st.variantB.templateId || undefined } : { subject: st.variantB.subject, body: st.variantB.body }) : null,
      scheduledAt: st.when === 'later' && st.scheduledAt ? new Date(st.scheduledAt).toISOString() : null };
    const c = await api('/campaigns', { method: 'POST', body: payload });
    nav(`/c/${c.id}`);
  };
  root.replaceChildren(h('p', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); nav('/'); } }, '← Campaigns')), h('h2', {}, 'New campaign'), ...setupNotes(), h('div', { class: 'card' }, body));
  draw();
}

// ------------------------------------------------------------ festival calendar
async function renderCalendar() {
  const r = await api('/calendar');
  const ideas = h('div');
  root.replaceChildren(h('h2', {}, 'Festival calendar'), h('p', { class: 'sub' }, 'Coming festivals and seasons in India, with campaign ideas. Dates marked ≈ can move by a day with the local panchang; Eid depends on the moon.'), tabs('k'),
    meta.me.canAi && meta.me.canSend ? h('div', { class: 'row' }, h('button', { onclick: safe(async () => {
      const goal = prompt('What does your business sell? (helps the ideas)', '') ?? '';
      const a = await api('/ai', { method: 'POST', body: { task: 'ideas', goal } });
      ideas.replaceChildren(h('div', { class: 'card' }, h('b', {}, 'AI ideas for the next 4 months'), a.ideas.map((i) => h('div', { class: 'ev' }, h('div', { class: 'd' }, i.event || ''), h('div', {}, h('b', {}, i.title), h('div', {}, i.message), h('div', { class: 'muted' }, `${i.when}${i.offer ? ` · offer idea: ${i.offer}` : ''}${i.audience ? ` · to: ${i.audience}` : ''}`)))), h('p', { class: 'muted' }, a.advisory)));
    }) }, '✨ Campaign ideas with AI')) : null, ideas,
    h('div', { class: 'card' }, r.data.map((e) => h('div', { class: 'ev' }, h('div', { class: 'd' }, `${e.approx ? '≈ ' : ''}${dateOnly(e.date)}`), h('div', {}, h('b', {}, e.name), h('div', { class: 'muted' }, e.ideas))))));
}

// ------------------------------------------------------------ settings
async function renderSettings() {
  const s = await api('/settings');
  const f = (k, label, hint) => [h('label', {}, label), h('input', { type: 'number', value: s[k], oninput: (e) => { s[k] = Number(e.target.value); } }), hint ? h('div', { class: 'muted' }, hint) : null];
  root.replaceChildren(h('h2', {}, 'Marketing settings'), tabs('x'), h('div', { class: 'card form' },
    f('approvalAbove', 'Approval needed above (people)', 'Campaigns to more people wait for the owner / an admin.'),
    f('waPerMinute', 'WhatsApp messages per minute'), f('emailPerMinute', 'Emails per minute'), f('emailPerDay', 'Emails per day', 'Gmail allows about 500 a day, Google Workspace about 2,000.'),
    f('attributionDays', 'Count orders / won leads for this many days after a campaign'),
    h('p', {}, h('button', { class: 'primary', onclick: safe(async () => { await api('/settings', { method: 'PUT', body: s }); crm.toast('Saved'); }) }, 'Save'))));
}

render();
