// Workflow app UI (N21). Runs in the shell's sandboxed frame; everything goes through window.crm (apps/web/lib/appFrame.ts).
// Pages: workflows list, builder (form: trigger → conditions → steps), recipes, runs log. Works on desktop and phone.
const root = document.getElementById('app');
const ctx = await crm.ready;
const perms = new Set(ctx.perms || []);
const can = (p) => perms.has('*') || perms.has(p);

// append / replaceChildren take arrays and skip null / false
for (const fn of ['append', 'prepend', 'replaceChildren']) {
  const orig = Element.prototype[fn];
  Element.prototype[fn] = function (...kids) { return orig.apply(this, kids.flat(2).filter((k) => k != null && k !== false)); };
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
const when = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

const TRIGGERS = {
  'message.in': 'A message comes (WhatsApp or your External channel)', 'lead.created': 'A new lead', 'lead.stage_changed': 'A lead changes stage', 'order.created': 'An order is made',
  'order.status_changed': 'An order changes status', 'invoice.created': 'An invoice is made', 'invoice.due': 'An invoice comes due / is overdue',
  'ticket.created': 'A ticket opens', 'ticket.closed': 'A ticket is solved', 'payment.received': 'A payment comes', schedule: 'At a set time'
};
const FIELDS = { 'message.text': 'Message text', 'customer.group': 'Customer group', 'customer.name': 'Customer name', 'customer.city': 'Customer city', 'lead.stage': 'Lead stage',
  'lead.source': 'Lead source', 'order.to': 'Order status', 'ticket.category': 'Ticket category', amount: 'Amount (₹)', 'time.hour': 'Hour (0–23)', 'time.weekday': 'Weekday (0 = Sun)' };
const OPS = { contains: 'contains (a|b = any)', starts_with: 'starts with', equals: 'is', not_equals: 'is not', gt: 'more than', lt: 'less than', in: 'one of (a, b)' };
const STEPS = { whatsapp_text: 'WhatsApp text', channel_reply: 'Reply on the same chat', whatsapp_template: 'WhatsApp template', email: 'Email', ai_reply: 'AI reply', lead_create: 'Make a lead', lead_update: 'Change the lead',
  ticket_create: 'Open a ticket', bell: 'Bell (notification)', webhook: 'Webhook (signed)', delay: 'Wait' };
const STATUS = { ok: ['Done', '#16a34a'], skipped: ['Skipped', '#6b7280'], failed: ['Failed', '#dc2626'], waiting: ['Waiting', '#d97706'], queued: ['Queued', '#2563eb'], running: ['Running', '#2563eb'], dry: ['Dry run', '#7c3aed'] };
const badge = (s) => { const [l, c] = STATUS[s] || [s, '#6b7280']; return h('span', { class: 'badge', style: `background:${c}` }, l); };

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 14px}.muted{color:var(--muted)}
.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:8px 0}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0}.right{margin-left:auto}
.badge{display:inline-block;padding:2px 8px;border-radius:9px;font-size:.78rem;color:#fff;white-space:nowrap}
.tabs{display:flex;gap:6px;margin-bottom:12px;flex-wrap:wrap}.tabs button.on{background:var(--accent-soft)}
.form label{display:block;margin-top:10px;font-weight:600;font-size:.9rem}.form input,.form select,.form textarea{width:100%;box-sizing:border-box}.form input[type=checkbox]{width:auto}
textarea{font:inherit;min-height:60px}.block{border-left:3px solid var(--accent, #2563eb);padding-left:10px;margin:12px 0}
.item{background:var(--soft);border-radius:10px;padding:8px 10px;margin:6px 0}.item .row{margin:4px 0}.item select,.item input{flex:1;min-width:120px}
.log{font-size:.85rem;margin:4px 0 0 0;padding-left:16px}.chip{font-size:.8rem;background:var(--soft);border-radius:8px;padding:1px 6px}
@media(max-width:600px){.row>*{flex:1 1 100%}.row .right{margin-left:0}}`));

const tabs = (on) => h('div', { class: 'tabs' }, [['/', 'Workflows'], ['/recipes', 'Recipes'], ['/runs', 'Runs']].map(([p, l]) => h('button', { class: p === on ? 'on' : '', onclick: () => go(p) }, l)));

async function render(path) {
  const p = path ?? ctx.path ?? '/';
  if (!can('workflow.manage')) { root.replaceChildren(h('p', {}, 'You do not have access to Workflows. Ask your owner (Settings → Roles → workflow.manage).')); return; }
  const e = /^\/w\/([0-9a-f-]{36}|new)$/i.exec(p);
  try {
    if (e) return await renderBuilder(e[1] === 'new' ? null : e[1]);
    if (p === '/recipes') return await renderRecipes();
    if (p === '/runs') return await renderRuns();
    return await renderList();
  } catch (err) { root.replaceChildren(h('p', {}, err.message)); }
}
const go = (p) => { crm.navigate(p); render(p); };
crm.onPath((p) => render(p));

// ------------------------------------------------------------ list
async function renderList() {
  const { data } = await api('/workflows');
  root.replaceChildren(h('h2', {}, 'Workflows'), h('p', { class: 'sub' }, 'When something happens, the next step happens by itself.'), tabs('/'),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => go('/w/new') }, '+ New workflow'), h('button', { onclick: () => go('/recipes') }, 'Start from a recipe')),
    data.length ? data.map((w) => h('div', { class: 'card' },
      h('div', { class: 'row' }, h('b', {}, w.name), h('span', { class: 'chip' }, TRIGGERS[w.trigger.type] || w.trigger.type),
        h('label', { class: 'right' }, h('input', { type: 'checkbox', checked: w.enabled, onchange: safe(async (ev) => { await api(`/workflows/${w.id}`, { method: 'PATCH', body: { enabled: ev.target.checked } }); crm.toast(ev.target.checked ? 'Switched on' : 'Switched off'); }) }), ' On')),
      h('div', { class: 'muted' }, `${w.conditions.length} condition(s) · ${w.steps.map((s) => STEPS[s.type]).join(' → ')} · last run ${when(w.last_run_at)}`),
      h('div', { class: 'row' }, h('button', { onclick: () => go(`/w/${w.id}`) }, 'Edit'), h('button', { onclick: () => go(`/runs?w=${w.id}`) }, 'Runs'))))
      : h('div', { class: 'card muted' }, 'No workflows yet. Recipes are the quickest start.'));
}

// ------------------------------------------------------------ recipes
async function renderRecipes() {
  const { data } = await api('/recipes');
  root.replaceChildren(h('h2', {}, 'Recipes'), h('p', { class: 'sub' }, 'Ready workflows in one click. They start switched off: check them, then switch on.'), tabs('/recipes'),
    data.map((r) => h('div', { class: 'card' }, h('b', {}, r.title), h('div', { class: 'muted' }, r.why),
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: safe(async () => { const w = await api(`/recipes/${r.key}`, { method: 'POST' }); crm.toast('Added: choose the details, then switch it on'); go(`/w/${w.id}`); }) }, 'Add')))));
}

// ------------------------------------------------------------ runs
async function renderRuns() {
  const w = new URLSearchParams((ctx.path || '').split('?')[1] || '').get('w');
  const { data } = await api(`/runs?limit=100${w ? `&workflowId=${w}` : ''}`);
  const names = Object.fromEntries((await api('/workflows')).data.map((x) => [x.id, x.name]));
  root.replaceChildren(h('h2', {}, 'Runs'), h('p', { class: 'sub' }, 'Every run, with what each step did (kept 30 days).'), tabs('/runs'),
    data.length ? data.map((r) => h('div', { class: 'card' },
      h('div', { class: 'row' }, badge(r.status), h('b', {}, names[r.workflow_id] || 'Deleted workflow'), h('span', { class: 'muted right' }, when(r.created_at))),
      h('ul', { class: 'log' }, (r.log || []).map((l) => h('li', {}, h('span', { class: 'muted' }, l.step == null ? '' : `${l.step + 1}. `), l.note)))))
      : h('div', { class: 'card muted' }, 'No runs yet.'));
}

// ------------------------------------------------------------ builder
const sel = (opts, value, onchange) => h('select', { onchange }, Object.entries(opts).map(([k, l]) => h('option', { value: k, selected: k === value ? true : null }, l)));
const blank = { name: '', trigger: { type: 'message.in', channel: 'any' }, conditions: [], steps: [{ type: 'whatsapp_text', text: '' }], cooldownHours: 0, maxPerHour: 100, enabled: false };
const STEP_DEFAULTS = { whatsapp_text: { text: '' }, channel_reply: { text: '' }, whatsapp_template: { templateId: null, values: [] }, email: { subject: '', text: '' }, ai_reply: { mode: 'draft', instruction: null },
  lead_create: { name: '{{customer.name}}', stage: null, assignTo: null }, lead_update: { stage: null, assignTo: null }, ticket_create: { title: '' }, bell: { title: '', body: null, to: 'managers' },
  webhook: { url: '' }, delay: { minutes: 60 } };

async function renderBuilder(id) {
  const w = id ? await api(`/workflows/${id}`) : null;
  const m = w ? { name: w.name, trigger: w.trigger, conditions: w.conditions, steps: w.steps, cooldownHours: w.cooldown_hours, maxPerHour: w.max_per_hour, enabled: w.enabled } : structuredClone(blank);
  const templates = (await api('/options').catch(() => ({ templates: [] }))).templates || [];
  const field = (label, input) => h('label', {}, label, input);
  const txt = (obj, k, ph, area) => h(area ? 'textarea' : 'input', { value: obj[k] ?? '', placeholder: ph || '', oninput: (e) => { obj[k] = e.target.value || (k === 'instruction' || k === 'body' ? null : ''); } });
  const num = (obj, k, min, max) => h('input', { type: 'number', min, max, value: obj[k], oninput: (e) => { obj[k] = Number(e.target.value); } });

  const triggerBox = h('div');
  const drawTrigger = () => {
    const t = m.trigger;
    triggerBox.replaceChildren(sel(TRIGGERS, t.type, (e) => { m.trigger = { type: e.target.value, ...(e.target.value === 'schedule' ? { every: 'day', at: '09:00', weekday: null } : {}), ...(e.target.value === 'invoice.due' ? { offsetDays: -3, at: '10:00' } : {}) }; drawTrigger(); }),
      t.type === 'message.in' ? field('From', sel({ any: 'Any channel', whatsapp: 'WhatsApp', external: 'External channel (your own tool)' }, t.channel || 'any', (e) => { t.channel = e.target.value; })) : null,
      t.type === 'order.status_changed' ? field('Only when the new status is (empty = any)', txt(t, 'to', 'delivered')) : null,
      t.type === 'lead.stage_changed' ? field('Only for stage (empty = any)', txt(t, 'stage', 'won')) : null,
      t.type === 'invoice.due' ? h('div', { class: 'row' }, field('Days from due date (−3 = 3 days before, 2 = 2 days late)', num(t, 'offsetDays', -30, 60)), field('At (HH:MM)', txt(t, 'at', '10:00'))) : null,
      t.type === 'schedule' ? h('div', { class: 'row' }, field('Every', sel({ day: 'Day', week: 'Week' }, t.every, (e) => { t.every = e.target.value; drawTrigger(); })), field('At (HH:MM)', txt(t, 'at', '09:00')),
        t.every === 'week' ? field('Weekday', sel({ 0: 'Sun', 1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat' }, String(t.weekday ?? 1), (e) => { t.weekday = Number(e.target.value); })) : null) : null);
  };

  const condBox = h('div');
  const drawConds = () => condBox.replaceChildren(m.conditions.map((c, i) => h('div', { class: 'item row' },
    sel(FIELDS, c.field, (e) => { c.field = e.target.value; }), sel(OPS, c.op, (e) => { c.op = e.target.value; }), txt(c, 'value', 'price|rate'),
    h('button', { onclick: () => { m.conditions.splice(i, 1); drawConds(); } }, '✕'))),
  h('button', { onclick: () => { m.conditions.push({ field: 'message.text', op: 'contains', value: '' }); drawConds(); } }, '+ Condition'));

  const stepBox = h('div');
  const stepFields = (s) => {
    switch (s.type) {
      case 'whatsapp_text': return field('Text ({{customer.name}}, {{order.number}}, {{pay_link}} …) — only inside WhatsApp\'s 24-hour window', txt(s, 'text', 'Namaste {{customer.name}}!', true));
      case 'channel_reply': return field('Text — sent back on the chat the message came from (External channel or WhatsApp)', txt(s, 'text', 'Thanks {{customer.name}}, we will reply soon.', true));
      case 'whatsapp_template': return [field('Approved template', h('select', { onchange: (e) => { s.templateId = e.target.value || null; } }, h('option', { value: '' }, '— choose —'),
        templates.map((t) => h('option', { value: t.id, selected: t.id === s.templateId ? true : null }, t.name || t.id)))),
        field('Values for {{1}}, {{2}} … (one per line)', h('textarea', { value: (s.values || []).join('\n'), oninput: (e) => { s.values = e.target.value.split('\n').map((x) => x.trim()).filter(Boolean); } }))];
      case 'email': return [field('Subject', txt(s, 'subject', 'Your invoice {{invoice.number}}')), field('Text', txt(s, 'text', '', true))];
      case 'ai_reply': return [field('Send or only draft', sel({ draft: 'Draft for my team (bell)', send: 'Send on WhatsApp' }, s.mode, (e) => { s.mode = e.target.value; })), field('What the reply should do (optional)', txt(s, 'instruction', 'Answer politely, share our timings 10–7'))];
      case 'lead_create': return [field('Lead name', txt(s, 'name')), field('Stage (optional)', txt(s, 'stage', 'new'))];
      case 'lead_update': return field('New stage', txt(s, 'stage', 'contacted'));
      case 'ticket_create': return field('Ticket title', txt(s, 'title', 'Call back {{customer.name}}'));
      case 'bell': return [field('Title', txt(s, 'title', 'New lead {{lead.name}}')), field('Text (optional)', txt(s, 'body')), field('Who', sel({ managers: 'People with workflow access', owner_of_subject: 'The lead\'s salesperson' }, s.to, (e) => { s.to = e.target.value; }))];
      case 'webhook': return field('https:// URL (signed with x-crm-signature)', txt(s, 'url', 'https://hook.example.com/one'));
      case 'delay': return field('Wait (minutes; 1440 = 1 day)', num(s, 'minutes', 1, 43200));
    }
  };
  const drawSteps = () => stepBox.replaceChildren(m.steps.map((s, i) => h('div', { class: 'item' },
    h('div', { class: 'row' }, h('b', {}, `${i + 1}.`), sel(STEPS, s.type, (e) => { m.steps[i] = { type: e.target.value, ...structuredClone(STEP_DEFAULTS[e.target.value]) }; drawSteps(); }),
      i > 0 ? h('button', { onclick: () => { [m.steps[i - 1], m.steps[i]] = [m.steps[i], m.steps[i - 1]]; drawSteps(); } }, '↑') : null,
      h('button', { onclick: () => { m.steps.splice(i, 1); drawSteps(); } }, '✕')),
    stepFields(s))),
  m.steps.length < 10 ? h('button', { onclick: () => { m.steps.push({ type: 'bell', ...structuredClone(STEP_DEFAULTS.bell) }); drawSteps(); } }, '+ Step') : null);

  drawTrigger(); drawConds(); drawSteps();
  const out = h('div');
  const save = safe(async () => {
    const r = await api(id ? `/workflows/${id}` : '/workflows', { method: id ? 'PUT' : 'POST', body: m });
    if (r.webhookSecret) await crm.toast(`Webhook signing secret (shown once): ${r.webhookSecret}`);
    crm.toast('Saved'); if (!id) go(`/w/${r.id}`);
  });
  const dry = safe(async () => {
    if (!id) { crm.toast('Save first, then try it', true); return; }
    const r = await api(`/workflows/${id}/dry-run`, { method: 'POST', body: { sample: { message: { text: 'price please', channel: 'whatsapp' }, amount: 1000 } } });
    out.replaceChildren(h('div', { class: 'card' }, h('b', {}, 'What would happen (nothing was sent)'), h('ul', { class: 'log' }, (r.log || []).map((l) => h('li', {}, l.note)))));
  });
  root.replaceChildren(h('h2', {}, id ? 'Edit workflow' : 'New workflow'), tabs(''), h('div', { class: 'form card' },
    field('Name', txt(m, 'name', 'Payment reminder')),
    h('div', { class: 'block' }, h('b', {}, 'When'), triggerBox),
    h('div', { class: 'block' }, h('b', {}, 'Only if (all must hold)'), condBox),
    h('div', { class: 'block' }, h('b', {}, 'Do'), stepBox),
    h('div', { class: 'row' }, field('Once per customer in (hours, 0 = no limit)', num(m, 'cooldownHours', 0, 720)), field('At most runs an hour', num(m, 'maxPerHour', 1, 500))),
    h('label', {}, h('input', { type: 'checkbox', checked: m.enabled, onchange: (e) => { m.enabled = e.target.checked; } }), ' Switched on'),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: save }, 'Save'), h('button', { onclick: dry }, 'Try (dry run)'),
      id ? h('button', { class: 'right', onclick: safe(async () => { if (!confirm('Delete this workflow and its runs?')) return; await api(`/workflows/${id}`, { method: 'DELETE' }); go('/'); }) }, 'Delete') : null)), out);
}

render();
