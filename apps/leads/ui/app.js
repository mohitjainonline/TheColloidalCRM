// Leads app UI (N4). Runs in the shell's sandboxed frame; everything goes through window.crm (contract in
// apps/web/lib/appFrame.ts) and reaches only this app's routes. Pages: leads (list / pipeline), one lead, Lead Sources,
// Settings (stages, own fields, forms, assignment rules).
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
const money = (v) => (v == null || v === '' ? '' : `₹${Number(v).toLocaleString('en-IN')}`);
const localDT = (v) => { if (!v) return ''; const d = new Date(v); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const SRC = { manual: 'By hand', webhook: 'Webhook', csv: 'CSV', form: 'Web form', whatsapp: 'WhatsApp', email: 'Email', email_rules: 'Lead emails', indiamart: 'IndiaMART', indiamart_push: 'IndiaMART (real time)', facebook: 'Facebook / Instagram', google_ads: 'Google Ads', justdial: 'JustDial', call: 'Calls', typeform: 'Typeform' };
const HOOKS = ['webhook', 'google_ads', 'indiamart_push', 'call', 'justdial', 'typeform'];
const PORTALS = [['indiamart', 'IndiaMART'], ['justdial', 'JustDial'], ['tradeindia', 'TradeIndia'], ['99acres', '99acres'], ['magicbricks', 'MagicBricks'], ['housing', 'Housing.com'], ['nobroker', 'NoBroker'], ['squareyards', 'Square Yards'], ['sulekha', 'Sulekha'], ['exportersindia', 'ExportersIndia']];

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 14px}.muted{color:var(--muted)}.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:12px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}.right{margin-left:auto}.badge{display:inline-block;padding:2px 8px;border-radius:9px;font-size:.78rem;color:#fff;white-space:nowrap}th{white-space:nowrap}
.tag{display:inline-block;font-size:.75rem;padding:1px 7px;border-radius:9px;background:var(--soft);margin:2px 4px 0 0}.notice{background:var(--warn-soft);border-radius:10px;padding:10px 14px;margin:8px 0}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line);vertical-align:top}tr.click{cursor:pointer}tr.click:hover{background:var(--soft)}
.kanban{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(220px,1fr);gap:10px;overflow-x:auto;padding-bottom:8px}.col{background:var(--soft);border-radius:12px;padding:8px;min-height:200px}
.col h4{margin:2px 4px 8px;display:flex;justify-content:space-between}.lc{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:8px;margin-bottom:8px;cursor:pointer}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}.form label{display:block;margin-top:10px;font-weight:600;font-size:.9rem}.form input,.form select,.form textarea{width:100%;box-sizing:border-box}
textarea{font:inherit;min-height:70px}.tl{border-left:2px solid var(--line);margin-left:6px;padding-left:12px}.tl .it{margin-bottom:10px}.tl .k{font-size:.78rem;color:var(--muted)}
.wrap{word-break:break-all}.srcs .row{flex-wrap:wrap;gap:6px}.srcs .row button{white-space:nowrap}@media(max-width:760px){.srcs td:first-child{min-width:110px}.srcs .row button{padding:6px 10px;min-height:34px}}.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:10px}.sc{border:1px solid var(--line);border-radius:12px;padding:12px;background:var(--surface)}.sc h4{margin:0 0 6px}
.overlay{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-start;justify-content:center;padding:20px 8px;overflow:auto;z-index:10}.dialog{background:var(--surface);border-radius:14px;padding:16px;width:min(640px,100%)}
code,.mono{font-family:ui-monospace,monospace;font-size:.82rem;word-break:break-all}.tabs button.on{background:var(--accent-soft)}.hot{color:#dc2626}.warm{color:#d97706}.cold{color:#2563eb}
@media(max-width:760px){.grid2{grid-template-columns:1fr}.hide-sm{display:none}th,td{padding:6px 4px}.kanban{grid-auto-columns:80%}}`));

let meta = null;
const loadMeta = async () => { meta = await api('/meta'); return meta; };
const stageOf = (k) => meta.stages.find((s) => s.key === k) || { label: k, color: '#888' };
const badge = (k) => { const s = stageOf(k); return h('span', { class: 'badge', style: `background:${s.color || '#888'}` }, s.label); };
const personName = (id) => (id ? (meta.people.find((p) => p.id === id)?.name || 'Someone') : 'Nobody yet');
function dialog(title, body, onOk, okLabel = 'Save') {
  const ov = h('div', { class: 'overlay', onclick: (e) => { if (e.target === ov) ov.remove(); } });
  const ok = h('button', { class: 'primary', onclick: safe(async () => { ok.disabled = true; try { if ((await onOk()) !== false) ov.remove(); } finally { ok.disabled = false; } }) }, okLabel);
  ov.append(h('div', { class: 'dialog', role: 'dialog' }, h('h3', { style: 'margin-top:0' }, title), body, h('div', { class: 'row' }, h('button', { onclick: () => ov.remove() }, 'Cancel'), onOk ? ok : null)));
  document.body.append(ov);
  return ov;
}

// ------------------------------------------------------------ routing
let currentPath = '/';
async function render(path) {
  const p = path ?? ctx.path ?? '/';
  currentPath = p;
  if (!can('leads.read')) { root.replaceChildren(h('p', {}, 'You do not have access to Leads. Ask your owner (Settings → Roles).')); return; }
  await loadMeta();
  const l = /^\/l\/([0-9a-f-]{36})$/i.exec(p);
  if (l) return renderLead(l[1]);
  if (p.startsWith('/sources')) return renderSources();
  if (p === '/settings') return renderSettings();
  return renderList();
}
const go = (p) => { crm.navigate(p); render(p); };
crm.onPath((p) => render(p));

// ------------------------------------------------------------ leads: list / pipeline
let view = (() => { try { return localStorage.getItem('leads.view') || 'list'; } catch { return 'list'; } })();   // the sandbox may not allow storage
let filters = { q: '', stage: '', source: '', mine: '' };
async function renderList() {
  const head = h('div', { class: 'row' }, h('div', {}, h('h2', {}, 'Leads'), h('p', { class: 'sub' }, 'Every enquiry, from every source. Follow up before it goes cold.')),
    h('div', { class: 'right row' },
      can('leads.write') ? h('button', { class: 'primary', onclick: addLead }, '+ Add lead') : null,
      h('button', { onclick: () => go('/sources') }, '🔌 Lead sources'),
      meta.me.canManage ? h('button', { onclick: () => go('/settings') }, '⚙️ Settings') : null,
      meta.me.canExport ? h('button', { onclick: safe(async () => crm.open('/export.csv')) }, '⬇ CSV') : null));
  const q = h('input', { placeholder: 'Search name, phone, company, number…', value: filters.q, style: 'flex:1;min-width:180px' });
  const stage = h('select', {}, h('option', { value: '' }, 'All stages'), meta.stages.map((s) => h('option', { value: s.key }, s.label))); stage.value = filters.stage;
  const source = h('select', {}, h('option', { value: '' }, 'All sources'), Object.entries(SRC).map(([k, v]) => h('option', { value: k }, v))); source.value = filters.source;
  const mine = h('select', {}, h('option', { value: '' }, 'All I can see'), h('option', { value: 'due' }, 'Follow-up due'), meta.me.seesUnassigned ? h('option', { value: 'unassigned' }, 'Nobody has it') : null, h('option', { value: 'me' }, 'Mine')); mine.value = filters.mine;
  const tabs = h('div', { class: 'row tabs' }, h('button', { class: view === 'list' ? 'on' : '', onclick: () => { view = 'list'; try { localStorage.setItem('leads.view', view); } catch {} renderList(); } }, '☰ List'),
    h('button', { class: view === 'kanban' ? 'on' : '', onclick: () => { view = 'kanban'; try { localStorage.setItem('leads.view', view); } catch {} renderList(); } }, '▦ Pipeline'));
  const body = h('div', {}, h('p', { class: 'muted' }, 'Loading…'));
  const load = safe(async () => {
    filters = { q: q.value.trim(), stage: stage.value, source: source.value, mine: mine.value };
    const qs = new URLSearchParams({ limit: '300' });
    if (filters.q) qs.set('q', filters.q); if (filters.stage) qs.set('stage', filters.stage); if (filters.source) qs.set('source', filters.source);
    if (filters.mine === 'due') qs.set('due', '1'); if (filters.mine === 'unassigned') qs.set('unassigned', '1'); if (filters.mine === 'me') qs.set('assignedTo', meta.me.id);
    const r = await api(`/leads?${qs}`);
    body.replaceChildren(view === 'kanban' ? kanban(r) : listTable(r));
  });
  let t; q.oninput = () => { clearTimeout(t); t = setTimeout(load, 300); };
  for (const s of [stage, source, mine]) s.onchange = load;
  root.replaceChildren(head, h('div', { class: 'row' }, q, stage, source, mine), tabs, body);
  if (!meta.stages.length) return;
  await load();
}
function listTable(r) {
  if (!r.data.length) return h('div', { class: 'card', style: 'text-align:center;padding:30px' }, h('div', { style: 'font-size:2rem' }, '🎯'), h('h3', {}, 'No leads here yet'),
    h('p', { class: 'muted' }, 'Connect where your enquiries come from (Lead sources), or add one by hand.'));
  return h('div', { class: 'card', style: 'padding:0;overflow:auto' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Lead'), h('th', { class: 'hide-sm' }, 'Phone'), h('th', {}, 'Stage'), h('th', { class: 'hide-sm' }, 'Source'), h('th', { class: 'hide-sm' }, 'Owner'), h('th', {}, 'Follow-up'))),
    h('tbody', {}, r.data.map((l) => h('tr', { class: 'click', onclick: () => go(`/l/${l.id}`) },
      h('td', {}, h('b', {}, l.name), l.score ? h('span', { class: l.score, title: l.score_reason || '' }, ` ● ${l.score}`) : null, h('div', { class: 'muted', style: 'font-size:.8rem' }, [l.number, l.company, l.product_name].filter(Boolean).join(' · '))),
      h('td', { class: 'hide-sm' }, l.phone || l.email || ''), h('td', {}, badge(l.stage), l.value ? h('div', { class: 'muted', style: 'font-size:.8rem' }, money(l.value)) : null),
      h('td', { class: 'hide-sm' }, SRC[l.source] || l.source), h('td', { class: 'hide-sm' }, personName(l.assigned_user_id)),
      h('td', {}, l.next_followup_at ? h('span', { class: new Date(l.next_followup_at) < new Date() ? 'hot' : '' }, day(l.next_followup_at)) : h('span', { class: 'muted' }, '—')))))),
    r.total > r.data.length ? h('p', { class: 'muted', style: 'padding:8px' }, `Showing ${r.data.length} of ${r.total}. Search or filter to find more.`) : null);
}
function kanban(r) {
  return h('div', { class: 'kanban' }, meta.stages.map((s) => {
    const items = r.data.filter((l) => l.stage === s.key);
    const st = r.stages[s.key] || { count: 0, value: '0' };
    return h('div', { class: 'col' }, h('h4', {}, h('span', {}, s.label), h('span', { class: 'muted' }, `${st.count}${Number(st.value) ? ` · ${money(st.value)}` : ''}`)),
      items.map((l) => h('div', { class: 'lc', onclick: () => go(`/l/${l.id}`) }, h('b', {}, l.name), l.score ? h('span', { class: l.score }, ` ● ${l.score}`) : null,
        h('div', { class: 'muted', style: 'font-size:.8rem' }, [l.product_name, money(l.value), personName(l.assigned_user_id)].filter(Boolean).join(' · ')),
        l.next_followup_at ? h('div', { style: 'font-size:.8rem' }, '⏰ ', day(l.next_followup_at)) : null)));
  }));
}
function leadFormFields(l = {}) {
  const f = {
    name: h('input', { value: l.name || '', required: true }), phone: h('input', { value: l.phone || '', inputmode: 'tel' }), email: h('input', { value: l.email || '', type: 'email' }),
    company: h('input', { value: l.company || '' }), city: h('input', { value: l.city || '' }), productName: h('input', { value: l.product_name || '', placeholder: 'What they asked about' }),
    value: h('input', { value: l.value || '', type: 'number', min: '0', step: '1' }), message: h('textarea', {}, l.message || '')
  };
  const custom = {};
  for (const x of meta.fields) {
    const v = (l.custom || {})[x.key];
    let el;
    if (x.type === 'dropdown') { el = h('select', {}, h('option', { value: '' }, '—'), (x.options || []).map((o) => h('option', {}, o))); el.value = v || ''; }
    else if (x.type === 'multiselect') el = h('input', { value: Array.isArray(v) ? v.join(', ') : (v || ''), placeholder: (x.options || []).join(', ') });
    else if (x.type === 'checkbox') el = h('input', { type: 'checkbox', checked: !!v, style: 'width:auto' });
    else if (x.type === 'date') el = h('input', { type: 'date', value: v || '' });
    else if (x.type === 'number') el = h('input', { type: 'number', value: v ?? '' });
    else el = h('input', { value: v || '' });
    custom[x.key] = { el, x };
  }
  const read = () => {
    const out = { name: f.name.value.trim(), phone: f.phone.value.trim() || null, email: f.email.value.trim() || null, company: f.company.value.trim() || null, city: f.city.value.trim() || null,
      productName: f.productName.value.trim() || null, value: f.value.value === '' ? null : Number(f.value.value), message: f.message.value.trim() || null, custom: {} };
    for (const [k, { el, x }] of Object.entries(custom)) out.custom[k] = x.type === 'checkbox' ? el.checked : x.type === 'multiselect' ? el.value.split(',').map((s) => s.trim()).filter(Boolean) : el.value;
    return out;
  };
  const nodes = h('div', { class: 'form grid2' }, [['Name *', f.name], ['Phone', f.phone], ['Email', f.email], ['Company', f.company], ['City', f.city], ['Product / need', f.productName], ['Value (₹)', f.value]].map(([lab, el]) => h('div', {}, h('label', {}, lab), el)),
    Object.values(custom).map(({ el, x }) => h('div', {}, h('label', {}, x.label, x.required ? ' *' : ''), el)), h('div', { style: 'grid-column:1/-1' }, h('label', {}, 'Message / notes'), f.message));
  return { nodes, read };
}
function addLead() {
  const { nodes, read } = leadFormFields();
  const owner = meta.me.canAssign ? h('select', {}, h('option', { value: '' }, 'Me'), meta.people.filter((p) => p.id !== meta.me.id).map((p) => h('option', { value: p.id }, p.name))) : null;
  dialog('Add a lead', h('div', {}, nodes, owner ? h('div', { class: 'form' }, h('label', {}, 'Give to'), owner) : null), async () => {
    const b = read();
    if (!b.name) { crm.toast('Name is required', true); return false; }
    if (owner?.value) b.assignedUserId = owner.value;
    const r = await api('/leads', { method: 'POST', body: b });
    crm.toast(r.duplicate ? `Same person as ${r.lead.number}: added to that lead` : `Lead ${r.lead.number} added`);
    go(`/l/${r.lead.id}`);
  }, 'Add');
}

// ------------------------------------------------------------ one lead
async function renderLead(id) {
  const l = await api(`/leads/${id}`).catch((e) => { root.replaceChildren(h('p', {}, e.message), h('button', { onclick: () => go('/') }, '← Leads')); return null; });
  if (!l) return;
  const save = (patch, msg = 'Saved') => safe(async () => { await api(`/leads/${id}`, { method: 'PATCH', body: patch }); crm.toast(msg); renderLead(id); })();
  const stage = h('select', { disabled: !can('leads.write') }, meta.stages.map((s) => h('option', { value: s.key }, s.label))); stage.value = l.stage;
  stage.onchange = () => {
    const st = stageOf(stage.value);
    if (st.kind === 'lost') {
      const why = h('select', {}, (meta.settings.lostReasons || []).map((r) => h('option', {}, r)), h('option', { value: '' }, 'Other…'));
      const other = h('input', { placeholder: 'Why it was lost' });
      dialog('Why was it lost?', h('div', { class: 'form' }, why, other), async () => { await api(`/leads/${id}`, { method: 'PATCH', body: { stage: stage.value, lostReason: why.value || other.value.trim() || 'Other' } }); renderLead(id); });
      stage.value = l.stage; return;
    }
    save({ stage: stage.value }, `Moved to ${st.label}`);
  };
  const owner = meta.me.canAssign ? h('select', {}, h('option', { value: '' }, 'Nobody yet'), meta.people.map((p) => h('option', { value: p.id }, p.name))) : null;
  if (owner) { owner.value = l.assigned_user_id || ''; owner.onchange = () => save({ assignedUserId: owner.value || null }, 'Given'); }
  const fu = h('input', { type: 'datetime-local', value: localDT(l.next_followup_at), disabled: !can('leads.write') });
  fu.onchange = () => save({ nextFollowupAt: fu.value ? new Date(fu.value).toISOString() : null }, 'Follow-up set');
  const waText = encodeURIComponent(`Namaste ${l.name}, `);
  const top = h('div', { class: 'row' }, h('button', { onclick: () => go('/') }, '←'), h('div', {}, h('h2', {}, l.name, ' ', badge(l.stage)),
    h('div', { class: 'muted' }, [l.number, SRC[l.source] || l.source, l.company, l.city].filter(Boolean).join(' · '), l.score ? h('span', { class: l.score, title: l.score_reason || '' }, ` · ● ${l.score}${l.score_reason ? `: ${l.score_reason}` : ''}`) : null)),
    h('div', { class: 'right row' },
      l.phone ? h('button', { onclick: () => crm.external(`https://wa.me/${l.phone.replace(/\D/g, '')}?text=${waText}`) }, '💬 WhatsApp') : null,
      can('leads.write') && !l.customer_id ? h('button', { class: 'primary', onclick: wonLead }, '🏆 Won → customer') : null,
      l.customer_id ? h('span', { class: 'tag' }, '✓ Customer') : null,
      can('leads.write') ? h('button', { onclick: editLead }, '✏️ Edit') : null));
  const facts = h('div', { class: 'card' },
    h('div', { class: 'form grid2' }, h('div', {}, h('label', {}, 'Stage'), stage), h('div', {}, h('label', {}, 'Owner'), owner || h('div', {}, personName(l.assigned_user_id))),
      h('div', {}, h('label', {}, 'Next follow-up'), fu), h('div', {}, h('label', {}, 'Value'), h('div', {}, money(l.value) || '—'))),
    h('p', {}, l.phone ? h('span', {}, '📞 ', h('span', { class: 'mono' }, l.phone), '  ') : null, l.email ? h('span', {}, '✉️ ', l.email) : null),
    l.product_name ? h('p', {}, '🏷️ ', l.product_name) : null, l.message ? h('p', { style: 'white-space:pre-wrap' }, l.message) : null,
    meta.fields.filter((x) => (l.custom || {})[x.key] != null && (l.custom || {})[x.key] !== '').map((x) => h('div', {}, h('b', {}, x.label, ': '), String(Array.isArray(l.custom[x.key]) ? l.custom[x.key].join(', ') : l.custom[x.key] === true ? 'Yes' : l.custom[x.key]))),
    l.custom?._extra ? h('details', {}, h('summary', { class: 'muted' }, 'More from the source'), Object.entries(l.custom._extra).map(([k, v]) => h('div', { style: 'font-size:.85rem' }, h('b', {}, k, ': '), String(v)))) : null,
    (l.tags || []).map((t) => h('span', { class: 'tag' }, t)));
  // log what happened
  const kind = h('select', {}, [['call', '📞 Call'], ['whatsapp', '💬 WhatsApp'], ['email', '✉️ Email'], ['meeting', '🤝 Meeting'], ['note', '📝 Note']].map(([v, t]) => h('option', { value: v }, t)));
  const text = h('textarea', { placeholder: 'What happened? (e.g. "Called, wants a quote for 200 L")' });
  const next = h('input', { type: 'datetime-local' });
  const log = can('leads.write') ? h('div', { class: 'card' }, h('b', {}, 'Log'), h('div', { class: 'form' }, kind, text, h('label', {}, 'Next follow-up (optional)'), next),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: safe(async () => { if (!text.value.trim()) return crm.toast('Write what happened', true); await api(`/leads/${id}/activities`, { method: 'POST', body: { kind: kind.value, body: text.value.trim(), ...(next.value ? { nextFollowupAt: new Date(next.value).toISOString() } : {}) } }); crm.toast('Logged'); renderLead(id); }) }, 'Save'))) : null;
  // AI help (the person's own AI key)
  const aiOut = h('div', {});
  const lang = h('select', {}, h('option', { value: 'hinglish' }, 'Hinglish'), h('option', { value: 'en' }, 'English'), h('option', { value: 'hi' }, 'हिंदी'));
  const chan = h('select', {}, h('option', { value: 'whatsapp' }, 'WhatsApp'), h('option', { value: 'email' }, 'Email'));
  const askAi = (task) => safe(async () => {
    aiOut.replaceChildren(h('p', { class: 'muted' }, 'AI is thinking…'));
    const r = await api(`/leads/${id}/ai`, { method: 'POST', body: { task, language: lang.value, channel: chan.value } });
    if (task === 'score') { crm.toast(`Score: ${r.score}`); return renderLead(id); }
    const ta = h('textarea', { style: 'min-height:120px' }, r.text);
    aiOut.replaceChildren(ta, r.advisory ? h('p', { class: 'muted' }, r.advisory) : null, h('div', { class: 'row' }, h('button', { onclick: () => crm.copy(ta.value) }, 'Copy'),
      task === 'reply' && chan.value === 'whatsapp' && l.phone ? h('button', { class: 'primary', onclick: () => crm.external(`https://wa.me/${l.phone.replace(/\D/g, '')}?text=${encodeURIComponent(ta.value)}`) }, 'Open in WhatsApp') : null));
  });
  const aiBox = can('ai.use') ? h('div', { class: 'card' }, h('b', {}, '✨ AI help'), h('p', { class: 'muted', style: 'margin:4px 0' }, 'Uses your own AI key. Read before sending.'),
    h('div', { class: 'row' }, h('button', { onclick: askAi('summary') }, 'Summary + next step'), h('button', { onclick: askAi('score') }, 'Score'), lang, chan, h('button', { onclick: askAi('reply') }, 'Draft follow-up')), aiOut) : null;
  const tl = h('div', { class: 'card' }, h('b', {}, 'Timeline'), h('div', { class: 'tl', style: 'margin-top:8px' }, l.activities.map((a) => h('div', { class: 'it' },
    h('div', { class: 'k' }, `${actLabel(a)} · ${day(a.at)}${a.byUser ? ` · ${personName(a.byUser)}` : ''}`), a.body ? h('div', { style: 'white-space:pre-wrap' }, a.body) : null))));
  root.replaceChildren(top, h('div', { class: 'grid2' }, h('div', {}, facts, log), h('div', {}, aiBox, tl)));

  function editLead() {
    const { nodes, read } = leadFormFields(l);
    dialog('Edit lead', nodes, async () => { const b = read(); delete b.message; await api(`/leads/${id}`, { method: 'PATCH', body: { ...b, message: l.message } }); crm.toast('Saved'); renderLead(id); });
  }
  function wonLead() {
    dialog('Won → customer', h('p', {}, `Make "${l.company || l.name}" a customer (with this phone and email) and move the lead to Won?`), async () => {
      const r = await api(`/leads/${id}/won`, { method: 'POST', body: {} });
      crm.toast(`Customer ${r.customer.code} made`);
      renderLead(id);
    }, 'Make customer');
  }
}
const actLabel = (a) => ({ created: '🆕 Came in', again: '🔁 Came again', assigned: `👤 Given to ${a.detail?.to ? personName(a.detail.to) : 'nobody'}`, stage: `➡️ ${stageOf(a.detail?.to).label}`, won: '🏆 Won', lost: '✖ Lost',
  call: '📞 Call', whatsapp: '💬 WhatsApp', email: '✉️ Email', meeting: '🤝 Meeting', note: '📝 Note', followup: '⏰ Follow-up set', escalated: '⚠️ Follow-up missed: told the manager', customer: `✓ Customer ${a.detail?.code || ''}` })[a.kind] || a.kind;

// ------------------------------------------------------------ Lead Sources (marketplace)
let srcQuery = '';
async function renderSources() {
  const r = await api('/sources');
  const fb = (/^\/sources\/fb-([a-z_]+)/.exec(currentPath) || [])[1] || null;   // back from Facebook's window
  const mine = (kind) => r.sources.filter((s) => s.kind === kind);
  const badge = (c) => {
    const have = mine(c.kind).length;
    if (have) return h('span', { class: 'tag', style: 'background:#dcfce7;color:#166534' }, `✓ Connected${have > 1 ? ` (${have})` : ''}`);
    if (c.status === 'guide') return h('span', { class: 'tag' }, `Guide only · via ${c.via || 'webhook / email'}`);
    if (c.status === 'needs_meta_review') return h('span', { class: 'tag' }, 'Available · needs Meta\'s approval of One');
    return h('span', { class: 'tag', style: 'background:#dbeafe;color:#1e3a8a' }, 'Available');
  };
  const card = (c) => {
    const have = mine(c.kind);
    const add = c.addable && meta.me.canManage && !(['whatsapp', 'email', 'facebook', 'email_rules'].includes(c.kind) && have.length);
    return h('div', { class: 'sc' }, h('h4', {}, c.icon, ' ', c.name), badge(c), h('p', { class: 'muted', style: 'margin:6px 0' }, c.how),
      h('details', {}, h('summary', { class: 'muted' }, 'How to set it up'), h('ol', {}, c.steps.map((st) => h('li', {}, st))), c.docs ? h('p', {}, h('span', { class: 'muted' }, 'Docs: '), h('span', { class: 'mono' }, c.docs)) : null),
      h('div', { class: 'row' }, add ? h('button', { class: 'primary', onclick: () => addSource(c) }, c.kind === 'facebook' ? 'Connect with Facebook' : c.kind === 'csv' ? 'Import a CSV' : 'Add') : null,
        c.kind === 'csv' && meta.me.canManage && have.length ? h('button', { onclick: () => addSource(c) }, 'Import a CSV') : null,
        c.kind === 'form' ? h('button', { onclick: () => go('/settings') }, 'Forms') : null,
        c.status === 'guide' && meta.me.canManage ? h('button', { onclick: () => addSource(r.catalog.find((x) => x.kind === (/email/.test(c.via || '') ? 'email_rules' : 'webhook'))) }, /email/.test(c.via || '') ? 'Set up lead emails' : 'Make a webhook link') : null));
  };
  const list = r.sources.length ? h('div', { class: 'card', style: 'padding:0;overflow:auto' }, h('table', { class: 'srcs' }, h('thead', {}, h('tr', {}, h('th', {}, 'Source'), h('th', {}, 'Status'), h('th', { class: 'hide-sm' }, 'Last lead'), h('th', { class: 'hide-sm' }, 'Leads'), h('th', {}))),
    h('tbody', {}, r.sources.map((s) => h('tr', {}, h('td', {}, h('b', {}, s.name), h('div', { class: 'muted', style: 'font-size:.8rem' }, SRC[s.kind] || s.kind), s.url ? h('div', { class: 'mono muted wrap' }, s.url, '?token=•••') : null),
      h('td', {}, s.enabled ? (s.lastError ? h('span', { class: 'hot' }, '⚠ ', s.lastError) : h('span', { style: 'color:#16a34a' }, '● On')) : h('span', { class: 'muted' }, 'Off'),
        s.lastTestAt ? h('div', { class: 'muted', style: 'font-size:.8rem' }, `Test received ${day(s.lastTestAt)}`) : null),
      h('td', { class: 'hide-sm' }, day(s.lastLeadAt) || '—'), h('td', { class: 'hide-sm' }, String(s.leads)),
      h('td', {}, meta.me.canManage ? h('div', { class: 'row' },
        h('button', { onclick: safe(async () => { await api(`/sources/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } }); renderSources(); }) }, s.enabled ? 'Turn off' : 'Turn on'),
        h('button', { onclick: () => (s.kind === 'email_rules' ? mailRules(s) : sourceSettings(s)) }, s.kind === 'email_rules' ? 'Rules' : 'Settings'),
        HOOKS.includes(s.kind) ? h('button', { onclick: safe(async () => { const x = await api(`/sources/${s.id}/test`, { method: 'POST', body: {} }); testResult(s, x); }) }, 'Test') : null,
        HOOKS.includes(s.kind) ? h('button', { onclick: safe(async () => { if (!confirm('Make a new link? The old one stops working.')) return; const x = await api(`/sources/${s.id}/rotate`, { method: 'POST', body: {} }); showSecret('New link', x.url, null, x.key, s.kind); }) }, 'New link') : null,
        s.kind === 'indiamart' ? h('button', { onclick: () => indiamartKey(s) }, s.hasSecret ? 'Change key' : 'Add key') : null,
        s.kind === 'indiamart' && s.hasSecret ? h('button', { onclick: safe(async () => { const x = await api(`/sources/${s.id}/pull`, { method: 'POST', body: {} }); crm.toast(x.ok ? `Read ${x.read ?? 0}, new ${x.added ?? 0}` : x.message, !x.ok); renderSources(); }) }, 'Read now') : null,
        h('button', { onclick: safe(async () => { if (!confirm(`Remove "${s.name}"? Leads already in stay.`)) return; await api(`/sources/${s.id}`, { method: 'DELETE' }); renderSources(); }) }, 'Remove')) : null)))))) : null;
  const pages = r.facebookPages.length ? h('div', { class: 'card' }, h('b', {}, 'Facebook Pages sending lead ads'), r.facebookPages.map((p) => h('div', { class: 'row' }, '📣 ', p.name, h('span', { class: 'muted' }, ` · ${p.status}`),
    meta.me.canManage ? h('button', { class: 'right', onclick: safe(async () => { if (!confirm(`Stop lead ads from ${p.name}?`)) return; await api(`/facebook/pages/${p.pageId}`, { method: 'DELETE' }); renderSources(); }) }, 'Disconnect') : null))) : null;
  const check = r.toCheck && meta.me.canManage ? h('div', { class: 'notice' }, `📨 ${r.toCheck} lead email${r.toCheck > 1 ? 's' : ''} could not be read. `, h('button', { onclick: () => toCheck() }, 'To check')) : null;
  const search = h('input', { class: 'search', placeholder: 'Search a source (IndiaMART, Google, calls, 99acres…)', value: srcQuery, style: 'max-width:420px;width:100%' });
  const cardsBox = h('div');
  const drawCards = () => {
    const q = srcQuery.trim().toLowerCase();
    const hit = (c) => !q || `${c.name} ${c.how} ${c.kind}`.toLowerCase().includes(q);
    cardsBox.replaceChildren(...r.groups.map(([g, title]) => { const cs = r.catalog.filter((c) => c.group === g && hit(c)); return cs.length ? h('div', {}, h('h3', {}, title), h('div', { class: 'cards' }, cs.map(card))) : null; }).filter(Boolean),
      ...(r.catalog.some(hit) ? [] : [h('p', { class: 'muted' }, 'Not in the list? Almost any app can send leads to a Webhook link (directly or through Pabbly / Zapier / Make), or by email.')]));
  };
  search.oninput = () => { srcQuery = search.value; drawCards(); };
  drawCards();
  root.replaceChildren(h('div', { class: 'row' }, h('button', { onclick: () => go('/') }, '←'), h('div', {}, h('h2', {}, 'Lead sources'), h('p', { class: 'sub' }, 'Connect where your enquiries come from. New leads go to the right person by your rules.'))),
    fb ? h('div', { class: 'notice' }, ({ ok: 'Facebook connected: your Pages\' lead forms now come in here.', cancelled: 'Facebook window closed before finishing.', expired: 'That took too long. Press Connect with Facebook again.', unavailable: 'Facebook lead ads are not switched on for One yet.', error: 'Facebook did not finish. Try again.', no_app: 'Add the Leads app first.' })[fb] || '') : null,
    check, list, pages, h('p', {}, search), cardsBox);
}
function testResult(s, x) {
  const l = x.leads[0];
  dialog(`Test: ${s.name}`, h('div', {}, h('p', { class: 'muted' }, 'One read a sample request from this provider with your field mapping. Nothing was saved.'),
    x.test ? h('div', { class: 'notice' }, 'This sample is marked as a test by the provider: real tests are answered and not saved as leads.') : null,
    l ? h('div', { class: 'card' }, h('div', {}, h('b', {}, 'Name: '), l.name || '—'), h('div', {}, h('b', {}, 'Phone: '), l.phone || '—'), h('div', {}, h('b', {}, 'Email: '), l.email || '—'),
      h('div', {}, h('b', {}, 'Company / city: '), [l.company, l.city].filter(Boolean).join(' · ') || '—'), h('div', {}, h('b', {}, 'Product / message: '), [l.productName, l.message].filter(Boolean).join(' · ') || '—'),
      l.custom && l.custom._extra ? h('div', { class: 'muted' }, 'Other fields: ', Object.entries(l.custom._extra).map(([k, v]) => `${k}: ${v}`).join(', ')) : null) : h('p', { class: 'hot' }, 'No lead could be read from the sample (check the mapping).'),
    h('details', {}, h('summary', {}, 'The sample request'), h('pre', { class: 'mono card', style: 'white-space:pre-wrap' }, JSON.stringify(x.sample.body || x.sample.query, null, 2)))), null);
}
async function toCheck() {
  const r = await api('/mail-review');
  const box = h('div', {}, r.data.length ? r.data.map((m) => {
    const name = h('input', { placeholder: 'Name', value: m.fromName || '' }); const phone = h('input', { placeholder: 'Phone' }); const email = h('input', { placeholder: 'Email' }); const city = h('input', { placeholder: 'City' });
    return h('div', { class: 'card', style: 'margin-bottom:8px' }, h('b', {}, m.subject), h('div', { class: 'muted' }, m.from, ' · ', m.reason),
      h('details', {}, h('summary', {}, 'The mail'), h('pre', { class: 'mono', style: 'white-space:pre-wrap;max-height:220px;overflow:auto' }, m.text)),
      h('div', { class: 'form' }, name, phone, email, city),
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: safe(async () => { await api(`/mail-review/${m.id}`, { method: 'POST', body: { action: 'lead', name: name.value, phone: phone.value, email: email.value, city: city.value } }); crm.toast('Lead made'); toCheck(); }) }, 'Make lead'),
        h('button', { onclick: safe(async () => { await api(`/mail-review/${m.id}`, { method: 'POST', body: { action: 'dismiss' } }); toCheck(); }) }, 'Not a lead')));
  }) : h('p', { class: 'muted' }, 'Nothing to check.'));
  dialog('Lead emails to check', box, null);
}
function mailRules(s) {
  const rows = (s.config.rules || []).map((r) => ({ ...r }));
  const box = h('div');
  const draw = () => box.replaceChildren(...rows.map((r, i) => {
    const prov = h('select', {}, h('option', { value: '' }, 'Any sender'), PORTALS.map(([k, n]) => h('option', { value: k }, n))); prov.value = r.provider || '';
    const from = h('input', { placeholder: 'Sender contains (optional)', value: r.from || '' }); const subj = h('input', { placeholder: 'Subject contains (optional)', value: r.subject || '' });
    prov.onchange = () => { r.provider = prov.value || null; }; from.oninput = () => { r.from = from.value.trim() || null; }; subj.oninput = () => { r.subject = subj.value.trim() || null; };
    return h('div', { class: 'card', style: 'margin-bottom:6px' }, h('div', { class: 'form' }, prov, from, subj), h('button', { onclick: () => { rows.splice(i, 1); draw(); } }, 'Remove'));
  }), h('div', { class: 'row' }, h('button', { onclick: () => { rows.push({ provider: 'indiamart' }); draw(); } }, '+ Add a rule'),
    h('button', { onclick: () => { for (const [k] of PORTALS) if (!rows.some((r) => r.provider === k)) rows.push({ provider: k }); draw(); } }, '+ All portals')));
  draw();
  dialog('Which mails become leads', h('div', {}, h('p', { class: 'muted' }, 'A new mail in your connected mailbox that matches any rule is read: name, phone, email, city and requirement. Mails without a phone or email wait in "To check". The mail\'s words are never instructions to One.'), box),
    async () => { await api(`/sources/${s.id}`, { method: 'PATCH', body: { config: { ...s.config, rules: rows.filter((r) => r.provider || r.from || r.subject) } } }); crm.toast('Saved'); renderSources(); });
}
function showSecret(title, url, secret, key, kind = 'webhook') {
  const box = h('div', {}, h('p', {}, 'Copy it now: for safety One shows it only once.'), h('p', { class: 'mono card wrap' }, url), h('button', { onclick: () => crm.copy(url) }, 'Copy link'),
    key ? h('div', {}, h('p', {}, 'Key (paste it in Google Ads as the webhook key):'), h('p', { class: 'mono card wrap' }, key), h('button', { onclick: () => crm.copy(key) }, 'Copy key')) : null,
    kind !== 'webhook' ? h('p', { class: 'muted' }, 'Then follow the steps on the card, and press Test on the source to see how a sample is read.') : null,
    secret ? h('div', {}, h('p', {}, 'Signing secret (for X-One-Signature: t=<unix time>,v1=<HMAC-SHA256 of "t.body">):'), h('p', { class: 'mono card' }, secret), h('button', { onclick: () => crm.copy(secret) }, 'Copy secret')) : null,
    h('details', {}, h('summary', {}, 'Example'), h('pre', { class: 'mono card', style: 'white-space:pre-wrap' }, `curl -X POST '${url}' -H 'content-type: application/json' -d '{"name":"Ravi","phone":"9876543210","product":"Paint","message":"Need a quote"}'`)));
  dialog(title, box, null);
}
const addSource = safe(async (c) => {
  if (c.kind === 'facebook') { const x = await api('/facebook/connect'); if (!x.available) return crm.toast('Facebook lead ads are not switched on for One yet (the platform owner has to finish Meta\'s setup).', true); crm.external(x.url); return; }
  if (c.kind === 'csv') return csvImport();
  if (c.kind === 'webhook') {
    const name = h('input', { value: 'Website' }); const signed = h('input', { type: 'checkbox', style: 'width:auto' });
    dialog('Add a webhook link', h('div', { class: 'form' }, h('label', {}, 'Name'), name, h('label', {}, signed, ' Require a signature (X-One-Signature) — for your own server; Pabbly / Zapier usually leave this off')), async () => {
      const x = await api('/sources', { method: 'POST', body: { kind: 'webhook', name: name.value.trim() || 'Webhook', signed: signed.checked } });
      showSecret('Your webhook link', x.url, x.signingSecret); renderSources();
    }, 'Make link');
    return;
  }
  if (c.kind === 'call') {
    const prov = h('select', {}, [['exotel', 'Exotel'], ['myoperator', 'MyOperator'], ['knowlarity', 'Knowlarity'], ['servetel', 'Servetel'], ['other', 'Other']].map(([k, n]) => h('option', { value: k }, n)));
    const field = h('input', { placeholder: 'Caller number field (only if One cannot find it)' });
    dialog('Calls become leads', h('div', { class: 'form' }, h('label', {}, 'Your call provider'), prov, h('label', {}, 'Caller number field (optional)'), field), async () => {
      const x = await api('/sources', { method: 'POST', body: { kind: 'call', name: `Calls (${prov.selectedOptions[0].textContent})`, config: { provider: prov.value, callerField: field.value.trim() || null } } });
      showSecret('Your call link', x.url, null, null, 'call'); renderSources();
    }, 'Make link');
    return;
  }
  if (c.kind === 'email_rules') {
    const x = await api('/sources', { method: 'POST', body: { kind: 'email_rules', config: { rules: PORTALS.map(([k]) => ({ provider: k })) } } });
    crm.toast('Added: mails from the portals become leads. Change the rules any time.'); await renderSources();
    mailRules({ id: x.id, config: { rules: PORTALS.map(([k]) => ({ provider: k })) } });
    return;
  }
  const x = await api('/sources', { method: 'POST', body: { kind: c.kind } });
  if (x.url) { showSecret(`${c.name}: your link`, x.url, null, x.key, c.kind); renderSources(); return; }
  crm.toast('Added'); renderSources();
  if (c.kind === 'indiamart') indiamartKey({ id: x.id });
});
function indiamartKey(s) {
  const key = h('input', { placeholder: 'IndiaMART Pull API key', autocomplete: 'off' });
  dialog('IndiaMART Pull API key', h('div', { class: 'form' }, h('p', { class: 'muted' }, 'IndiaMART seller panel → Lead Manager → ⋮ → Import/Export Leads → Pull API (paid plan). The key comes to your email. One keeps it locked (encrypted).'), key),
    async () => { await api(`/sources/${s.id}/key`, { method: 'POST', body: { key: key.value.trim() } }); crm.toast('Saved. New leads come within ~5 minutes.'); renderSources(); });
}
function sourceSettings(s) {
  const map = h('textarea', { placeholder: 'their_field = name / phone / email / company / city / message / product / value / custom.<your field> / ignore' },
    Object.entries(s.config.mapping || {}).map(([k, v]) => `${k} = ${v}`).join('\n'));
  const d = s.config.defaults || {};
  const user = h('select', {}, h('option', { value: '' }, 'By the rules'), meta.people.map((p) => h('option', { value: p.id }, p.name))); user.value = d.userId || '';
  const team = h('select', {}, h('option', { value: '' }, '—'), meta.teams.map((t) => h('option', { value: t.id }, t.name))); team.value = d.teamId || '';
  const stage = h('select', {}, h('option', { value: '' }, 'First stage'), meta.stages.filter((x) => x.kind === 'open').map((x) => h('option', { value: x.key }, x.label))); stage.value = d.stage || '';
  dialog(`${s.name}: settings`, h('div', { class: 'form' }, h('label', {}, 'Field names (one per line, only if theirs differ)'), map,
    h('label', {}, 'Give its leads to'), user, h('label', {}, 'Else to this team (round-robin)'), team, h('label', {}, 'Start in stage'), stage), async () => {
    const mapping = {};
    for (const line of map.value.split('\n')) { const [k, v] = line.split('=').map((x) => x.trim()); if (k && v) mapping[k] = v; }
    await api(`/sources/${s.id}`, { method: 'PATCH', body: { config: { mapping, defaults: { userId: user.value || null, teamId: team.value || null, stage: stage.value || null } } } });
    crm.toast('Saved'); renderSources();
  });
}
function csvImport() {
  const file = h('input', { type: 'file', accept: '.csv,text/csv' });
  const out = h('div', {});
  let csv = '';
  let mapping = {};
  const preview = safe(async () => {
    const r = await api('/csv/preview', { method: 'POST', body: { csv, mapping } });
    const sel = (hd) => { const s = h('select', { onchange: () => { mapping[hd] = s.value; } }, ['', 'name', 'phone', 'email', 'company', 'city', 'message', 'product', 'value', 'tags', 'ignore', ...meta.fields.map((f) => `custom.${f.key}`)].map((v) => h('option', { value: v }, v || 'auto'))); s.value = mapping[hd] || ''; return s; };
    out.replaceChildren(h('p', {}, `${r.total} rows · ${r.duplicates} already in (they will be added to those leads) · ${r.empty} empty`),
      h('div', { class: 'form' }, r.headers.map((hd) => h('div', { class: 'row' }, h('span', { style: 'min-width:120px' }, hd), '→', sel(hd)))), h('button', { onclick: preview }, 'Check again'),
      h('table', {}, h('tbody', {}, r.preview.slice(0, 8).map((p) => h('tr', {}, h('td', {}, p.name || '—'), h('td', {}, p.phone || p.email || ''), h('td', {}, p.duplicate ? h('span', { class: 'tag' }, 'already in') : ''))))));
  });
  file.onchange = () => { const f = file.files[0]; if (!f) return; if (f.size > 5_000_000) return crm.toast('Up to 5 MB', true); const rd = new FileReader(); rd.onload = () => { csv = String(rd.result); preview(); }; rd.readAsText(f); };
  dialog('Import leads from a CSV', h('div', {}, h('p', { class: 'muted' }, 'First row = column names. Common names (name, mobile, email, city…) are matched for you.'), file, out), async () => {
    if (!csv) { crm.toast('Choose a file', true); return false; }
    const r = await api('/csv/import', { method: 'POST', body: { csv, mapping } });
    crm.toast(`Added ${r.added}, already in ${r.again}, skipped ${r.skipped}`); renderSources();
  }, 'Import');
}

// ------------------------------------------------------------ Settings: stages, own fields, forms, rules
async function renderSettings() {
  if (!meta.me.canManage) { root.replaceChildren(h('p', {}, 'Only people with "Lead sources, rules, stages and forms" can change these.')); return; }
  const [forms, rules] = await Promise.all([api('/forms'), api('/rules')]);
  // stages
  const st = meta.stages.map((s) => ({ ...s }));
  const stBox = h('div', {});
  const drawStages = () => stBox.replaceChildren(st.map((s, i) => h('div', { class: 'row' },
    h('input', { value: s.label, style: 'max-width:160px', oninput: (e) => { s.label = e.target.value; } }),
    h('select', { onchange: (e) => { s.kind = e.target.value; } }, ['open', 'won', 'lost'].map((k) => h('option', { value: k, selected: s.kind === k }, k))),
    h('input', { type: 'color', value: s.color || '#888888', style: 'width:44px', oninput: (e) => { s.color = e.target.value; } }),
    h('button', { disabled: i === 0, onclick: () => { [st[i - 1], st[i]] = [st[i], st[i - 1]]; drawStages(); } }, '↑'),
    h('button', { onclick: () => { st.splice(i, 1); drawStages(); } }, '✕'))),
    h('button', { onclick: () => { const label = prompt('New stage name'); if (label) { st.splice(st.findIndex((x) => x.kind !== 'open'), 0, { key: label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 29) || `s${Date.now() % 1000}`, label, kind: 'open', color: '#7c3aed' }); drawStages(); } } }, '+ Stage'),
    h('button', { class: 'primary', onclick: safe(async () => { await api('/stages', { method: 'PUT', body: st.map((s) => ({ key: /^[a-z]/.test(s.key) ? s.key : `s_${s.key}`, label: s.label, kind: s.kind, color: s.color || null })) }); crm.toast('Stages saved'); await loadMeta(); }) }, 'Save stages'));
  drawStages();
  // own fields
  const fields = h('div', {}, meta.fields.map((f) => h('div', { class: 'row' }, h('b', {}, f.label), h('span', { class: 'muted' }, ` ${f.type}${f.required ? ' · required' : ''} · key ${f.key}`),
    h('button', { class: 'right', onclick: safe(async () => { if (!confirm(`Remove the field "${f.label}"? Values already saved stay on leads.`)) return; await api(`/fields/${f.key}`, { method: 'DELETE' }); await loadMeta(); renderSettings(); }) }, 'Remove'))),
    h('button', { onclick: addField }, '+ Field'));
  // forms
  const formList = h('div', {}, forms.data.map((f) => h('div', { class: 'card', style: 'margin-bottom:8px' }, h('b', {}, f.name), f.public ? h('span', { class: 'tag' }, 'public') : null,
    h('div', { class: 'mono muted' }, f.link), h('div', { class: 'row' }, h('button', { onclick: () => crm.copy(f.link) }, 'Copy link'), h('button', { onclick: () => crm.external(f.link) }, 'Open'),
      h('button', { onclick: () => crm.copy(`<iframe src="${f.link}" style="width:100%;max-width:560px;height:640px;border:0" title="${f.name.replace(/"/g, '')}"></iframe>`) }, 'Copy website snippet'),
      h('button', { onclick: () => editForm(f) }, 'Edit'), h('button', { onclick: safe(async () => { if (!confirm('Delete this form? Its link stops working.')) return; await api(`/forms/${f.id}`, { method: 'DELETE' }); renderSettings(); }) }, 'Delete')))),
    h('button', { onclick: () => editForm(null) }, '+ Form'));
  // rules
  const ruleList = h('div', {}, rules.data.length ? rules.data.map((r) => h('div', { class: 'card', style: 'margin-bottom:8px' }, h('b', {}, r.name), r.enabled ? null : h('span', { class: 'tag' }, 'off'),
    h('div', { class: 'muted' }, ruleText(r)), h('div', { class: 'row' }, h('button', { onclick: () => editRule(r) }, 'Edit'), h('button', { onclick: safe(async () => { await api(`/rules/${r.id}`, { method: 'DELETE' }); renderSettings(); }) }, 'Delete')))) : h('p', { class: 'muted' }, 'No rules yet: new leads go to the source\'s person / team, else stay with nobody for a manager to give.'),
    h('button', { onclick: () => editRule(null) }, '+ Rule'));
  const esc = h('input', { type: 'number', min: '1', max: '168', value: meta.settings.escalateAfterHours, style: 'max-width:90px' });
  root.replaceChildren(h('div', { class: 'row' }, h('button', { onclick: () => go('/') }, '←'), h('h2', {}, 'Leads settings')),
    h('div', { class: 'grid2' },
      h('div', {}, h('div', { class: 'card' }, h('h3', {}, 'Pipeline stages'), h('p', { class: 'muted' }, 'Keep one Won and one Lost stage.'), stBox),
        h('div', { class: 'card', style: 'margin-top:10px' }, h('h3', {}, 'Follow-ups'), h('div', { class: 'row' }, 'Tell the person above if a follow-up is late by', esc, 'hours',
          h('button', { onclick: safe(async () => { await api('/settings', { method: 'PUT', body: { escalateAfterHours: Number(esc.value) } }); crm.toast('Saved'); }) }, 'Save'))),
        h('div', { class: 'card', style: 'margin-top:10px' }, h('h3', {}, 'Your own fields'), h('p', { class: 'muted' }, 'Ask what matters to your business (budget, site type, visit date…). They show on leads and in forms.'), fields)),
      h('div', {}, h('div', { class: 'card' }, h('h3', {}, 'Assignment rules'), h('p', { class: 'muted' }, 'The first rule that matches gives the lead to its team (round-robin or the least busy) or people.'), ruleList),
        h('div', { class: 'card', style: 'margin-top:10px' }, h('h3', {}, 'Web forms'), h('p', { class: 'muted' }, 'Share the link (WhatsApp, Instagram bio, QR) or put the snippet on your website.'), formList))));
}
function ruleText(r) {
  const c = r.conditions || {}; const bits = [];
  if (c.sources?.length) bits.push(`source ${c.sources.map((s) => SRC[s] || s).join(' / ')}`);
  if (c.productWords?.length) bits.push(`product has "${c.productWords.join('" or "')}"`);
  if (c.cities?.length) bits.push(`city ${c.cities.join(' / ')}`);
  if (c.field) bits.push(`${c.field.key} is ${c.field.values.join(' / ')}`);
  const to = r.userIds?.length ? r.userIds.map(personName).join(', ') : (meta.teams.find((t) => t.id === r.teamId)?.name || 'team');
  return `${bits.length ? `If ${bits.join(' and ')}` : 'Every lead'} → ${to} (${r.method === 'least_load' ? 'least busy' : 'round-robin'})`;
}
function editRule(r) {
  const c = r?.conditions || {};
  const name = h('input', { value: r?.name || '' });
  const sources = h('input', { value: (c.sources || []).join(', '), placeholder: 'indiamart, indiamart_push, facebook, google_ads, justdial, call, typeform, webhook, form, whatsapp, csv, email, email_rules, manual' });
  const words = h('input', { value: (c.productWords || []).join(', '), placeholder: 'paint, primer' });
  const cities = h('input', { value: (c.cities || []).join(', '), placeholder: 'Delhi, Noida' });
  const team = h('select', {}, h('option', { value: '' }, '— or pick people below —'), meta.teams.map((t) => h('option', { value: t.id }, t.name))); team.value = r?.teamId || '';
  const people = h('select', { multiple: true, size: Math.min(6, meta.people.length || 1) }, meta.people.map((p) => h('option', { value: p.id, selected: (r?.userIds || []).includes(p.id) }, p.name)));
  const method = h('select', {}, h('option', { value: 'round_robin' }, 'Round-robin (one by one)'), h('option', { value: 'least_load' }, 'Least busy (fewest open leads)')); method.value = r?.method || 'round_robin';
  const enabled = h('input', { type: 'checkbox', checked: r ? r.enabled : true, style: 'width:auto' });
  const list = (el) => el.value.split(',').map((s) => s.trim()).filter(Boolean);
  dialog(r ? 'Edit rule' : 'New rule', h('div', { class: 'form' }, h('label', {}, 'Name'), name, h('label', {}, 'Source is (empty = any)'), sources, h('label', {}, 'Product contains (empty = any)'), words,
    h('label', {}, 'City is (empty = any)'), cities, h('label', {}, 'Give to team'), team, h('label', {}, 'Or these people'), people, h('label', {}, 'How'), method, h('label', {}, enabled, ' On')), async () => {
    const conditions = {};
    if (list(sources).length) conditions.sources = list(sources); if (list(words).length) conditions.productWords = list(words); if (list(cities).length) conditions.cities = list(cities);
    const body = { name: name.value.trim() || 'Rule', enabled: enabled.checked, conditions, teamId: team.value || null, userIds: [...people.selectedOptions].map((o) => o.value), method: method.value };
    if (r) await api(`/rules/${r.id}`, { method: 'PUT', body }); else await api('/rules', { method: 'POST', body });
    crm.toast('Rule saved'); renderSettings();
  });
}
function addField() {
  const label = h('input', { placeholder: 'e.g. Site type' });
  const type = h('select', {}, ['text', 'number', 'phone', 'email', 'dropdown', 'multiselect', 'date', 'photo', 'location', 'checkbox'].map((t) => h('option', {}, t)));
  const options = h('input', { placeholder: 'Choices, comma separated (dropdown / multi-select)' });
  const req = h('input', { type: 'checkbox', style: 'width:auto' });
  dialog('New field', h('div', { class: 'form' }, h('label', {}, 'Label'), label, h('label', {}, 'Type'), type, h('label', {}, 'Choices'), options, h('label', {}, req, ' Required in forms')), async () => {
    const key = label.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40);
    if (key.length < 2) { crm.toast('Give the field a name', true); return false; }
    await api('/fields', { method: 'POST', body: { key, label: label.value.trim(), type: type.value, options: options.value ? options.value.split(',').map((s) => s.trim()).filter(Boolean) : undefined, required: req.checked } });
    await loadMeta(); renderSettings();
  });
}
function editForm(f) {
  const name = h('input', { value: f?.name || 'Website enquiry' });
  const title = h('input', { value: f?.title || '', placeholder: 'Heading people see' });
  const intro = h('input', { value: f?.intro || '' });
  const thanks = h('input', { value: f?.thank_you || '', placeholder: 'Shown after sending' });
  const chosen = new Set(f?.field_keys || ['name', 'phone', 'message']);
  const all = [...meta.builtinFormFields.map((k) => [k, k[0].toUpperCase() + k.slice(1)]), ...meta.fields.map((x) => [x.key, x.label])];
  const boxes = all.map(([k, lab]) => { const b = h('input', { type: 'checkbox', checked: chosen.has(k), style: 'width:auto' }); return [k, h('label', {}, b, ` ${lab}`), b]; });
  dialog(f ? 'Edit form' : 'New form', h('div', { class: 'form' }, h('label', {}, 'Name (for you)'), name, h('label', {}, 'Heading'), title, h('label', {}, 'Intro'), intro, h('label', {}, 'Thank-you message'), thanks,
    h('label', {}, 'Fields'), boxes.map(([, el]) => el)), async () => {
    const body = { name: name.value.trim() || 'Form', title: title.value.trim() || null, intro: intro.value.trim() || null, thankYou: thanks.value.trim() || null, fieldKeys: boxes.filter(([, , b]) => b.checked).map(([k]) => k), public: true, productId: null };
    if (!body.fieldKeys.includes('name')) body.fieldKeys.unshift('name');
    if (f) await api(`/forms/${f.id}`, { method: 'PUT', body }); else await api('/forms', { method: 'POST', body });
    crm.toast('Form saved'); renderSettings();
  });
}

await render();
