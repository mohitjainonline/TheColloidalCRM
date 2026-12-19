// Email app UI (N7): the business mailbox inside One. Runs in the shell's sandboxed frame; everything goes through
// window.crm (contract in apps/web/lib/appFrame.ts) and reaches only this app's routes. Mail HTML comes already made
// safe by the app; the frame itself cannot load anything from the internet (remote images stay hidden).
const root = document.getElementById('app');
const ctx = await crm.ready;
const perms = new Set(ctx.perms || []);
const can = (p) => perms.has('*') || perms.has(p);

// append / replaceChildren turn a null into the text "null": in this frame they skip empty parts, like h() does
for (const fn of ['append', 'prepend', 'replaceChildren']) {
  const orig = Element.prototype[fn];
  Element.prototype[fn] = function (...kids) { return orig.apply(this, kids.flat().filter((k) => k != null && k !== false)); };
}
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k === 'value') el.value = v; else if (k === 'html') el.innerHTML = v; else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};
const api = async (path, opts) => { const r = await crm.api(path, opts); if (r.status >= 400) { const m = r.data?.error?.message || 'Something went wrong'; throw new Error(m); } return r.data; };
const safe = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { crm.toast(e.message, true); } };
const when = (v) => { const d = new Date(v); const today = new Date(); return d.toDateString() === today.toDateString() ? d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }); };
const size = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const isPhone = () => matchMedia('(max-width: 760px)').matches;

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 14px}.muted{color:var(--muted)}.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:12px}
.mail{display:grid;grid-template-columns:170px minmax(240px,340px) 1fr;gap:10px;min-height:72vh}.mail.no-folders{grid-template-columns:minmax(240px,340px) 1fr}
.fld{padding:7px 9px;border-radius:8px;cursor:pointer;display:flex;justify-content:space-between}.fld:hover{background:var(--soft)}.fld.on{background:var(--accent-soft);font-weight:600}
.th{padding:9px 10px;border-bottom:1px solid var(--line);cursor:pointer}.th:hover{background:var(--soft)}.th.on{background:var(--accent-soft)}.th.unread b{font-weight:800}.th .top{display:flex;justify-content:space-between;gap:8px}
.th .snip{color:var(--muted);font-size:.85rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.tag{display:inline-block;font-size:.75rem;padding:1px 7px;border-radius:9px;background:var(--soft);margin:2px 4px 0 0}
.msg{border:1px solid var(--line);border-radius:10px;margin-bottom:10px;overflow:hidden}.msg .hd{padding:9px 12px;background:var(--soft);display:flex;justify-content:space-between;gap:8px;cursor:pointer}.msg .bd{padding:12px;overflow:auto;word-wrap:break-word}
.msg .bd img{max-width:100%;height:auto}.msg .bd table{max-width:100%}.att{display:inline-block;margin:6px 6px 0 0;padding:5px 9px;border:1px solid var(--line);border-radius:8px;cursor:pointer;font-size:.85rem}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}.right{margin-left:auto}.notice{background:var(--warn-soft);border-radius:10px;padding:10px 14px;margin:8px 0}
.overlay{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-start;justify-content:center;padding:20px 8px;overflow:auto;z-index:10}.dialog{background:var(--surface);border-radius:14px;padding:16px;width:min(680px,100%)}
.dialog label,.form label{display:block;margin-top:10px;font-weight:600}.dialog input,.dialog select,.dialog textarea,.form input,.form select{width:100%;max-width:100%;box-sizing:border-box}.dialog textarea{min-height:200px;font:inherit}
.back{display:none}.searchrow{flex-wrap:nowrap}.pager{display:flex;justify-content:space-between;padding:8px}
@media(max-width:760px){.msg .hd{flex-wrap:wrap}.msg .hd>span{font-size:.8rem}.mail,.mail.no-folders{grid-template-columns:1fr;min-height:0}.mail .folders{display:none}.mail.reading .list{display:none}.mail:not(.reading) .reader{display:none}.back{display:inline-block}.mail.show-folders .folders{display:block}}`));

let mailbox = null; let folders = []; let folder = 'INBOX'; let page = 1; let query = ''; let threads = []; let total = 0; let current = null; let templates = null;

// ------------------------------------------------------------ routing
async function render(path) {
  const p = path ?? ctx.path ?? '/';
  if (!can('email.read')) { root.replaceChildren(h('p', {}, 'You do not have access to Email. Ask your owner (Settings → Roles).')); return; }
  mailbox = await api('/mailbox').catch(() => null);
  if (p === '/templates') return renderTemplates();
  if (!mailbox?.connected) return renderConnect();
  if (p === '/settings') return renderSettings();
  const t = /^\/t\/([0-9a-f-]{36})$/i.exec(p); const c = /^\/customer\/([0-9a-f-]{36})$/i.exec(p); const nc = /^\/compose\/([0-9a-f-]{36})$/i.exec(p);
  if (c) return renderCustomer(c[1]);
  await renderInbox();
  if (t) openThread(t[1]);
  if (nc) compose({ customerId: nc[1] });
}
crm.onPath((p) => render(p));

// ------------------------------------------------------------ connect the mailbox
async function renderConnect() {
  const head = [h('h2', {}, 'Email'), h('p', { class: 'sub' }, 'Your business mailbox inside One: read, reply and send, linked to your customers.')];
  if (!mailbox?.canManage) { root.replaceChildren(...head, h('div', { class: 'card' }, 'Your mailbox is not connected yet. Ask your owner or admin to connect it (Email → Connect).')); return; }
  const { data: presets, firstSyncDays } = await api('/presets');
  const st = { provider: 'gmail' };
  const box = h('div', { class: 'card form' });
  const draw = () => {
    const p = presets.find((x) => x.key === st.provider);
    const f = {};
    const field = (k, label, attrs = {}) => [h('label', {}, label), f[k] = h('input', { ...attrs, value: st[k] ?? attrs.value ?? '' , oninput: (e) => { st[k] = e.target.value; } })];
    const sel = h('select', { onchange: (e) => { st.provider = e.target.value; draw(); } }, ...presets.map((x) => h('option', { value: x.key }, x.label)));
    sel.value = st.provider;
    const go = h('button', { class: 'primary', onclick: safe(async () => {
      go.disabled = true; go.textContent = 'Testing reading and sending…';
      try {
        await api('/mailbox', { method: 'POST', body: { provider: st.provider, email: st.email || '', displayName: st.displayName || undefined, username: st.username || undefined, password: st.password || '',
          ...(st.provider === 'other' ? { imapHost: st.imapHost, imapPort: Number(st.imapPort || 993), smtpHost: st.smtpHost, smtpPort: Number(st.smtpPort || 465) } : {}) } });
        crm.toast('Mailbox connected. Reading your mail now…'); st.password = ''; setTimeout(() => render('/'), 1500);
      } finally { go.disabled = false; go.textContent = 'Connect'; }
    }) }, 'Connect');
    box.replaceChildren(h('b', {}, 'Connect your mailbox'),
      h('div', { class: 'notice' }, h('b', {}, 'Before you connect: '), 'use a business mailbox (sales@yourdomain.com or a separate business Gmail), not your personal one. ',
        'Your team will see the mail of their own customers; you see everything. ', `One reads the last ${firstSyncDays} days; your mail stays on your mail server and One keeps only a list of it.`),
      h('label', {}, 'Provider'), sel, h('div', { class: 'notice' }, p.help),
      ...field('email', 'Email address', { type: 'email', placeholder: 'sales@yourdomain.com', autocomplete: 'off' }),
      ...field('displayName', 'Name people see (optional)', { placeholder: 'Your business name' }),
      ...field('password', st.provider.startsWith('g') ? 'App password (16 letters, from Google)' : 'Password (or app password)', { type: 'password', autocomplete: 'new-password', 'data-1p-ignore': true }),
      ...(st.provider === 'other' ? [...field('username', 'Login name (if not the email address)'), ...field('imapHost', 'IMAP server (SSL/TLS, port 993)', { placeholder: 'imap.yourprovider.com' }), ...field('smtpHost', 'SMTP server', { placeholder: 'smtp.yourprovider.com' }),
        ...field('smtpPort', 'SMTP port (465 SSL/TLS or 587 STARTTLS)', { value: '465', inputmode: 'numeric' })] : []),
      h('p', { class: 'muted' }, 'The password is locked in One\'s vault and never shown again. You can disconnect any time (Email → Settings).'),
      h('div', { class: 'row' }, go));
  };
  draw();
  root.replaceChildren(...head, box);
}

// ------------------------------------------------------------ inbox: folders | threads | reader
const layout = h('div', { class: 'mail' });
const foldersEl = h('div', { class: 'card folders' }); const listEl = h('div', { class: 'card list', style: 'padding:0;overflow:auto;max-height:78vh' }); const readerEl = h('div', { class: 'card reader', style: 'overflow:auto;max-height:78vh' });
layout.append(foldersEl, listEl, readerEl);

async function renderInbox() {
  const status = mailbox.status === 'error' ? h('div', { class: 'notice' }, `⚠️ ${mailbox.lastError || 'The mailbox could not be read.'} `, can('email.manage') ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); crm.navigate('/settings'); render('/settings'); } }, 'Check the settings') : '') : null;
  const search = h('input', { placeholder: 'Search mail (subject, people, customers, text)', value: query, style: 'flex:1;min-width:0;width:100%', onkeydown: (e) => { if (e.key === 'Enter') { query = e.target.value.trim(); page = 1; loadThreads(); } } });
  root.replaceChildren(
    h('div', { class: 'row' }, h('h2', { style: 'margin:0' }, '✉️ Email'), h('span', { class: 'muted' }, mailbox.email),
      h('span', { class: 'right' }), can('email.send') ? h('button', { class: 'primary', onclick: () => compose({}) }, '✏️ New mail') : null,
      h('button', { onclick: safe(async () => { await api('/mailbox/sync', { method: 'POST', body: {} }); await loadFolders(); await loadThreads(); crm.toast('Up to date'); }) }, '↻ Refresh'),
      can('email.manage') ? h('button', { onclick: () => { crm.navigate('/settings'); render('/settings'); } }, '⚙️') : null),
    status, h('div', { class: 'row searchrow' }, h('button', { class: 'back', onclick: () => layout.classList.toggle('show-folders') }, '📁 Folders'), search), layout);
  await loadFolders(); await loadThreads();
}
async function loadFolders() {
  folders = (await api('/folders').catch(() => ({ data: [] }))).data;
  const icon = { '\\Inbox': '📥', '\\Sent': '📤', '\\Drafts': '📝', '\\Trash': '🗑️', '\\Junk': '🚫', '\\Archive': '🗄️' };
  foldersEl.replaceChildren(...folders.map((f) => h('div', { class: `fld${f.path === folder && !query ? ' on' : ''}`, onclick: () => { folder = f.path; query = ''; page = 1; layout.classList.remove('show-folders'); loadFolders(); loadThreads(); } },
    h('span', {}, `${icon[f.specialUse] || '📁'} ${f.name}`), f.unread ? h('b', {}, f.unread) : null)));
}
async function loadThreads() {
  const r = query ? await api(`/search?q=${encodeURIComponent(query)}`) : await api(`/threads?folder=${encodeURIComponent(folder)}&page=${page}&size=30`);
  threads = r.data; total = r.total ?? r.data.length;
  listEl.replaceChildren(
    ...(threads.length ? threads.map((t) => h('div', { class: `th${t.unread ? ' unread' : ''}${current?.thread?.id === t.id ? ' on' : ''}`, onclick: () => openThread(t.id) },
      h('div', { class: 'top' }, h('b', {}, (t.lastFrom || t.participants[0] || '—').slice(0, 40)), h('span', { class: 'muted', style: 'font-size:.8rem' }, when(t.lastDate))),
      h('div', {}, t.unread ? h('b', {}, t.subject) : t.subject, t.messageCount > 1 ? h('span', { class: 'muted' }, ` (${t.messageCount})`) : null, t.starred ? ' ⭐' : '', t.private ? ' 🔒' : ''),
      h('div', { class: 'snip' }, t.snippet || ''), ...t.customers.map((c) => h('span', { class: 'tag' }, `👥 ${c.name || 'customer'}`)), t.lead ? h('span', { class: 'tag' }, `🎯 Lead: ${t.lead.name || ''}`) : null, ...t.labels.map((l) => h('span', { class: 'tag' }, l))))
      : [h('p', { class: 'muted', style: 'padding:16px' }, query ? 'Nothing found.' : 'No mail here.')]),
    !query && total > 30 ? h('div', { class: 'pager' }, h('button', { disabled: page <= 1, onclick: () => { page--; loadThreads(); } }, '‹ Newer'), h('span', { class: 'muted' }, `${(page - 1) * 30 + 1}–${Math.min(page * 30, total)} of ${total}`),
      h('button', { disabled: page * 30 >= total, onclick: () => { page++; loadThreads(); } }, 'Older ›')) : null);
  if (!current) readerEl.replaceChildren(h('p', { class: 'muted' }, 'Pick a mail to read it.'));
}

// ------------------------------------------------------------ reading a thread
async function openThread(id) {
  crm.navigate(`/t/${id}`);
  current = await api(`/threads/${id}`).catch((e) => { crm.toast(e.message, true); return null; });
  if (!current) return;
  layout.classList.add('reading');
  const t = current.thread;
  const last = current.messages[current.messages.length - 1];
  const act = (action, label, extra = {}) => h('button', { onclick: safe(async () => { await api(`/threads/${id}/actions`, { method: 'POST', body: { action, ...extra } }); crm.toast(label); current = null; readerEl.replaceChildren(); layout.classList.remove('reading'); await loadFolders(); await loadThreads(); }) }, label);
  const tools = h('div', { class: 'row' },
    h('button', { class: 'back', onclick: () => { layout.classList.remove('reading'); crm.navigate('/'); } }, '‹ Back'),
    can('email.send') ? h('button', { class: 'primary', onclick: () => compose({ replyTo: last, threadId: id, all: false }) }, '↩ Reply') : null,
    can('email.send') && (last.to.length + last.cc.length) > 1 ? h('button', { onclick: () => compose({ replyTo: last, threadId: id, all: true }) }, '↩ Reply all') : null,
    (ctx.apps || []).includes('leads') && can('leads.write') ? h('button', { onclick: safe(async () => { const r = await api(`/threads/${id}/lead`, { method: 'POST', body: {} }); crm.toast(r.duplicate ? `Already a lead: ${r.lead.number} (added to it)` : `Lead ${r.lead.number} made`); }) }, '🎯 Make lead') : null,
    (ctx.apps || []).includes('helpdesk') && can('helpdesk.write') ? h('button', { onclick: safe(async () => { const r = await api(`/threads/${id}/ticket`, { method: 'POST', body: {} }); crm.toast(r.existing ? `Already a ticket: ${r.ticket.number}` : `Ticket ${r.ticket.number} made`); if (crm.go) crm.go('helpdesk', `/t/${r.ticket.id}`); }) }, '🎫 Make ticket') : null,
    can('email.send') ? h('button', { onclick: () => compose({ forward: last }) }, '↪ Forward') : null,
    can('ai.use') ? h('button', { onclick: safe(async () => { const r = await api('/ai/summary', { method: 'POST', body: { threadId: id } }); showSummary(r.text); }) }, '✨ Summary') : null,
    can('ai.use') && t.customers.length && can('order.create') ? h('button', { onclick: safe(async () => { await api('/ai/order', { method: 'POST', body: { threadId: id } }); crm.toast('Order draft made. Check and confirm it on the Assistant page.'); }) }, '🧾 Order draft') : null,
    h('span', { class: 'right' }),
    h('button', { title: t.starred ? 'Unstar' : 'Star', onclick: safe(async () => { await api(`/threads/${id}/actions`, { method: 'POST', body: { action: t.starred ? 'unstar' : 'star' } }); openThread(id); loadThreads(); }) }, t.starred ? '⭐' : '☆'),
    act('unread', 'Mark unread'),
    can('email.send') ? act('archive', 'Archive') : null, can('email.send') ? act('spam', 'Spam') : null, can('email.send') ? act('trash', 'Delete') : null);
  const manage = can('email.manage') ? h('div', { class: 'row' },
    h('span', { class: 'muted' }, t.customers.length ? 'Customer:' : t.lead ? 'Lead:' : 'Unknown sender.'), ...t.customers.map((c) => h('span', { class: 'tag' }, `👥 ${c.name}`)),
    t.lead ? h('span', { class: 'tag' }, `🎯 ${t.lead.name || 'Lead'}`) : null,
    h('button', { onclick: () => linkCustomer(t) }, t.customers.length ? 'Change customer' : '🔗 Link to a customer'),
    h('button', { onclick: safe(async () => { await api(`/threads/${id}`, { method: 'PATCH', body: t.assignedUserId ? { assignedUserId: null } : { assignToMe: true } }); openThread(id); }) }, t.assignedUserId ? 'Unassign' : 'Assign to me'),
    perms.has('*') ? h('button', { onclick: safe(async () => { await api(`/threads/${id}`, { method: 'PATCH', body: { private: !t.private } }); openThread(id); loadThreads(); }) }, t.private ? '🔓 Make visible' : '🔒 Make private') : null) : null;
  const msgs = current.messages.map((m, i) => {
    const bd = h('div', { class: 'bd' }, h('span', { class: 'muted' }, m.snippet));
    const box = h('div', { class: 'msg' }, h('div', { class: 'hd', onclick: () => load(true) },
      h('div', {}, h('b', {}, m.from.name || m.from.address), h('span', { class: 'muted' }, ` <${m.from.address}>`), h('div', { class: 'muted', style: 'font-size:.8rem' }, `to ${m.to.map((x) => x.address).join(', ')}${m.cc.length ? `, cc ${m.cc.map((x) => x.address).join(', ')}` : ''}`)),
      h('span', { class: 'muted' }, new Date(m.date).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))), bd);
    let loaded = false;
    async function load(force) {
      if (loaded && !force) return; loaded = true;
      const r = await api(`/messages/${m.id}/body`).catch((e) => ({ html: `<p>${e.message}</p>`, attachments: m.attachments, blockedImages: 0 }));
      bd.replaceChildren(h('div', { html: r.html }),
        r.blockedImages ? h('div', { class: 'muted', style: 'font-size:.8rem;margin-top:6px' }, `🖼️ ${r.blockedImages} picture(s) from the internet are not shown (privacy). Open the mail in your mail app to see them.`) : null,
        r.note ? h('div', { class: 'muted' }, r.note) : null,
        ...(r.attachments || []).map((a) => h('span', { class: 'att', onclick: () => crm.open(`/messages/${m.id}/attachments/${a.part}`) }, `📎 ${a.filename} (${size(a.size)})`)));
    }
    if (i === current.messages.length - 1 || !m.seen) load();
    return box;
  });
  readerEl.replaceChildren(tools, manage, h('h3', { style: 'margin:6px 0 10px' }, t.subject), ...msgs);
  loadThreads(); loadFolders();
}
function showSummary(text) {
  const ov = h('div', { class: 'overlay', onclick: (e) => { if (e.target === ov) ov.remove(); } });
  ov.append(h('div', { class: 'dialog' }, h('h3', { style: 'margin-top:0' }, '✨ Summary'), h('div', { style: 'white-space:pre-wrap' }, text), h('p', { class: 'muted' }, 'AI-made: check the mail before acting.'), h('button', { onclick: () => ov.remove() }, 'Close')));
  document.body.append(ov);
}
async function linkCustomer(t) {
  const ov = h('div', { class: 'overlay', onclick: (e) => { if (e.target === ov) ov.remove(); } }); const dlg = h('div', { class: 'dialog' }); ov.append(dlg); document.body.append(ov);
  const res = h('div'); let timer = null;
  const q = h('input', { placeholder: 'Customer name or code', oninput: () => { clearTimeout(timer); timer = setTimeout(safe(async () => {
    if (!q.value.trim()) return res.replaceChildren();
    const r = await api(`/customer-search?q=${encodeURIComponent(q.value.trim())}`);
    res.replaceChildren(...r.data.map((c) => h('div', { class: 'th', onclick: safe(async () => { await api(`/threads/${t.id}`, { method: 'PATCH', body: { customerIds: [c.id] } }); ov.remove(); crm.toast(`Linked to ${c.name}. Their salesperson now sees this mail.`); openThread(t.id); }) },
      h('b', {}, c.name), h('span', { class: 'muted' }, ` ${c.code}${c.email ? ` · ${c.email}` : ''}`))));
  }), 250); } });
  dlg.append(h('h3', { style: 'margin-top:0' }, '🔗 Link this mail to a customer'), h('p', { class: 'muted' }, 'The customer\'s salesperson will see it (and later mail from the same people, when it is their customer\'s email).'), q, res,
    t.customers.length ? h('div', { class: 'row' }, h('button', { onclick: safe(async () => { await api(`/threads/${t.id}`, { method: 'PATCH', body: { customerIds: [] } }); ov.remove(); openThread(t.id); }) }, 'Remove the link')) : null,
    h('div', { class: 'row' }, h('button', { onclick: () => ov.remove() }, 'Close')));
  q.focus();
}

// ------------------------------------------------------------ writing
async function compose(o) {
  if (!can('email.send')) return;
  templates = templates || (await api('/templates').catch(() => ({ data: [] }))).data;
  const ov = h('div', { class: 'overlay' }); const dlg = h('div', { class: 'dialog', role: 'dialog' }); ov.append(dlg); document.body.append(ov);
  const st = { to: '', cc: '', bcc: '', subject: '', text: '', files: [], sendAt: '' };
  if (o.replyTo) {
    const r = o.replyTo;
    const own = (mailbox.email || '').toLowerCase();
    st.to = r.outgoing ? r.to.map((x) => x.address).join(', ') : r.from.address;
    if (o.all) st.cc = [...r.to, ...r.cc].map((x) => x.address).filter((a) => a !== own && a !== st.to).join(', ');
    st.subject = /^re:/i.test(r.subject) ? r.subject : `Re: ${r.subject}`;
  }
  if (o.forward) { st.subject = /^fwd?:/i.test(o.forward.subject) ? o.forward.subject : `Fwd: ${o.forward.subject}`; st.text = `\n\n---------- Forwarded message ----------\nFrom: ${o.forward.from.name || ''} <${o.forward.from.address}>\nSubject: ${o.forward.subject}\n\n${o.forward.snippet || ''}`; }
  const list = (s) => s.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
  const draw = () => {
    const tplSel = h('select', {}, h('option', { value: '' }, 'Use a template…'), ...templates.map((t) => h('option', { value: t.id }, t.name)));
    const toI = h('input', { value: st.to, placeholder: 'name@example.com', oninput: (e) => { st.to = e.target.value; } });
    const subj = h('input', { value: st.subject, oninput: (e) => { st.subject = e.target.value; } });
    const body = h('textarea', { oninput: (e) => { st.text = e.target.value; } }); body.value = st.text;
    tplSel.onchange = safe(async () => {
      const t = templates.find((x) => x.id === tplSel.value); if (!t) return;
      const customerId = o.customerId || current?.thread?.customers?.[0]?.id;
      if (customerId) {
        const f = await api(`/templates/${t.id}/fill`, { method: 'POST', body: { customerId } });
        st.subject = f.subject; st.text = f.body + (st.text ? `\n\n${st.text}` : ''); if (!st.to && f.to[0]) st.to = f.to[0].address;
        if (f.missing.length) crm.toast(`Fill in by hand: ${f.missing.join(', ')}`, true);
      } else { st.subject = t.subject; st.text = t.body; crm.toast('No customer linked: the {{…}} parts stay as they are.', true); }
      draw();
    });
    const aiBtn = o.threadId && can('ai.use') ? h('button', { onclick: safe(async () => {
      aiBtn.disabled = true; aiBtn.textContent = '✨ Writing…';
      try { const r = await api('/ai/reply', { method: 'POST', body: { threadId: o.threadId, language: lang.value, tone: tone.value, instruction: instr.value || undefined } }); st.text = `${r.text}\n\n${st.text}`.trim(); draw(); }
      finally { aiBtn.disabled = false; aiBtn.textContent = '✨ AI draft'; }
    }) }, '✨ AI draft') : null;
    const lang = h('select', {}, h('option', { value: 'en' }, 'English'), h('option', { value: 'hi' }, 'हिंदी'), h('option', { value: 'hinglish' }, 'Hinglish'));
    const tone = h('select', {}, ...['polite', 'friendly', 'formal', 'short'].map((x) => h('option', { value: x }, x)));
    const instr = h('input', { placeholder: 'What should the reply say? (optional, e.g. "confirm dispatch today")' });
    const file = h('input', { type: 'file', multiple: true, onchange: async (e) => {
      for (const f of e.target.files) { if (f.size > 4 * 1048576) { crm.toast(`${f.name} is too big (4 MB at most)`, true); continue; } const b = await f.arrayBuffer(); st.files.push({ filename: f.name, contentType: f.type || undefined, contentBase64: btoa(String.fromCharCode(...new Uint8Array(b))) }); }
      draw();
    } });
    const later = h('input', { type: 'datetime-local', value: st.sendAt, oninput: (e) => { st.sendAt = e.target.value; } });
    const send = h('button', { class: 'primary', onclick: safe(async () => {
      send.disabled = true;
      try {
        const body = { to: list(st.to), cc: list(st.cc), bcc: list(st.bcc), subject: st.subject, text: st.text, attachments: st.files,
          ...(o.replyTo ? { replyTo: o.replyTo.id } : {}), ...(o.threadId ? { threadId: o.threadId } : {}), ...(st.sendAt ? { sendAt: new Date(st.sendAt).toISOString() } : {}) };
        const r = await api('/send', { method: 'POST', body });
        crm.toast(r.scheduled ? `Will be sent ${new Date(r.sendAt).toLocaleString('en-IN')}` : 'Sent'); ov.remove();
        if (o.threadId) openThread(o.threadId); else loadThreads();
      } finally { send.disabled = false; }
    }) }, st.sendAt ? '🕒 Send later' : 'Send');
    dlg.replaceChildren(h('h3', { style: 'margin-top:0' }, o.replyTo ? 'Reply' : o.forward ? 'Forward' : 'New mail'),
      h('label', {}, 'To'), toI,
      h('details', {}, h('summary', { class: 'muted' }, 'Cc / Bcc'), h('label', {}, 'Cc'), h('input', { value: st.cc, oninput: (e) => { st.cc = e.target.value; } }), h('label', {}, 'Bcc'), h('input', { value: st.bcc, oninput: (e) => { st.bcc = e.target.value; } })),
      h('label', {}, 'Subject'), subj,
      h('div', { class: 'row' }, templates.length ? tplSel : h('span', { class: 'muted' }, 'No templates yet (Email templates page).')),
      aiBtn ? h('div', { class: 'row' }, instr, lang, tone, aiBtn) : null,
      h('label', {}, 'Message'), body, h('div', { class: 'muted', style: 'font-size:.8rem' }, mailbox.signature ? 'Your signature is added at the end.' : ''),
      h('label', {}, 'Attachments (4 MB together)'), file, ...st.files.map((f, i) => h('span', { class: 'att', onclick: () => { st.files.splice(i, 1); draw(); } }, `📎 ${f.filename} ✕`)),
      h('label', {}, 'Send later (optional)'), later,
      h('div', { class: 'row' }, send, h('button', { onclick: () => ov.remove() }, 'Cancel')));
  };
  draw();
}

// ------------------------------------------------------------ one customer's mail (from the Customers page)
async function renderCustomer(id) {
  const r = await api(`/customers/${id}/threads`).catch((e) => { crm.toast(e.message, true); return { data: [] }; });
  root.replaceChildren(h('div', { class: 'row' }, h('h2', { style: 'margin:0' }, '✉️ Customer mail'), h('span', { class: 'right' }),
      can('email.send') ? h('button', { class: 'primary', onclick: () => compose({ customerId: id }) }, '✏️ New mail to this customer') : null,
      h('button', { onclick: () => { crm.navigate('/'); render('/'); } }, 'All mail')),
    h('div', { class: 'card', style: 'padding:0' }, ...(r.data.length ? r.data.map((t) => h('div', { class: `th${t.unread ? ' unread' : ''}`, onclick: () => { crm.navigate(`/t/${t.id}`); render(`/t/${t.id}`); } },
      h('div', { class: 'top' }, h('b', {}, t.subject), h('span', { class: 'muted' }, when(t.lastDate))), h('div', { class: 'snip' }, t.snippet || ''))) : [h('p', { class: 'muted', style: 'padding:16px' }, 'No mail with this customer yet (or none you may see).')])));
}

// ------------------------------------------------------------ templates
async function renderTemplates() {
  const r = await api('/templates');
  templates = r.data;
  const edit = (t) => {
    const st = { name: t?.name || '', subject: t?.subject || '', body: t?.body || '' };
    const ov = h('div', { class: 'overlay' }); const dlg = h('div', { class: 'dialog' }); ov.append(dlg); document.body.append(ov);
    const nameI = h('input', { value: st.name, oninput: (e) => { st.name = e.target.value; } });
    const subjI = h('input', { value: st.subject, oninput: (e) => { st.subject = e.target.value; } });
    const bodyI = h('textarea', { oninput: (e) => { st.body = e.target.value; } }); bodyI.value = st.body;
    let lastField = bodyI; subjI.onfocus = () => { lastField = subjI; }; bodyI.onfocus = () => { lastField = bodyI; };
    const insert = (k) => { const el = lastField; const at = el.selectionStart ?? el.value.length; el.value = `${el.value.slice(0, at)}{{${k}}}${el.value.slice(el.selectionEnd ?? at)}`; el.dispatchEvent(new Event('input')); el.focus(); };
    const ask = h('input', { placeholder: 'Ask AI: e.g. "polite payment reminder with the pay link"' });
    const aiBtn = can('ai.use') ? h('button', { onclick: safe(async () => {
      aiBtn.disabled = true; aiBtn.textContent = '✨ Writing…';
      try { const x = await api('/ai/template', { method: 'POST', body: { request: ask.value, language: lang.value } }); nameI.value = st.name = st.name || x.name; subjI.value = st.subject = x.subject; bodyI.value = st.body = x.body; if (x.unknownVariables.length) crm.toast(`Check: ${x.unknownVariables.join(', ')}`, true); }
      finally { aiBtn.disabled = false; aiBtn.textContent = '✨ Write with AI'; }
    }) }, '✨ Write with AI') : null;
    const lang = h('select', {}, h('option', { value: 'en' }, 'English'), h('option', { value: 'hi' }, 'हिंदी'), h('option', { value: 'hinglish' }, 'Hinglish'));
    dlg.append(h('h3', { style: 'margin-top:0' }, t ? 'Edit template' : 'New template'),
      aiBtn ? h('div', { class: 'row' }, ask, lang, aiBtn) : null,
      h('label', {}, 'Name'), nameI, h('label', {}, 'Subject'), subjI, h('label', {}, 'Message'), bodyI,
      h('div', { class: 'muted', style: 'margin-top:6px' }, 'Insert a value (filled in for each customer):'),
      h('div', {}, ...r.variables.map(([k, label]) => h('span', { class: 'att', title: label, onclick: () => insert(k) }, `{{${k}}}`))),
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: safe(async () => {
        await api(t ? `/templates/${t.id}` : '/templates', { method: t ? 'PUT' : 'POST', body: st }); ov.remove(); crm.toast('Template saved'); renderTemplates();
      }) }, 'Save'), h('button', { onclick: () => ov.remove() }, 'Cancel')));
  };
  root.replaceChildren(h('div', { class: 'row' }, h('h2', { style: 'margin:0' }, '🧩 Email templates'), h('span', { class: 'right' }), can('email.send') ? h('button', { class: 'primary', onclick: () => edit(null) }, '+ New template') : null),
    h('p', { class: 'sub' }, 'Ready-made mails with values like {{customer.name}} or {{pay_link}}, filled in for each customer when you pick one while writing.'),
    h('div', { class: 'card', style: 'padding:0' }, ...(templates.length ? templates.map((t) => h('div', { class: 'th' },
      h('div', { class: 'top' }, h('b', {}, t.name), h('span', {}, can('email.send') ? h('button', { class: 'small', onclick: () => edit(t) }, 'Edit') : null, ' ',
        can('email.send') ? h('button', { class: 'small', onclick: safe(async () => { if (!confirm(`Delete "${t.name}"?`)) return; await api(`/templates/${t.id}`, { method: 'DELETE' }); renderTemplates(); }) }, 'Delete') : null)),
      h('div', { class: 'muted' }, t.subject), h('div', { class: 'snip' }, t.body))) : [h('p', { class: 'muted', style: 'padding:16px' }, 'No templates yet. Make one, or let the AI write it.')])));
}

// ------------------------------------------------------------ settings (owner / admin)
async function renderSettings() {
  if (!can('email.manage')) { crm.navigate('/'); return render('/'); }
  const sig = h('textarea', { style: 'min-height:90px' }); sig.value = mailbox.signature || '';
  const name = h('input', { value: mailbox.displayName || '' });
  root.replaceChildren(h('div', { class: 'row' }, h('h2', { style: 'margin:0' }, '⚙️ Email settings'), h('span', { class: 'right' }), h('button', { onclick: () => { crm.navigate('/'); render('/'); } }, '‹ Back to mail')),
    h('div', { class: 'card' },
      h('p', {}, h('b', {}, mailbox.email), h('span', { class: 'muted' }, ` · ${mailbox.provider} · reading ${mailbox.imapHost}, sending ${mailbox.smtpHost}:${mailbox.smtpPort}`)),
      h('p', { class: 'muted' }, `Status: ${mailbox.status}${mailbox.lastSyncAt ? ` · last read ${new Date(mailbox.lastSyncAt).toLocaleString('en-IN')}` : ''}${mailbox.lastError ? ` · ${mailbox.lastError}` : ''}`),
      h('label', {}, 'Name people see'), name, h('label', {}, 'Signature (added to every mail)'), sig,
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: safe(async () => { await api('/mailbox', { method: 'PATCH', body: { signature: sig.value, displayName: name.value } }); crm.toast('Saved'); }) }, 'Save'))),
    h('div', { class: 'card', style: 'margin-top:12px' },
      h('b', {}, 'Change the password or the mailbox'), h('p', { class: 'muted' }, 'Connect again with the new details; One tests them first.'),
      h('button', { onclick: () => { mailbox = { connected: false, canManage: true }; renderConnect(); } }, 'Connect again')),
    h('div', { class: 'card', style: 'margin-top:12px' },
      h('b', {}, 'Disconnect'), h('p', { class: 'muted' }, 'One forgets the password and its list of your mail. Your mail stays on your mail server; nothing is deleted there.'),
      h('button', { class: 'danger', onclick: safe(async () => { if (!confirm('Disconnect the mailbox from One?')) return; const r = await api('/mailbox', { method: 'DELETE' }); crm.toast(r.note); render('/'); }) }, 'Disconnect mailbox')));
}

render();
