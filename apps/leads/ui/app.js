// Leads app UI (N4). Runs in the shell's sandboxed frame; everything goes through window.crm (contract in
// apps/web/lib/appFrame.ts) and reaches only this app's routes. Pages: leads (list / pipeline), one lead, Lead Sources,
// Forms (many web forms, builder with conditional fields and live preview), Settings (stages, own fields, assignment rules).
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
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}.form label{display:block;margin-top:10px;font-weight:600;font-size:.9rem}.form input,.form select,.form textarea{width:100%;box-sizing:border-box}.form input[type=checkbox],.form input[type=radio]{width:auto;margin-right:6px}
textarea{font:inherit;min-height:70px}.tl{border-left:2px solid var(--line);margin-left:6px;padding-left:12px}.tl .it{margin-bottom:10px}.tl .k{font-size:.78rem;color:var(--muted)}
.wrap{word-break:break-all}.srcs .row{flex-wrap:wrap;gap:6px}.srcs .row button{white-space:nowrap}@media(max-width:760px){.srcs td:first-child{min-width:110px}.srcs .row button{padding:6px 10px;min-height:34px}}.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:10px}.sc{border:1px solid var(--line);border-radius:12px;padding:12px;background:var(--surface)}.sc h4{margin:0 0 6px}
.overlay{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-start;justify-content:center;padding:20px 8px;overflow:auto;z-index:10}.dialog{background:var(--surface);border-radius:14px;padding:16px;width:min(640px,100%)}
code,.mono{font-family:ui-monospace,monospace;font-size:.82rem;word-break:break-all}.tabs button.on{background:var(--accent-soft)}.hot{color:#dc2626}.warm{color:#d97706}.cold{color:#2563eb}
.actbar{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0 12px}.actbar button{min-height:38px}.bub{max-width:85%;padding:7px 10px;border-radius:12px;background:var(--soft);white-space:pre-wrap;margin:4px 0}.bub.out{margin-left:auto;background:var(--ok-soft,#dcfce7)}
.chat{max-height:300px;overflow:auto;display:flex;flex-direction:column;border:1px solid var(--line);border-radius:10px;padding:6px;margin:8px 0}.qr svg{width:180px;height:180px}
@media(max-width:760px){.grid2{grid-template-columns:1fr}.hide-sm{display:none}th,td{padding:6px 4px}.kanban{grid-auto-columns:80%}
.actbar{position:fixed;left:0;right:0;bottom:0;margin:0;padding:8px;background:var(--surface);border-top:1px solid var(--line);z-index:5;justify-content:space-around;flex-wrap:nowrap}.actbar button{flex:1;min-width:0;min-height:48px;padding:4px 2px;font-size:.8rem;white-space:nowrap;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;line-height:1.1}.actbar .ic{font-size:1.15rem}.lead-page{padding-bottom:76px}}`));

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
  if (p === '/forms') return renderForms();
  const fm = /^\/forms\/(new|[0-9a-f-]{36})$/i.exec(p);
  if (fm) return renderFormBuilder(fm[1] === 'new' ? null : fm[1]);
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
      meta.me.canManage ? h('button', { onclick: () => go('/forms') }, '📝 Forms') : null,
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
    h('p', { class: 'muted' }, 'Connect where your enquiries come from: IndiaMART, Facebook lead ads, Google Ads, your website form, a webhook link, portal emails or a CSV file. Or add one by hand.'),
    h('p', { class: 'muted', style: 'font-size:.85rem' }, 'Leads kahan se aate hain, wo jodein — ya ek lead khud daalein.'),
    h('div', { class: 'row', style: 'justify-content:center' },
      meta.me.canManage ? h('button', { class: 'primary', onclick: () => go('/sources') }, '🔌 Connect a lead source') : null,
      can('leads.write') ? h('button', { onclick: addLead }, '+ Add a lead') : null));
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
  for (const c of Object.values(custom)) c.box = h('div', {}, h('label', {}, c.x.label, c.x.required ? ' *' : '', c.x.show_if ? h('span', { class: 'muted', style: 'font-weight:400' }, ` (${condWords(c.x.show_if)})`) : null), c.el);
  const nodes = h('div', { class: 'form grid2' }, [['Name *', f.name], ['Phone', f.phone], ['Email', f.email], ['Company', f.company], ['City', f.city], ['Product / need', f.productName], ['Value (₹)', f.value]].map(([lab, el]) => h('div', {}, h('label', {}, lab), el)),
    Object.values(custom).map((c) => c.box), h('div', { style: 'grid-column:1/-1' }, h('label', {}, 'Message / notes'), f.message));
  // a field shown "only if …" appears while its condition matches (the server checks the same and drops hidden answers)
  const shown = () => { const r = read(); return [r, shownKeys(meta.fields, { ...r, ...r.custom })]; };
  const sync = () => { const [, on] = shown(); for (const [k, c] of Object.entries(custom)) c.box.hidden = !on.has(k); };
  nodes.addEventListener('input', sync); nodes.addEventListener('change', sync); sync();
  const readShown = () => { const [r, on] = shown(); for (const k of Object.keys(r.custom)) if (!on.has(k)) delete r.custom[k]; return r; };
  return { nodes, read: readShown };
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
  // call / WhatsApp / email state for this lead (each part says "not connected" when that app is not set up)
  const comms = await api(`/leads/${id}/comms`).catch(() => null);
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
  const top = h('div', { class: 'row' }, h('button', { onclick: () => go('/') }, '←'), h('div', {}, h('h2', {}, l.name, ' ', badge(l.stage)),
    h('div', { class: 'muted' }, [l.number, SRC[l.source] || l.source, l.company, l.city].filter(Boolean).join(' · '), l.score ? h('span', { class: l.score, title: l.score_reason || '' }, ` · ● ${l.score}${l.score_reason ? `: ${l.score_reason}` : ''}`) : null)),
    h('div', { class: 'right row' },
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
      task === 'reply' && chan.value === 'whatsapp' && l.phone ? h('button', { class: 'primary', onclick: () => aiSend.whatsapp(ta.value) }, '💬 Send on WhatsApp') : null,
      task === 'reply' && chan.value === 'email' && l.email ? h('button', { class: 'primary', onclick: () => aiSend.email(ta.value) }, '✉️ Send by email') : null));
  });
  const aiBox = can('ai.use') ? h('div', { class: 'card' }, h('b', {}, '✨ AI help'), h('p', { class: 'muted', style: 'margin:4px 0' }, 'Uses your own AI key. Read before sending.'),
    h('div', { class: 'row' }, h('button', { onclick: askAi('summary') }, 'Summary + next step'), h('button', { onclick: askAi('score') }, 'Score'), lang, chan, h('button', { onclick: askAi('reply') }, 'Draft follow-up')), aiOut) : null;
  let aiSend = { whatsapp: () => {}, email: () => {} };
  // one timeline: what was done here (calls, messages and mails sent from One, notes, stages, owners) and the lead's own
  // WhatsApp messages and mails (from those apps), newest first; a message sent from here shows once
  const items = l.activities.map((a) => ({ at: a.at, k: `${actLabel(a)} · ${day(a.at)}${a.byUser ? ` · ${personName(a.byUser)}` : ''}`, body: a.body, extra: a.kind === 'call' && a.detail?.recordingUrl ? (/^https:\/\/drive\.google\.com\/file\/d\//.test(a.detail.recordingUrl)
    ? h('button', { class: 'small', onclick: () => crm.external(a.detail.recordingUrl) }, '🎙️ Open recording (Google Drive)')
    : h('button', { class: 'small', onclick: () => crm.copy(a.detail.recordingUrl) }, '🎙️ Copy recording link')) : null }));
  const shown = new Set(l.activities.map((a) => a.detail?.messageId).filter(Boolean));
  for (const m of comms?.whatsapp?.messages || []) if (!shown.has(m.id)) items.push({ at: m.at, k: `💬 WhatsApp ${m.direction === 'in' ? 'from the lead' : 'sent'} · ${day(m.at)}${m.byUser ? ` · ${personName(m.byUser)}` : ''}${m.status === 'failed' ? ' · not sent' : ''}`, body: m.body });
  for (const t of comms?.email?.threads || []) for (const m of t.messages || []) if (!shown.has(m.messageId)) items.push({ at: m.date, k: `✉️ ${m.outgoing ? 'Mail sent' : 'Mail from the lead'} · ${day(m.date)}`, body: [m.subject, m.snippet].filter(Boolean).join(' — ') });
  items.sort((x, y) => new Date(y.at) - new Date(x.at));
  const tl = h('div', { class: 'card' }, h('b', {}, 'Timeline'), h('div', { class: 'tl', style: 'margin-top:8px' }, items.map((x) => h('div', { class: 'it' },
    h('div', { class: 'k' }, x.k), x.body ? h('div', { style: 'white-space:pre-wrap' }, x.body) : null, x.extra || null))));
  const act = leadActions(l, comms, id);
  const page = h('div', { class: 'lead-page' }, top, act.bar, h('div', { class: 'grid2' }, h('div', {}, facts, log), h('div', {}, aiBox, tl)));
  root.replaceChildren(page);
  aiSend = act;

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
  call: callLabel(a), whatsapp: `💬 WhatsApp${a.detail?.direction === 'out' ? ' sent' : ''}${a.detail?.error ? ' · not sent' : ''}`, email: `✉️ Email${a.detail?.direction === 'out' ? ' sent' : ''}`, meeting: '🤝 Meeting', note: '📝 Note', followup: '⏰ Follow-up set', escalated: '⚠️ Follow-up missed: told the manager', customer: `✓ Customer ${a.detail?.code || ''}`, campaign: `📣 Campaign ${a.detail?.channel === 'email' ? '(email)' : '(WhatsApp)'}` })[a.kind] || a.kind;

const OUTCOMES = [['connected', 'Spoke'], ['no_answer', 'No answer'], ['busy', 'Busy'], ['callback', 'Asked to call back'], ['not_interested', 'Not interested'], ['wrong_number', 'Wrong number']];
const OUTCOME_TEXT = { ...Object.fromEntries(OUTCOMES), failed: 'Call failed', dialing: 'Calling…' };
const mins = (s) => (s == null ? '' : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);
function callLabel(a) {
  const d = a.detail || {};
  // N12: calls synced from the person's phone (One Team app): incoming / outgoing / missed
  const how = d.source === 'phone' ? ` (${({ in: 'incoming', out: 'outgoing', missed: 'missed', rejected: 'declined' })[d.direction] || 'phone'}, phone)` : d.provider ? ` (${d.provider === 'exotel' ? 'Exotel' : d.provider})` : d.manual ? '' : '';
  return `📞 Call${how}${d.outcome || d.status ? ` · ${OUTCOME_TEXT[d.outcome] || OUTCOME_TEXT[d.status] || d.status}` : ''}${d.durationSec ? ` · ${mins(d.durationSec)}` : ''}${d.error ? ` · ${d.error}` : ''}`;
}
const onPhone = () => matchMedia('(max-width:760px)').matches;

/** The lead page's action bar: call (click-to-call / the phone / number + QR), WhatsApp, email, log a call. */
function leadActions(l, comms, id) {
  const reload = () => renderLead(id);
  const w = comms?.whatsapp || { connected: false }, e = comms?.email || { connected: false }, c = comms?.call || {};
  const canWrite = can('leads.write');

  function logCall(prefill = {}) {
    const outcome = h('select', {}, OUTCOMES.map(([v, t]) => h('option', { value: v }, t))); if (prefill.outcome) outcome.value = prefill.outcome;
    const dur = h('input', { type: 'number', min: '0', step: '1', placeholder: 'Minutes (optional)' });
    const note = h('textarea', { placeholder: 'What was said? Rough notes are fine.' });
    const next = h('input', { type: 'datetime-local' });
    const tidy = can('ai.use') ? h('button', { onclick: safe(async () => { if (!note.value.trim()) return crm.toast('Write your notes first', true); tidy.disabled = true;
      try { const r = await api(`/leads/${id}/ai`, { method: 'POST', body: { task: 'call_note', language: 'en', instruction: note.value.trim().slice(0, 500) } }); note.value = r.text; crm.toast('AI tidied the note: check it'); } finally { tidy.disabled = false; } }) }, '✨ Tidy with AI') : null;
    dialog('Log a call', h('div', { class: 'form' }, h('label', {}, 'How did it go?'), outcome, h('label', {}, 'How long'), dur, h('label', {}, 'Note'), note, tidy ? h('div', { class: 'row' }, tidy) : null, h('label', {}, 'Next follow-up (optional)'), next), async () => {
      await api(`/leads/${id}/call-log`, { method: 'POST', body: { outcome: outcome.value, note: note.value.trim(), ...(dur.value ? { durationMin: Number(dur.value) } : {}), ...(next.value ? { nextFollowupAt: new Date(next.value).toISOString() } : {}) } });
      crm.toast('Call logged'); reload();
    });
  }

  async function call() {
    if (c.clickToCall && canWrite) {
      const mine = h('input', { inputmode: 'tel', placeholder: 'Your phone, e.g. 98xxxxxx10', value: c.myPhone || '' });
      dialog('📞 Call through your call provider', h('div', { class: 'form' },
        h('p', {}, 'Your phone rings first. Pick up and One connects ', h('b', {}, l.name), '. The lead sees your business number, not yours.'),
        h('label', {}, 'Your phone (rings first)'), mine,
        h('p', { class: 'muted' }, 'The call, how long it lasted and the recording (if you switched it on) come on the timeline by themselves.'),
        h('div', { class: 'row' }, h('button', { onclick: () => { document.querySelector('.overlay')?.remove(); dialOwn(); } }, 'Use my phone instead'))), async () => {
        if (mine.value.trim() !== (c.myPhone || '')) await api('/me/phone', { method: 'PUT', body: { phone: mine.value.trim() } });
        const r = await api(`/leads/${id}/call`, { method: 'POST', body: {} });
        crm.toast(r.message || 'Calling…'); setTimeout(reload, 1500);
      }, 'Call now');
      return;
    }
    dialOwn();
  }
  async function dialOwn() {
    // N12: inside the One Team app the phone dials directly (crm.call); the call comes on the timeline from the call log
    if (crm.call && ctx.native) { const r = await crm.call(l.phone, { leadId: id }); if (r.status !== 200) crm.toast(r.data?.error?.message || 'Could not start the call', true); else if (canWrite && !r.data?.logged) setTimeout(() => logCall(), 800); return; }
    if (onPhone()) { crm.external(`tel:${l.phone}`); if (canWrite) setTimeout(() => logCall(), 800); return; }
    const qr = h('div', { class: 'qr' }, h('span', { class: 'muted' }, 'QR…'));
    api(`/leads/${id}/call-qr`).then((r) => { qr.innerHTML = r.svg; }).catch(() => { qr.textContent = ''; });
    dialog(`📞 ${l.name}`, h('div', {},
      h('p', { style: 'font-size:1.4rem;margin:4px 0' }, h('span', { class: 'mono', style: 'font-size:1.3rem' }, l.phone), ' ', h('button', { onclick: () => crm.copy(l.phone) }, 'Copy')),
      h('p', { class: 'muted' }, 'Scan with your phone to dial, or dial the number.'), qr,
      !c.clickToCall && can('leads.manage') ? h('p', { class: 'muted' }, 'Tip: with Exotel connected (Lead sources → Calls → Click-to-call) One can ring your phone and the lead for you.') : null),
      canWrite ? () => { setTimeout(() => logCall(), 50); } : null, 'Log the call');
  }

  function whatsapp(draft = '') {
    if (!w.connected) {
      crm.external(`https://wa.me/${l.phone.replace(/\D/g, '')}?text=${encodeURIComponent(draft || `Namaste ${l.name}, `)}`);
      if (w.app === false && can('leads.manage')) crm.toast('Add the WhatsApp Business app to send from One and keep the chat here.');
      return;
    }
    const chat = h('div', { class: 'chat' }, (w.messages || []).length ? w.messages.map((m) => h('div', { class: `bub ${m.direction === 'out' ? 'out' : ''}` }, m.body || `(${m.type})`, h('div', { class: 'muted', style: 'font-size:.72rem' }, day(m.at), m.status === 'failed' ? ' · not sent' : ''))) : h('p', { class: 'muted' }, 'No messages with this number yet.'));
    setTimeout(() => { chat.scrollTop = chat.scrollHeight; }, 0);
    const info = w.optedOut ? h('div', { class: 'notice' }, 'This number wrote STOP: no messages can be sent.') : w.windowOpen
      ? h('p', { class: 'muted' }, `They wrote recently: you can type freely until ${day(w.windowEndsAt)} (WhatsApp's 24-hour window).`)
      : h('p', { class: 'muted' }, 'More than 24 hours since they wrote (or they never wrote): WhatsApp allows only an approved template now.');
    let body, onSend;
    if (w.windowOpen && !w.optedOut) {
      const ta = h('textarea', { placeholder: 'Message', style: 'min-height:90px' }, draft);
      const ai = can('ai.use') ? h('button', { onclick: safe(async () => { ai.disabled = true; try { const r = await api(`/leads/${id}/ai`, { method: 'POST', body: { task: 'reply', language: 'hinglish', channel: 'whatsapp' } }); ta.value = r.text; } finally { ai.disabled = false; } }) }, '✨ AI draft') : null;
      body = h('div', { class: 'form' }, ta, ai ? h('div', { class: 'row' }, ai) : null);
      onSend = async () => { if (!ta.value.trim()) { crm.toast('Write a message', true); return false; } const r = await api(`/leads/${id}/whatsapp`, { method: 'POST', body: { text: ta.value.trim() } }); crm.toast(r.error ? `Not sent: ${r.error}` : 'Sent'); reload(); };
    } else if (!w.optedOut) {
      const tpls = w.templates || [];
      const sel = h('select', {}, h('option', { value: '' }, tpls.length ? 'Choose an approved template' : 'No approved template yet (WhatsApp → Templates)'), tpls.map((t) => h('option', { value: t.id }, `${t.name} · ${t.language}${t.category === 'MARKETING' ? ' · offer' : ''}`)));
      const slots = h('div', {}); const prev = h('div', { class: 'bub out', style: 'margin:8px 0' }); const inputs = {};
      const fill = () => { const t = tpls.find((x) => x.id === sel.value); if (!t) { prev.textContent = ''; return; }
        let txt = t.preview; for (const [k, i] of Object.entries(inputs)) { const m = /^(?:body|header)\.(\d+)$/.exec(k); if (m && i.value.trim()) txt = txt.split(`{{${m[1]}}}`).join(i.value.trim()); } prev.textContent = txt; };
      sel.onchange = () => {
        const t = tpls.find((x) => x.id === sel.value); slots.replaceChildren(); for (const k of Object.keys(inputs)) delete inputs[k];
        if (!t) return fill();
        for (const sl of t.slots) { const f = (t.fields || {})[sl.key]; const v = (comms?.values?.whatsapp || {})[f] || ''; const inp = h('input', { value: v, placeholder: sl.label, oninput: () => fill() }); inputs[sl.key] = inp; slots.append(h('label', {}, sl.label, f ? h('span', { class: 'muted' }, ` · ${f}`) : null), inp); }
        fill();
      };
      body = h('div', { class: 'form' }, sel, slots, h('label', {}, 'Template text'), prev, w.wrote ? null : h('p', { class: 'muted' }, 'Offers (marketing templates) go only to numbers that have written to you.'));
      onSend = async () => { if (!sel.value) { crm.toast('Choose a template', true); return false; } const values = Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value.trim()]));
        const r = await api(`/leads/${id}/whatsapp`, { method: 'POST', body: { templateId: sel.value, values } }); crm.toast(r.error ? `Not sent: ${r.error}` : 'Sent'); reload(); };
    }
    dialog(`💬 WhatsApp · ${l.name}`, h('div', {}, info, chat, body || null), onSend && can('comms.send') && canWrite ? onSend : null, 'Send');
  }

  function email(draft = '') {
    if (!e.connected) { crm.external(`mailto:${l.email}`); if (e.app === false && can('leads.manage')) crm.toast('Add the Email app and connect your mailbox to send from One and keep the mails here.'); return; }
    const tpls = e.templates || [];
    const sel = h('select', {}, h('option', { value: '' }, tpls.length ? 'Template (optional)' : 'No email templates yet'), tpls.map((t) => h('option', { value: t.id }, t.name)));
    const subj = h('input', { placeholder: 'Subject' });
    const ta = h('textarea', { placeholder: 'Message', style: 'min-height:140px' }, draft);
    const last = (e.threads || [])[0];
    const reply = last ? h('input', { type: 'checkbox', checked: true }) : null;
    if (last) subj.value = /^re:/i.test(last.subject || '') ? last.subject : `Re: ${last.subject || ''}`;
    sel.onchange = safe(async () => { if (!sel.value) return; const r = await api(`/leads/${id}/email/fill`, { method: 'POST', body: { templateId: sel.value } }); subj.value = r.subject; ta.value = r.body; if (r.missing?.length) crm.toast(`Fill in: ${r.missing.join(', ')}`, true); });
    const ai = can('ai.use') ? h('button', { onclick: safe(async () => { ai.disabled = true; try { const r = await api(`/leads/${id}/ai`, { method: 'POST', body: { task: 'reply', language: 'en', channel: 'email' } }); ta.value = r.text; } finally { ai.disabled = false; } }) }, '✨ AI draft') : null;
    const threads = (e.threads || []).slice(0, 5).map((t) => h('div', { class: 'it', style: 'margin:4px 0' }, h('b', {}, t.subject || '(no subject)'), h('span', { class: 'muted' }, ` · ${day(t.lastDate)} · ${t.messageCount} mail${t.messageCount === 1 ? '' : 's'}`), h('div', { class: 'muted', style: 'font-size:.85rem' }, t.snippet || '')));
    dialog(`✉️ Email · ${l.name}`, h('div', { class: 'form' },
      threads.length ? h('details', {}, h('summary', { class: 'muted' }, `${e.threads.length} earlier conversation${e.threads.length === 1 ? '' : 's'}`), threads) : null,
      h('label', {}, 'To'), h('div', { class: 'mono' }, l.email), sel, h('label', {}, 'Subject'), subj, h('label', {}, 'Message'), ta, ai ? h('div', { class: 'row' }, ai) : null,
      last ? h('label', { style: 'font-weight:400' }, reply, ' Reply in the last conversation') : null,
      h('p', { class: 'muted' }, `Sent from ${e.mailbox}. Your signature is added.`)),
      can('email.send') && canWrite ? async () => {
        if (!ta.value.trim()) { crm.toast('Write a message', true); return false; }
        const lastMsg = last && reply?.checked ? (last.messages || []).find((m) => !m.outgoing) || (last.messages || [])[0] : null;
        await api(`/leads/${id}/email`, { method: 'POST', body: { subject: subj.value.trim(), text: ta.value, ...(lastMsg ? { replyTo: lastMsg.id } : last && reply?.checked ? { threadId: last.id } : {}) } });
        crm.toast('Sent'); reload();
      } : null, 'Send');
  }

  const bar = h('div', { class: 'actbar' },
    l.phone ? h('button', { class: 'primary', onclick: call }, h('span', { class: 'ic' }, '📞'), ' Call') : null,
    l.phone ? h('button', { onclick: () => whatsapp() }, h('span', { class: 'ic' }, '💬'), ' WhatsApp') : null,
    l.email ? h('button', { onclick: () => email() }, h('span', { class: 'ic' }, '✉️'), ' Email') : null,
    canWrite ? h('button', { onclick: () => logCall() }, h('span', { class: 'ic' }, '📝'), ' Log call') : null);
  return { bar, whatsapp, email };
}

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
        c.kind === 'form' ? h('button', { onclick: () => go('/forms') }, 'Forms') : null,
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
        s.kind === 'call' ? h('button', { onclick: () => clickToCall(s) }, s.config.dial ? '📞 Click-to-call ✓' : '📞 Click-to-call') : null,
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
function clickToCall(s) {
  if (s.config.provider !== 'exotel') {
    dialog('Click-to-call', h('div', {}, h('p', {}, 'Click-to-call works with Exotel for now (its official "Connect Two Numbers" API).'),
      h('p', { class: 'muted' }, `For ${s.name} we could not find a public click-to-call API to rely on. Your team calls from their own phone (the lead page has the number and a QR), and calls through your provider still come on the timeline via this call link.`)), null);
    return;
  }
  const d = s.config.dial || {};
  const region = h('select', {}, h('option', { value: 'api.in.exotel.com' }, 'Mumbai (api.in.exotel.com)'), h('option', { value: 'api.exotel.com' }, 'Singapore (api.exotel.com)')); region.value = d.subdomain || 'api.in.exotel.com';
  const sid = h('input', { value: d.accountSid || '', placeholder: 'Account SID' });
  const caller = h('input', { value: d.callerId || '', placeholder: 'ExoPhone (your virtual number)' });
  const key = h('input', { placeholder: d.accountSid ? '(kept; type to change)' : 'API key', autocomplete: 'off' });
  const token = h('input', { type: 'password', placeholder: d.accountSid ? '(kept; type to change)' : 'API token', autocomplete: 'new-password' });
  const rec = h('input', { type: 'checkbox', checked: !!d.record });
  dialog('📞 Click-to-call with Exotel', h('div', { class: 'form' },
    h('p', { class: 'muted' }, 'From the lead page, One asks Exotel to ring the salesperson first and then connect the lead. The lead sees your ExoPhone. Find these in Exotel: Settings → API settings (API key, token, Account SID, region); your ExoPhone under ExoPhones.'),
    h('label', {}, 'Region'), region, h('label', {}, 'Account SID'), sid, h('label', {}, 'ExoPhone'), caller, h('label', {}, 'API key'), key, h('label', {}, 'API token'), token,
    h('label', { style: 'font-weight:400' }, rec, ' Record calls (Exotel keeps the recording; the timeline gets its link)'),
    h('p', { class: 'muted' }, 'The key and token are kept locked in One\'s vault; nobody sees them again.'),
    d.accountSid ? h('div', { class: 'row' }, h('button', { onclick: safe(async () => { await api(`/sources/${s.id}/dial`, { method: 'DELETE' }); document.querySelector('.overlay')?.remove(); crm.toast('Click-to-call switched off'); renderSources(); }) }, 'Switch off click-to-call')) : null), async () => {
    if (!key.value.trim() || !token.value.trim()) { crm.toast('Enter the API key and token', true); return false; }
    await api(`/sources/${s.id}/dial`, { method: 'POST', body: { provider: 'exotel', subdomain: region.value, accountSid: sid.value.trim(), callerId: caller.value.trim(), apiKey: key.value.trim(), apiToken: token.value.trim(), record: rec.checked } });
    crm.toast('Click-to-call is on'); renderSources();
  });
}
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
  const fields = h('div', {}, meta.fields.map((f) => h('div', { class: 'row' }, h('b', {}, f.label), h('span', { class: 'muted' }, ` ${f.type}${f.required ? ' · required' : ''} · key ${f.key}${f.show_if ? ` · ${condWords(f.show_if)}` : ''}`),
    h('button', { class: 'right', onclick: () => condDialog(f, () => renderSettings()) }, 'Show when…'),
    h('button', { onclick: safe(async () => { if (!confirm(`Remove the field "${f.label}"? Values already saved stay on leads.`)) return; await api(`/fields/${f.key}`, { method: 'DELETE' }); await loadMeta(); renderSettings(); }) }, 'Remove'))),
    h('button', { onclick: addField }, '+ Field'));
  // forms: their own page (Leads → Forms)
  const formList = h('div', {}, h('p', {}, `${forms.data.length} form${forms.data.length === 1 ? '' : 's'}.`), h('button', { onclick: () => go('/forms') }, 'Open Forms'));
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
function addField(done) {
  const label = h('input', { placeholder: 'e.g. Site type' });
  const type = h('select', {}, ['text', 'number', 'phone', 'email', 'dropdown', 'multiselect', 'date', 'photo', 'location', 'checkbox'].map((t) => h('option', {}, t)));
  const options = h('input', { placeholder: 'Choices, comma separated (dropdown / multi-select)' });
  const req = h('input', { type: 'checkbox', style: 'width:auto' });
  dialog('New field', h('div', { class: 'form' }, h('label', {}, 'Label'), label, h('label', {}, 'Type'), type, h('label', {}, 'Choices'), options, h('label', {}, req, ' Required in forms')), async () => {
    const key = label.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40);
    if (key.length < 2) { crm.toast('Give the field a name', true); return false; }
    await api('/fields', { method: 'POST', body: { key, label: label.value.trim(), type: type.value, options: options.value ? options.value.split(',').map((s) => s.trim()).filter(Boolean) : undefined, required: req.checked } });
    await loadMeta(); if (done) await done(); else renderSettings();
  });
}
// ------------------------------------------------------------ conditions (the same rules as the server: conditions.ts)
const COND_OPS = [['equals', 'is'], ['one_of', 'is one of'], ['not_empty', 'is filled'], ['gt', 'is more than'], ['lt', 'is less than']];
const BUILTIN_LABEL = { name: 'Name', phone: 'Phone / WhatsApp', email: 'Email', company: 'Company / shop', city: 'City', message: 'What do you need?' };
const fieldLabel = (k) => BUILTIN_LABEL[k] || meta.fields.find((x) => x.key === k)?.label || k;
const normAns = (v) => { if (v == null || v === false) return []; if (v === true) return ['yes']; if (Array.isArray(v)) return v.map((x) => String(x).trim().toLowerCase()).filter(Boolean); const s = String(v).trim().toLowerCase(); return s ? [s === 'on' || s === 'true' ? 'yes' : s] : []; };
function condOk(c, ans) {
  const got = normAns(ans);
  if (c.op === 'not_empty') return got.length > 0;
  if (c.op === 'gt' || c.op === 'lt') { const n = Number(Array.isArray(ans) ? ans[0] : ans), w = Number(c.value); if (ans == null || ans === '' || !Number.isFinite(n)) return false; return c.op === 'gt' ? n > w : n < w; }
  const want = (Array.isArray(c.value) ? c.value : c.op === 'one_of' ? String(c.value ?? '').split(',') : [String(c.value ?? '')]).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  return got.some((g) => want.includes(g));
}
function shownKeys(fields, values) {
  const by = new Map(fields.map((f) => [f.key, f])); const memo = new Map();
  const vis = (k, d) => { if (memo.has(k)) return memo.get(k); const c = by.get(k)?.show_if; let o = true;
    if (c && d > 40) o = false; else if (c && (by.has(c.field) || BUILTIN_LABEL[c.field])) o = vis(c.field, d + 1) && condOk(c, values[c.field]);
    memo.set(k, o); return o; };
  return new Set(fields.map((f) => f.key).filter((k) => vis(k, 0)));
}
function condWords(c) { const v = Array.isArray(c.value) ? c.value.join(' or ') : String(c.value ?? ''); return `only if ${fieldLabel(c.field)} ${({ equals: `is ${v}`, one_of: `is ${v}`, not_empty: 'is filled', gt: `is more than ${v}`, lt: `is less than ${v}` })[c.op]}`; }
const fieldBodyOf = (x, showIf) => ({ key: x.key, label: x.label, type: x.type, options: x.options || undefined, required: !!x.required, inList: !!x.in_list, showIf });

/** "Show this when [field] [is] [value]": one row; returns { el, read() → condition or null }. */
function condRow(x, choices, cur) {
  const on = h('input', { type: 'checkbox', checked: !!cur, style: 'width:auto' });
  const dep = h('select', {}, choices.filter((k) => k !== x.key).map((k) => h('option', { value: k }, fieldLabel(k))));
  const op = h('select', {}, COND_OPS.map(([k, t]) => h('option', { value: k }, t)));
  const val = h('span', {});
  let input = null;
  const drawVal = () => {
    const d = meta.fields.find((f) => f.key === dep.value);
    const keep = input ? (input.multiple ? [...input.selectedOptions].map((o) => o.value) : input.value) : (cur?.value ?? '');
    if (op.value === 'not_empty') input = null;
    else if (d && (d.type === 'dropdown' || d.type === 'multiselect') && (op.value === 'equals' || op.value === 'one_of')) {
      input = h('select', { multiple: op.value === 'one_of' }, (d.options || []).map((o) => h('option', { value: o, selected: Array.isArray(keep) ? keep.includes(o) : keep === o }, o)));
    } else if (d && d.type === 'checkbox' && op.value === 'equals') input = h('select', {}, h('option', { value: 'yes' }, 'ticked'));
    else input = h('input', { type: op.value === 'gt' || op.value === 'lt' ? 'number' : 'text', value: Array.isArray(keep) ? keep.join(', ') : keep, placeholder: op.value === 'one_of' ? 'A, B, C' : 'answer', style: 'max-width:160px' });
    val.replaceChildren(input || '');
  };
  if (cur) { dep.value = cur.field; op.value = cur.op; }
  dep.onchange = drawVal; op.onchange = drawVal; drawVal();
  const box = h('div', { class: 'row', style: 'margin:4px 0' }, h('label', { style: 'margin:0;font-weight:400' }, on, ' Show this when'), dep, op, val);
  const read = () => {
    if (!on.checked || !dep.value) return null;
    const c = { field: dep.value, op: op.value };
    if (op.value === 'not_empty') return c;
    if (input.multiple) c.value = [...input.selectedOptions].map((o) => o.value);
    else if (op.value === 'one_of') c.value = input.value.split(',').map((s) => s.trim()).filter(Boolean);
    else if (op.value === 'gt' || op.value === 'lt') c.value = Number(input.value);
    else c.value = input.value.trim();
    return c;
  };
  return { el: box, read };
}
function condDialog(x, done) {
  const r = condRow(x, [...meta.builtinFormFields, ...meta.fields.map((f) => f.key)], x.show_if);
  dialog(`${x.label}: when to show`, h('div', {}, h('p', { class: 'muted' }, 'Untick to always show it. Hidden fields are not asked, and "required" counts only while shown — in forms and when adding a lead here.'), r.el), async () => {
    await api('/fields', { method: 'POST', body: fieldBodyOf(x, r.read()) }); await loadMeta(); crm.toast('Saved'); done();
  });
}

// ------------------------------------------------------------ Forms: many forms, each its own fields, link, defaults
const FORM_SOURCES = [['form', 'Web form'], ['website', 'Website'], ['instagram', 'Instagram'], ['facebook', 'Facebook'], ['whatsapp', 'WhatsApp'], ['qr', 'QR code / poster'], ['event', 'Event / stall'], ['referral', 'Referral']];
const snippet = (f) => `<iframe src="${f.link}" style="width:100%;max-width:560px;height:700px;border:0" title="${String(f.title || f.name).replace(/["<>&]/g, '')}" loading="lazy"></iframe>`;
const waShare = (f) => `https://wa.me/?text=${encodeURIComponent(`${f.title || f.name}: ${f.link}`)}`;
const formBodyOf = (f, over = {}) => ({ name: f.name, title: f.title ?? null, intro: f.intro ?? null, thankYou: f.thank_you ?? null, fieldKeys: f.field_keys, public: !!f.public, productId: f.product_id ?? null,
  source: f.source || 'form', userId: f.userId ?? null, teamId: f.teamId ?? null, stage: f.stage ?? null, productName: f.productName ?? null, ...over });
async function renderForms() {
  if (!meta.me.canManage) { root.replaceChildren(h('p', {}, 'Only people with "Lead sources, rules, stages and forms" can change forms.')); return; }
  const forms = (await api('/forms')).data;
  const toggle = (f) => safe(async () => { await api(`/forms/${f.id}`, { method: 'PUT', body: formBodyOf(f, { public: !f.public }) }); crm.toast(f.public ? 'Form switched off: its link shows "not available"' : 'Form is taking entries'); renderForms(); });
  root.replaceChildren(h('div', { class: 'row' }, h('button', { onclick: () => go('/') }, '←'), h('div', {}, h('h2', {}, 'Forms'), h('p', { class: 'sub' }, 'A form for each use: website, Instagram bio, a poster QR, an event. Each has its own fields, link and who gets its leads.')),
    h('button', { class: 'primary right', onclick: () => go('/forms/new') }, '+ New form')),
    forms.length ? h('div', { class: 'cards' }, forms.map((f) => h('div', { class: 'sc' }, h('h4', {}, f.name, ' ', h('span', { class: 'tag' }, f.public ? 'on' : 'off')),
      h('div', { class: 'muted', style: 'font-size:.85rem' }, `${f.field_keys.length} fields · source ${FORM_SOURCES.find(([k]) => k === f.source)?.[1] || f.source}${f.userId ? ` · to ${personName(f.userId)}` : f.teamId ? ` · team ${meta.teams.find((t) => t.id === f.teamId)?.name || ''}` : ''}`),
      h('div', { class: 'mono muted', style: 'margin:6px 0' }, f.link),
      h('div', { class: 'row' }, h('button', { onclick: () => crm.copy(f.link) }, 'Copy link'), h('button', { onclick: () => crm.external(waShare(f)) }, 'Share on WhatsApp'),
        h('button', { onclick: () => crm.copy(snippet(f)) }, 'Copy website code'), h('button', { onclick: () => crm.external(f.link) }, 'Open')),
      h('div', { class: 'row' }, h('button', { onclick: () => go(`/forms/${f.id}`) }, 'Edit'), h('button', { onclick: toggle(f) }, f.public ? 'Switch off' : 'Switch on'),
        h('button', { onclick: safe(async () => { if (!confirm('Delete this form? Its link stops working.')) return; await api(`/forms/${f.id}`, { method: 'DELETE' }); renderForms(); }) }, 'Delete'))))) : h('p', { class: 'muted' }, 'No form yet. Make one in a minute: pick the questions, share the link.'));
}

async function renderFormBuilder(id) {
  if (!meta.me.canManage) { root.replaceChildren(h('p', {}, 'Only people with "Lead sources, rules, stages and forms" can change forms.')); return; }
  const f = id ? (await api('/forms')).data.find((x) => x.id === id) : null;
  if (id && !f) { root.replaceChildren(h('p', {}, 'Form not found.'), h('button', { onclick: () => go('/forms') }, '← Forms')); return; }
  const keys = [...(f?.field_keys || ['name', 'phone', 'message'])];
  const conds = Object.fromEntries(meta.fields.map((x) => [x.key, x.show_if || null]));
  const reqs = Object.fromEntries(meta.fields.map((x) => [x.key, !!x.required]));
  const inp = (v, ph = '') => h('input', { value: v || '', placeholder: ph });
  const name = inp(f?.name || 'Website enquiry'), title = inp(f?.title, 'Heading people see'), intro = inp(f?.intro, 'One line under the heading (optional)'), thanks = inp(f?.thank_you, 'Shown after sending');
  const source = h('select', {}, FORM_SOURCES.map(([k, t]) => h('option', { value: k }, t))); source.value = f?.source || 'form';
  const person = h('select', {}, h('option', { value: '' }, 'Assignment rules decide'), meta.people.map((p) => h('option', { value: p.id }, p.name))); person.value = f?.userId || '';
  const team = h('select', {}, h('option', { value: '' }, '—'), meta.teams.map((t) => h('option', { value: t.id }, t.name))); team.value = f?.teamId || '';
  const stage = h('select', {}, h('option', { value: '' }, 'First stage'), meta.stages.filter((s) => s.kind === 'open').map((s) => h('option', { value: s.key }, s.label))); stage.value = f?.stage || '';
  const product = inp(f?.productName, 'e.g. Exterior paint (optional)');
  const active = h('input', { type: 'checkbox', checked: f ? !!f.public : true, style: 'width:auto' });
  const list = h('div', {}), preview = h('div', { class: 'card' });
  const rows = {};
  const answers = {};
  const condNow = (k) => (rows[k] ? rows[k].read() : conds[k]);
  // the live preview: the same show / hide as the real page (try answers here)
  function drawPreview() {
    const cur = meta.fields.filter((x) => keys.includes(x.key)).map((x) => ({ ...x, show_if: condNow(x.key), required: reqs[x.key] }));
    const on = shownKeys(cur, answers);
    const items = keys.filter((k) => !cur.some((x) => x.key === k) || on.has(k)).map((k) => {
      const x = cur.find((y) => y.key === k);
      const set = (v) => { answers[k] = v; drawPreview(); };
      if (x && x.type === 'checkbox') return h('label', { style: 'font-weight:400' }, h('input', { type: 'checkbox', checked: !!answers[k], style: 'width:auto', onchange: (e) => set(e.target.checked) }), ` ${x.label}`);
      let el;
      if (x && x.type === 'dropdown') el = h('select', { onchange: (e) => set(e.target.value) }, h('option', { value: '' }, 'Choose…'), (x.options || []).map((o) => h('option', { selected: answers[k] === o }, o)));
      else if (x && x.type === 'multiselect') el = h('div', {}, (x.options || []).map((o) => h('label', { style: 'font-weight:400' }, h('input', { type: 'checkbox', checked: (answers[k] || []).includes(o), style: 'width:auto', onchange: (e) => set(e.target.checked ? [...(answers[k] || []), o] : (answers[k] || []).filter((y) => y !== o)) }), ` ${o}`)));
      else el = h(k === 'message' ? 'textarea' : 'input', { value: answers[k] || '', type: x?.type === 'number' ? 'number' : x?.type === 'date' ? 'date' : 'text', onchange: (e) => set(e.target.value) });
      return h('div', {}, h('label', {}, fieldLabel(k), (x ? x.required : k === 'name') ? ' *' : ''), el);
    });
    preview.replaceChildren(h('div', { class: 'muted', style: 'font-size:.8rem' }, 'Preview — try answers to see questions appear'), h('h3', { style: 'margin:6px 0' }, title.value || name.value || 'Contact us'),
      intro.value ? h('p', { class: 'muted' }, intro.value) : null, h('div', { class: 'form' }, items), h('button', { class: 'primary', disabled: true, style: 'margin-top:10px;width:100%' }, 'Send'));
  }
  const draw = () => {
    for (const k of Object.keys(rows)) { conds[k] = rows[k].read(); delete rows[k]; }
    const avail = [...meta.builtinFormFields, ...meta.fields.map((x) => x.key)].filter((k) => !keys.includes(k));
    const add = h('select', {}, h('option', { value: '' }, '+ Add a question…'), avail.map((k) => h('option', { value: k }, fieldLabel(k))));
    add.onchange = () => { if (add.value) { keys.push(add.value); draw(); } };
    list.replaceChildren(...keys.map((k, i) => {
      const x = meta.fields.find((y) => y.key === k);
      if (x) { rows[k] = condRow(x, keys.filter((y) => y !== k), conds[k]); rows[k].el.addEventListener('change', drawPreview); rows[k].el.addEventListener('input', drawPreview); }
      const req = x ? h('input', { type: 'checkbox', checked: reqs[k], style: 'width:auto', onchange: (e) => { reqs[k] = e.target.checked; drawPreview(); } }) : null;
      return h('div', { class: 'card', style: 'margin-bottom:6px;padding:8px' },
        h('div', { class: 'row', style: 'margin:0' }, h('b', {}, fieldLabel(k)), h('span', { class: 'muted' }, x ? x.type : 'built-in'), h('span', { class: 'right' }),
          x ? h('label', { style: 'margin:0;font-weight:400' }, req, ' required') : k === 'name' ? h('span', { class: 'muted' }, 'always asked') : null,
          h('button', { disabled: i === 0, onclick: () => { [keys[i - 1], keys[i]] = [keys[i], keys[i - 1]]; draw(); } }, '↑'),
          h('button', { disabled: i === keys.length - 1, onclick: () => { [keys[i + 1], keys[i]] = [keys[i], keys[i + 1]]; draw(); } }, '↓'),
          k === 'name' ? null : h('button', { onclick: () => { keys.splice(i, 1); draw(); } }, '✕')),
        x ? rows[k].el : null);
    }), h('div', { class: 'row' }, add, h('button', { onclick: () => addField(async () => { for (const x of meta.fields) { if (!(x.key in reqs)) { reqs[x.key] = !!x.required; conds[x.key] = x.show_if || null; } } draw(); }) }, '+ New field')));
    drawPreview();
  };
  for (const el of [name, title, intro]) el.oninput = drawPreview;
  const save = safe(async () => {
    if (!keys.includes('name')) keys.unshift('name');
    // conditions and "required" live on the fields (the same everywhere): save the changed ones first (loops are refused there)
    for (const x of meta.fields) {
      if (!keys.includes(x.key)) continue;
      const c = condNow(x.key);
      if (JSON.stringify(c || null) !== JSON.stringify(x.show_if || null) || reqs[x.key] !== !!x.required) await api('/fields', { method: 'POST', body: { ...fieldBodyOf(x, c), required: reqs[x.key] } });
    }
    const body = { name: name.value.trim() || 'Form', title: title.value.trim() || null, intro: intro.value.trim() || null, thankYou: thanks.value.trim() || null, fieldKeys: keys, public: active.checked, productId: f?.product_id ?? null,
      source: source.value, userId: person.value || null, teamId: team.value || null, stage: stage.value || null, productName: product.value.trim() || null };
    const r = f ? await api(`/forms/${f.id}`, { method: 'PUT', body }) : await api('/forms', { method: 'POST', body });
    crm.toast('Form saved'); go(`/forms/${r.id}`);
  });
  const L = (t, el) => h('div', {}, h('label', {}, t), el);
  root.replaceChildren(h('div', { class: 'row' }, h('button', { onclick: () => go('/forms') }, '←'), h('h2', {}, f ? `Form: ${f.name}` : 'New form'), h('button', { class: 'primary right', onclick: save }, 'Save form')),
    f ? h('div', { class: 'row' }, h('span', { class: 'mono muted' }, f.link), h('button', { onclick: () => crm.copy(f.link) }, 'Copy link'), h('button', { onclick: () => crm.external(waShare(f)) }, 'Share on WhatsApp'), h('button', { onclick: () => crm.copy(snippet(f)) }, 'Copy website code')) : null,
    h('div', { class: 'grid2' },
      h('div', {}, h('div', { class: 'card form' }, h('h3', { style: 'margin:0' }, 'About the form'), L('Name (for you)', name), L('Heading', title), L('Intro', intro), L('Thank-you message', thanks), h('label', {}, active, ' Taking entries (off = the link says "not available")')),
        h('div', { class: 'card form', style: 'margin-top:10px' }, h('h3', { style: 'margin:0' }, 'Leads from this form'), L('Source', source), L('Give to', person), L('Team', team), L('Stage', stage), L('Product / need', product)),
        h('div', { class: 'card', style: 'margin-top:10px' }, h('h3', { style: 'margin:0 0 6px' }, 'Questions'), h('p', { class: 'muted' }, 'Order with ↑ ↓. "Show this when" asks a question only after a matching answer (chains are fine). Conditions and "required" belong to the field, so they apply in every form and on the add-lead screen.'), list)),
      h('div', {}, preview)));
  draw();
}

await render();
