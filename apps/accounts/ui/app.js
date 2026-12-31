// Accounts app UI (N3). Runs in the shell's sandboxed frame; everything goes through window.crm (contract in
// apps/web/lib/appFrame.ts). Simple and clear: one thing per screen, plain words, amounts in ₹.
// Pages: Accounts (/: set up, checks, day book, journal, ledgers, opening balances, Inventory events), /checks,
// Bills & expenses (/bills: vendors, bills, expenses, vendor payments, ageing), Reports (/reports: trial balance, P&L,
// balance sheet, ledger / cash / bank book, closing stock, period lock), GST returns (/gst: GSTR-1, GSTR-3B, Tally).
const root = document.getElementById('app');
const ctx = await crm.ready;

const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k === 'value') el.value = v; else if (k === 'checked') el.checked = !!v; else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};
const api = async (path, opts) => { const r = await crm.api(path, opts); if (r.status >= 400) throw new Error(r.data?.error?.message || 'Something went wrong'); return r.data; };
const safe = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { crm.toast(e.message, true); } };
const rs = (v) => { const n = Number(v || 0); return `${n < 0 ? '−' : ''}₹${Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; };
const drcr = (v) => { const n = Number(v || 0); return n === 0 ? '—' : `${rs(Math.abs(n))} ${n > 0 ? 'Dr' : 'Cr'}`; };
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString();

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 12px}.muted{color:var(--muted)}.card{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:12px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}.right{margin-left:auto}.tabs{display:flex;gap:6px;overflow-x:auto;margin-bottom:10px}.tabs button{white-space:nowrap}.tabs button.on{background:var(--accent-soft)}
table{width:100%;border-collapse:collapse;font-size:.92rem}th,td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}td.n,th.n{text-align:right;white-space:nowrap}tr.tot td{font-weight:700}
.form label{display:block;margin-top:10px;font-weight:600;font-size:.9rem}.form input,.form select,.form textarea{width:100%;box-sizing:border-box;min-height:40px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}
.stat{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:10px}.stat b{display:block;font-size:1.25rem}.ok{background:var(--ok-soft);border-radius:10px;padding:8px 12px;margin:6px 0}.warn{background:var(--warn-soft);border-radius:10px;padding:8px 12px;margin:6px 0}
.bad{background:#fde2e2;border-radius:10px;padding:8px 12px;margin:6px 0}.overlay{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-start;justify-content:center;padding:16px 8px;overflow:auto;z-index:10}
.dialog{background:var(--surface);border-radius:16px;padding:16px;width:min(760px,100%)}.lines td input,.lines td select{width:100%;box-sizing:border-box}.mono{font-family:ui-monospace,monospace;font-size:.82rem}.pill{display:inline-block;padding:1px 8px;border-radius:9px;background:var(--soft);font-size:.78rem}`));

let meta = null;
const loadMeta = async () => { meta = await api('/meta'); return meta; };
const ledgerName = (id) => meta.ledgers.find((l) => l.id === id)?.name ?? id;
const ledgerSelect = (value, filter = () => true) => h('select', {}, h('option', { value: '' }, '— choose ledger —'), meta.ledgers.filter(filter).map((l) => h('option', { value: l.id, selected: l.id === value }, l.name)));
function dialog(title, body, onOk, okLabel = 'Save') {
  const ov = h('div', { class: 'overlay', onclick: (e) => { if (e.target === ov) ov.remove(); } });
  const ok = h('button', { class: 'primary', onclick: safe(async () => { ok.disabled = true; try { if ((await onOk()) !== false) ov.remove(); } finally { ok.disabled = false; } }) }, okLabel);
  ov.append(h('div', { class: 'dialog form', role: 'dialog' }, h('h3', { style: 'margin-top:0' }, title), body, h('div', { class: 'row' }, onOk ? ok : null, h('button', { onclick: () => ov.remove() }, onOk ? 'Cancel' : 'Close'))));
  document.body.append(ov);
  return ov;
}
const tabs = (list, cur, onPick) => h('div', { class: 'tabs' }, list.map(([k, label]) => h('button', { class: cur === k ? 'on' : '', onclick: () => onPick(k) }, label)));
const rangeBar = (st, onChange) => {
  const f = h('input', { type: 'date', value: st.from }), t = h('input', { type: 'date', value: st.to });
  return h('div', { class: 'row' }, 'From', f, 'to', t, h('button', { onclick: () => { st.from = f.value; st.to = t.value; onChange(); } }, 'Show'));
};
const range = { from: null, to: null };

// ------------------------------------------------------------------ home: set up, checks, vouchers, ledgers, openings, events
let homeTab = 'daybook';
async function pageHome() {
  const m = meta;
  range.from ??= m.fy.from; range.to ??= m.today;
  const head = [h('h2', {}, 'Accounts'), h('p', { class: 'sub' }, `Financial year ${m.fy.label} · books from ${m.settings.booksStart ?? '— not set up'}${m.settings.lockedUntil ? ` · locked till ${m.settings.lockedUntil}` : ''}`)];
  if (!m.settings.booksStart) {
    const d = h('input', { type: 'date', value: m.fy.from });
    return [...head, h('div', { class: 'card form' }, h('b', {}, 'Set up your books'), h('p', {}, 'Choose the day your books start (usually 1 April). Invoices, credit notes and payments in Inventory from that day are posted by themselves — old ones too.'),
      h('label', {}, 'Books start date'), d, m.me.canSettings ? h('button', { class: 'primary', onclick: safe(async () => {
        await api('/setup', { method: 'POST', body: { booksStart: d.value } });
        crm.toast('Bringing in your Inventory invoices and payments…');
        const r = await api('/rebuild', { method: 'POST', body: {} });
        crm.toast(`Done: ${r.posted} posted, ${r.skipped} skipped${r.failed ? `, ${r.failed} failed` : ''}`, !!r.failed);
        await loadMeta(); render();
      }) }, 'Start my books') : h('p', { class: 'warn' }, 'Ask the owner or an admin to set up Accounts.'))];
  }
  const warn = m.failedEvents || m.waitingEvents ? h('div', { class: 'warn' }, `${m.failedEvents} Inventory document(s) failed, ${m.waitingEvents} waiting. `, h('a', { href: '#', onclick: (e) => { e.preventDefault(); homeTab = 'events'; render(); } }, 'See them')) : null;
  const body = homeTab === 'ledgers' ? await ledgersTab() : homeTab === 'openings' ? await openingsTab() : homeTab === 'events' ? await eventsTab() : await dayBookTab();
  return [...head, warn, tabs([['daybook', 'Day book'], ['ledgers', 'Ledgers'], ['openings', 'Opening balances'], ['events', 'From Inventory']], homeTab, (k) => { homeTab = k; render(); }), body];
}

async function dayBookTab() {
  const r = await api(`/vouchers?${qs({ from: range.from, to: range.to })}`);
  return h('div', {}, rangeBar(range, render), h('div', { class: 'row' },
    meta.me.canPost ? h('button', { class: 'primary', onclick: () => journalDialog('journal') }, '+ Journal') : null,
    meta.me.canPost ? h('button', { onclick: () => journalDialog('contra') }, '+ Contra (cash ↔ bank)') : null),
    r.data.length ? h('table', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'No.'), h('th', {}, 'Type'), h('th', {}, 'Narration'), h('th', { class: 'n' }, 'Amount')),
      r.data.map((v) => h('tr', { style: 'cursor:pointer', onclick: () => voucherDialog(v.id) }, h('td', {}, v.date), h('td', {}, v.number), h('td', {}, v.type.replace('_', ' ')),
        h('td', {}, v.narration ?? '', v.status === 'reversed' ? h('span', { class: 'pill' }, ' reversed') : null, v.note ? h('div', { class: 'muted' }, v.note) : null), h('td', { class: 'n' }, rs(v.amount)))))
      : h('p', { class: 'muted' }, 'No vouchers in these dates.'));
}
async function voucherDialog(id) {
  const v = await api(`/vouchers/${id}`);
  const note = h('input', { placeholder: 'Add a note (for example from your CA)' });
  const reason = h('input', { placeholder: 'Why reverse? (shown on the reversal voucher)' });
  const canRev = meta.me.canPost && v.status === 'posted' && !v.reversal_of && !v.source;
  dialog(`${v.number} · ${v.date}`, h('div', {},
    h('p', {}, v.narration ?? ''), v.note ? h('p', { class: 'warn' }, v.note) : null,
    h('table', {}, h('tr', {}, h('th', {}, 'Ledger'), h('th', {}, 'Bill'), h('th', { class: 'n' }, 'Debit'), h('th', { class: 'n' }, 'Credit')),
      v.entries.map((e) => h('tr', {}, h('td', {}, e.ledger), h('td', {}, e.billRef ?? ''), h('td', { class: 'n' }, Number(e.dr) ? rs(e.dr) : ''), h('td', { class: 'n' }, Number(e.cr) ? rs(e.cr) : '')))),
    v.source === 'inventory' ? h('p', { class: 'muted' }, 'Posted from Inventory. To correct it, make a credit note (or cancel the IRN and void) in Inventory — Accounts follows.') : null,
    v.notes?.length ? h('div', {}, h('b', {}, 'Notes'), v.notes.map((n) => h('p', { class: 'muted' }, `${new Date(n.at).toLocaleString('en-IN')}: ${n.body}`))) : null,
    meta.me.canExport || meta.me.canPost ? h('div', { class: 'row' }, note, h('button', { onclick: safe(async () => { await api(`/vouchers/${id}/notes`, { method: 'POST', body: { body: note.value } }); crm.toast('Note added'); }) }, 'Add note')) : null,
    canRev ? h('div', { class: 'row' }, reason, h('button', { onclick: safe(async () => { const r = await api(`/vouchers/${id}/reverse`, { method: 'POST', body: { reason: reason.value } }); crm.toast(`Reversed by ${r.number}`); document.querySelector('.overlay')?.remove(); render(); }) }, 'Reverse')) : null), null);
}
function journalDialog(type) {
  const date = h('input', { type: 'date', value: meta.today }), narr = h('input', { placeholder: 'Narration' });
  const filter = type === 'contra' ? (l) => l.groupId === 'cash_in_hand' || l.groupId === 'bank_accounts' : () => true;
  const tbody = h('tbody');
  const total = h('p', { class: 'muted' });
  const recalc = () => { let d = 0, c = 0; for (const tr of tbody.children) { d += Number(tr.dr.value || 0); c += Number(tr.cr.value || 0); } total.textContent = `Debit ${rs(d)} · Credit ${rs(c)}${Math.abs(d - c) > 0.001 ? ` · differ by ${rs(Math.abs(d - c))}` : ' · balanced'}`; };
  const addLine = () => { const sel = ledgerSelect('', filter), dr = h('input', { type: 'number', step: '0.01', min: '0', oninput: recalc }), cr = h('input', { type: 'number', step: '0.01', min: '0', oninput: recalc });
    const tr = h('tr', {}, h('td', {}, sel), h('td', {}, dr), h('td', {}, cr)); Object.assign(tr, { sel, dr, cr }); tbody.append(tr); };
  addLine(); addLine();
  dialog(type === 'contra' ? 'Contra: cash ↔ bank' : 'Journal', h('div', {}, h('label', {}, 'Date'), date, h('label', {}, 'Narration'), narr,
    h('table', { class: 'lines' }, h('tr', {}, h('th', {}, 'Ledger'), h('th', {}, 'Debit'), h('th', {}, 'Credit')), tbody), h('button', { onclick: addLine }, '+ line'), total), async () => {
    const lines = [...tbody.children].filter((tr) => tr.sel.value).map((tr) => ({ ledgerId: tr.sel.value, dr: tr.dr.value || 0, cr: tr.cr.value || 0 }));
    const v = await api('/vouchers', { method: 'POST', body: { type, date: date.value, narration: narr.value || null, lines } });
    crm.toast(`Posted ${v.number}`); render();
  }, 'Post');
}

async function ledgersTab() {
  const r = await api('/ledgers');
  const byGroup = new Map();
  for (const l of r.data) { const a = byGroup.get(l.groupId) ?? []; a.push(l); byGroup.set(l.groupId, a); }
  return h('div', {}, meta.me.canSettings ? h('div', { class: 'row' }, h('button', { class: 'primary', onclick: ledgerDialog }, '+ Ledger'), h('button', { onclick: groupDialog }, '+ Group')) : null,
    meta.groups.filter((g) => byGroup.has(g.id)).map((g) => h('div', { class: 'card' }, h('b', {}, g.name), h('table', {}, byGroup.get(g.id).map((l) => h('tr', {},
      h('td', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); go(`/reports?ledger=${encodeURIComponent(l.id)}`); } }, l.name), l.gstin ? h('span', { class: 'muted mono' }, ` ${l.gstin}`) : null),
      h('td', { class: 'n' }, drcr(l.balance))))))));
}
function ledgerDialog() {
  const name = h('input'), group = h('select', {}, meta.groups.filter((g) => !['sundry_debtors', 'sundry_creditors'].includes(g.id)).map((g) => h('option', { value: g.id }, g.name)));
  const gstin = h('input', { placeholder: 'optional' }), bank = h('input', { placeholder: 'Bank name (bank accounts only)' }), acno = h('input', { placeholder: 'Account number (only the last 4 digits are kept)' }), ifsc = h('input', { placeholder: 'IFSC' });
  dialog('New ledger', h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Group'), group, h('label', {}, 'GSTIN'), gstin, h('label', {}, 'Bank details'), bank, acno, ifsc), async () => {
    await api('/ledgers', { method: 'POST', body: { name: name.value, groupId: group.value, gstin: gstin.value || null, ...(group.value === 'bank_accounts' ? { bank: { bankName: bank.value || undefined, accountNo: acno.value || undefined, ifsc: ifsc.value || undefined } } : {}) } });
    crm.toast('Ledger added'); await loadMeta(); render();
  });
}
function groupDialog() {
  const name = h('input'), parent = h('select', {}, meta.groups.map((g) => h('option', { value: g.id }, g.name)));
  dialog('New group', h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Under'), parent), async () => { await api('/groups', { method: 'POST', body: { name: name.value, parentId: parent.value } }); crm.toast('Group added'); await loadMeta(); render(); });
}

async function openingsTab() {
  const r = await api('/openings');
  const rows = r.data.map((l) => { const v = Number(l.opening); return { l, dr: h('input', { type: 'number', step: '0.01', min: '0', value: v > 0 ? v : '' }), cr: h('input', { type: 'number', step: '0.01', min: '0', value: v < 0 ? -v : '' }) }; });
  return h('div', { class: 'card' }, h('p', {}, `Balances on ${r.booksStart}. Debit must equal credit; any difference shows as "Opening Difference" until fixed.`),
    h('div', { class: Number(r.difference) === 0 ? 'ok' : 'warn' }, Number(r.difference) === 0 ? 'Opening balances agree (debit = credit).' : `Difference: ${drcr(r.difference)}`),
    h('table', { class: 'lines' }, h('tr', {}, h('th', {}, 'Ledger'), h('th', {}, 'Debit'), h('th', {}, 'Credit')), rows.map((x) => h('tr', {}, h('td', {}, x.l.ledger), h('td', {}, x.dr), h('td', {}, x.cr)))),
    meta.me.canSettings ? h('button', { class: 'primary', onclick: safe(async () => {
      const out = await api('/openings', { method: 'PUT', body: { rows: rows.map((x) => ({ ledgerId: x.l.ledgerId, dr: x.dr.value || 0, cr: x.cr.value || 0 })) } });
      crm.toast(out.balanced ? 'Saved — balanced' : `Saved — difference ${drcr(out.difference)}`, !out.balanced); render();
    }) }, 'Save opening balances') : null);
}

async function eventsTab() {
  const r = await api('/events');
  return h('div', {}, h('div', { class: 'row' },
    meta.me.canPost ? h('button', { onclick: safe(async () => { const x = await api('/events/retry-failed', { method: 'POST', body: {} }); crm.toast(`Tried ${x.data.length}`); await loadMeta(); render(); }) }, 'Retry failed') : null,
    meta.me.canSettings ? h('button', { onclick: safe(async () => { crm.toast('Reading Inventory…'); const x = await api('/rebuild', { method: 'POST', body: {} }); crm.toast(`Rebuild: ${x.posted} posted, ${x.reversed} reversed, ${x.duplicate} already in, ${x.failed} failed`, !!x.failed); await loadMeta(); render(); }) }, 'Rebuild from Inventory') : null),
    h('p', { class: 'muted' }, 'Rebuild posts anything missing since the books start and reverses invoices that became void / IRN-cancelled. Nothing is posted twice.'),
    h('table', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Event'), h('th', {}, 'Status'), h('th', {}, '')), r.data.map((e) => h('tr', {}, h('td', {}, new Date(e.created_at).toLocaleString('en-IN')), h('td', {}, e.type),
      h('td', {}, e.status, e.error ? h('div', { class: 'muted' }, e.error) : null),
      h('td', {}, (e.status === 'failed' || e.status === 'waiting') && meta.me.canPost ? h('button', { onclick: safe(async () => { const x = await api(`/events/${encodeURIComponent(e.event_id)}/retry`, { method: 'POST', body: {} }); crm.toast(x.status); await loadMeta(); render(); }) }, 'Retry') : null)))));
}

// ------------------------------------------------------------------ checks
async function pageChecks() {
  range.from ??= meta.fy.from; range.to ??= meta.today;
  const r = await api(`/checks?${qs({ from: range.from, to: range.to })}`);
  return [h('h2', {}, 'Checks'), h('p', { class: 'sub' }, r.note), rangeBar(range, render),
    r.checks.map((c) => h('div', { class: c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'warn' }, h('b', {}, `${c.ok === true ? '✔' : c.ok === false ? '✘' : '?'} ${c.label}`), h('div', { class: 'muted' }, c.detail)))];
}

// ------------------------------------------------------------------ bills & expenses
let billTab = 'bills';
async function pageBills() {
  const body = billTab === 'vendors' ? await vendorsTab() : billTab === 'payments' ? await paymentsTab() : billTab === 'ageing' ? await ageingTab() : await billsTab();
  return [h('h2', {}, 'Bills & expenses'), h('p', { class: 'sub' }, 'Vendor bills and expenses with GST input credit; payments to vendors. No TDS yet.'),
    tabs([['bills', 'Bills & expenses'], ['vendors', 'Vendors'], ['payments', 'Vendor payments'], ['ageing', 'Ageing']], billTab, (k) => { billTab = k; render(); }), body];
}
async function billsTab() {
  const r = await api('/bills');
  return h('div', {}, meta.me.canPost ? h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => billDialog('bill') }, '+ Vendor bill'), h('button', { onclick: () => billDialog('expense') }, '+ Expense paid now')) : null,
    r.data.length ? h('table', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Bill'), h('th', {}, 'Vendor'), h('th', { class: 'n' }, 'ITC'), h('th', { class: 'n' }, 'Total'), h('th', { class: 'n' }, 'Due'), h('th', {}, '')),
      r.data.map((b) => h('tr', {}, h('td', {}, b.bill_date), h('td', {}, b.bill_no ?? (b.kind === 'expense' ? 'Expense' : ''), b.reverse_charge ? h('span', { class: 'pill' }, ' RCM') : null, b.status === 'reversed' ? h('span', { class: 'pill' }, ' reversed') : null),
        h('td', {}, b.vendor_name ?? b.notes ?? ''), h('td', { class: 'n' }, rs(b.itc)), h('td', { class: 'n' }, rs(b.total)), h('td', { class: 'n' }, b.kind === 'bill' && b.status === 'posted' ? rs(b.due) : ''),
        h('td', {}, meta.me.canPost && b.status === 'posted' ? h('button', { onclick: safe(async () => { const why = prompt('Why reverse this bill?'); if (!why) return; await api(`/bills/${b.id}/reverse`, { method: 'POST', body: { reason: why } }); crm.toast('Reversed'); render(); }) }, 'Reverse') : null))))
      : h('p', { class: 'muted' }, 'No bills yet.'));
}
async function billDialog(kind) {
  const vendors = (await api('/vendors')).data;
  const vendor = h('select', {}, h('option', { value: '' }, '— vendor —'), vendors.map((v) => h('option', { value: v.id }, v.name)));
  const paidFrom = ledgerSelect('cash', (l) => l.groupId === 'cash_in_hand' || l.groupId === 'bank_accounts');
  const no = h('input'), date = h('input', { type: 'date', value: meta.today }), due = h('input', { type: 'date' }), rcm = h('input', { type: 'checkbox' }), round = h('input', { type: 'number', step: '0.01', value: '0' }), notes = h('input');
  const okLed = (l) => !l.partyType && !['duties_taxes', 'cash_in_hand', 'bank_accounts', 'sundry_debtors', 'sundry_creditors'].includes(l.groupId);
  const tbody = h('tbody');
  const addLine = () => { const sel = ledgerSelect(kind === 'bill' ? 'purchases' : 'office_expenses', okLed), hsn = h('input', { placeholder: 'HSN' }), tx = h('input', { type: 'number', step: '0.01', min: '0' }),
    rate = h('select', {}, ['0', '5', '12', '18', '28', '3', '0.25'].map((x) => h('option', { value: x, selected: x === '18' }, `${x}%`))),
    itc = h('select', {}, h('option', { value: 'eligible' }, 'ITC eligible'), h('option', { value: 'blocked' }, 'Blocked 17(5)'));
    const tr = h('tr', {}, h('td', {}, sel), h('td', {}, hsn), h('td', {}, tx), h('td', {}, rate), h('td', {}, itc)); Object.assign(tr, { sel, hsn, tx, rate, itc }); tbody.append(tr); };
  addLine();
  dialog(kind === 'bill' ? 'Vendor bill' : 'Expense paid now', h('div', {},
    kind === 'bill' ? [h('label', {}, 'Vendor'), vendor, h('label', {}, 'Bill number'), no] : [h('label', {}, 'Paid from'), paidFrom, h('label', {}, 'Vendor (optional)'), vendor, h('label', {}, 'Bill number (optional)'), no],
    h('label', {}, 'Bill date'), date, kind === 'bill' ? [h('label', {}, 'Due date (empty = vendor terms)'), due] : null,
    h('label', {}, h('span', {}, rcm, ' Reverse charge (you pay the GST, e.g. legal services, GTA)')),
    h('table', { class: 'lines' }, h('tr', {}, h('th', {}, 'Ledger'), h('th', {}, 'HSN'), h('th', {}, 'Taxable ₹'), h('th', {}, 'GST'), h('th', {}, 'Input credit')), tbody), h('button', { onclick: addLine }, '+ line'),
    h('label', {}, 'Round off (₹, + or −)'), round, h('label', {}, 'Notes'), notes,
    h('p', { class: 'muted' }, 'Bill photo in your Google Drive: coming later. Keep the paper bill.')), async () => {
    const lines = [...tbody.children].filter((tr) => tr.sel.value && tr.tx.value).map((tr) => ({ ledgerId: tr.sel.value, hsn: tr.hsn.value || null, taxable: tr.tx.value, rate: Number(tr.rate.value), itc: tr.itc.value }));
    const r = await api('/bills', { method: 'POST', body: { kind, vendorId: vendor.value || null, ...(kind === 'expense' ? { paidFrom: paidFrom.value } : {}), billNo: no.value || null, billDate: date.value, dueDate: due.value || null,
      reverseCharge: rcm.checked, roundOff: round.value || '0', notes: notes.value || null, lines } });
    crm.toast(`Posted ${r.number}: total ${rs(r.total)}, ITC ${rs(r.itc)}`); render();
  }, 'Post');
}
async function vendorsTab() {
  const r = await api('/vendors');
  const form = (v = {}) => { const f = { name: h('input', { value: v.name ?? '' }), gstin: h('input', { value: v.gstin ?? '' }), stateCode: h('input', { value: v.state_code ?? '', placeholder: '2-digit state code (from GSTIN if empty)' }),
    pan: h('input', { value: v.pan ?? '' }), phone: h('input', { value: v.phone ?? '' }), termsDays: h('input', { type: 'number', value: v.terms_days ?? '' }) };
    return { f, el: h('div', {}, Object.entries({ name: 'Name', gstin: 'GSTIN', stateCode: 'State', pan: 'PAN', phone: 'Phone', termsDays: 'Credit days' }).map(([k, label]) => [h('label', {}, label), f[k]])) }; };
  const body = (f) => ({ name: f.name.value, gstin: f.gstin.value || null, stateCode: f.stateCode.value || null, pan: f.pan.value || null, phone: f.phone.value || null, termsDays: f.termsDays.value ? Number(f.termsDays.value) : null });
  return h('div', {}, meta.me.canPost ? h('button', { class: 'primary', onclick: () => { const x = form(); dialog('New vendor', x.el, async () => { await api('/vendors', { method: 'POST', body: body(x.f) }); crm.toast('Vendor added'); await loadMeta(); render(); }); } }, '+ Vendor') : null,
    h('table', {}, h('tr', {}, h('th', {}, 'Vendor'), h('th', {}, 'GSTIN'), h('th', { class: 'n' }, 'To pay'), h('th', {}, '')), r.data.map((v) => h('tr', {}, h('td', {}, v.name), h('td', { class: 'mono' }, v.gstin ?? ''), h('td', { class: 'n' }, rs(v.due)),
      h('td', {}, meta.me.canPost ? h('button', { onclick: () => { const x = form(v); dialog('Vendor', x.el, async () => { await api(`/vendors/${v.id}`, { method: 'PATCH', body: body(x.f) }); crm.toast('Saved'); await loadMeta(); render(); }); } }, 'Edit') : null)))));
}
async function paymentsTab() {
  const [r, vendors] = await Promise.all([api('/vendor-payments'), api('/vendors')]);
  const name = (id) => vendors.data.find((v) => v.id === id)?.name ?? '';
  return h('div', {}, meta.me.canPay ? h('button', { class: 'primary', onclick: () => {
    const vendor = h('select', {}, vendors.data.map((v) => h('option', { value: v.id }, `${v.name} (to pay ${rs(v.due)})`))), date = h('input', { type: 'date', value: meta.today }), amount = h('input', { type: 'number', step: '0.01', min: '0' });
    const from = ledgerSelect('bank', (l) => l.groupId === 'cash_in_hand' || l.groupId === 'bank_accounts'), ref = h('input', { placeholder: 'UTR / cheque no.' });
    dialog('Pay a vendor', h('div', {}, h('label', {}, 'Vendor'), vendor, h('label', {}, 'Date'), date, h('label', {}, 'Amount'), amount, h('label', {}, 'Paid from'), from, h('label', {}, 'Reference'), ref, h('p', { class: 'muted' }, 'Settles the oldest open bills first; anything more is an advance.')), async () => {
      const p = await api('/vendor-payments', { method: 'POST', body: { vendorId: vendor.value, date: date.value, amount: amount.value, fromLedgerId: from.value, reference: ref.value || null } });
      crm.toast(`Paid (${p.number})${Number(p.advance) ? `, advance ${rs(p.advance)}` : ''}`); render();
    }, 'Pay');
  } }, '+ Pay vendor') : null,
  h('table', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Vendor'), h('th', {}, 'Bills'), h('th', { class: 'n' }, 'Amount'), h('th', {}, '')), r.data.map((p) => h('tr', {}, h('td', {}, p.date), h('td', {}, name(p.vendor_id)),
    h('td', {}, (Array.isArray(p.allocations) ? p.allocations : JSON.parse(p.allocations || '[]')).map((a) => a.billNo).join(', ')), h('td', { class: 'n' }, rs(p.amount), p.status === 'reversed' ? ' (reversed)' : ''),
    h('td', {}, meta.me.canPay && p.status === 'posted' ? h('button', { onclick: safe(async () => { const why = prompt('Why reverse this payment?'); if (!why) return; await api(`/vendor-payments/${p.id}/reverse`, { method: 'POST', body: { reason: why } }); crm.toast('Reversed'); render(); }) }, 'Reverse') : null)))));
}
let ageKind = 'debtors';
async function ageingTab() {
  const r = await api(`/ageing?kind=${ageKind}`);
  return h('div', {}, tabs([['debtors', 'Customers (to receive)'], ['creditors', 'Vendors (to pay)']], ageKind, (k) => { ageKind = k; render(); }),
    h('table', {}, h('tr', {}, h('th', {}, ageKind === 'debtors' ? 'Customer' : 'Vendor'), h('th', { class: 'n' }, '0–30'), h('th', { class: 'n' }, '31–60'), h('th', { class: 'n' }, '61–90'), h('th', { class: 'n' }, '90+'), ageKind === 'debtors' ? h('th', { class: 'n' }, 'On account') : null, h('th', { class: 'n' }, 'Total')),
      r.data.map((x) => h('tr', {}, h('td', {}, x.ledger ?? x.vendor), h('td', { class: 'n' }, rs(x.b0)), h('td', { class: 'n' }, rs(x.b30)), h('td', { class: 'n' }, rs(x.b60)), h('td', { class: 'n' }, rs(x.b90)), ageKind === 'debtors' ? h('td', { class: 'n' }, rs(x.onAccount)) : null, h('td', { class: 'n' }, rs(x.total))))));
}

// ------------------------------------------------------------------ reports
let repTab = 'tb';
async function pageReports() {
  range.from ??= meta.fy.from; range.to ??= meta.today;
  const led = new URLSearchParams(path.split('?')[1] || '').get('ledger');
  if (led) repTab = 'ledger';
  const body = repTab === 'pl' ? await plTab() : repTab === 'bs' ? await bsTab() : repTab === 'ledger' ? await statementTab(led) : repTab === 'stock' ? await stockTab() : repTab === 'lock' ? await lockTab() : await tbTab();
  return [h('h2', {}, 'Reports'), h('p', { class: 'sub' }, 'Verify with your CA before filing.'),
    tabs([['tb', 'Trial balance'], ['pl', 'Profit & loss'], ['bs', 'Balance sheet'], ['ledger', 'Ledger / cash / bank book'], ['stock', 'Closing stock'], ['lock', 'Lock period']], repTab, (k) => { repTab = k; if (path.includes('?')) path = '/reports'; render(); }),
    repTab !== 'stock' && repTab !== 'lock' ? rangeBar(range, render) : null,
    meta.me.canExport && ['tb', 'pl', 'bs'].includes(repTab) ? h('button', { onclick: () => crm.open(`/reports/download?${qs({ from: range.from, to: range.to })}`) }, '⬇ Excel (trial balance, P&L, balance sheet)') : null, body];
}
async function tbTab() {
  const r = await api(`/reports/trial-balance?${qs({ from: range.from, to: range.to })}`);
  return h('div', { class: 'card' }, h('div', { class: r.balanced ? 'ok' : 'bad' }, r.balanced ? 'Debit = credit' : 'Does not balance'),
    h('table', {}, h('tr', {}, h('th', {}, 'Ledger'), h('th', {}, 'Group'), h('th', { class: 'n' }, 'Debit'), h('th', { class: 'n' }, 'Credit')), r.rows.map((x) => h('tr', {}, h('td', {}, x.ledger), h('td', { class: 'muted' }, x.group), h('td', { class: 'n' }, Number(x.dr) ? rs(x.dr) : ''), h('td', { class: 'n' }, Number(x.cr) ? rs(x.cr) : ''))),
      h('tr', { class: 'tot' }, h('td', {}, 'Total'), h('td', {}), h('td', { class: 'n' }, rs(r.totalDr)), h('td', { class: 'n' }, rs(r.totalCr)))));
}
async function plTab() {
  const r = await api(`/reports/pl?${qs({ from: range.from, to: range.to })}`);
  const rows = (list) => list.map((x) => h('tr', {}, h('td', {}, x.ledger), h('td', { class: 'n' }, rs(x.amount))));
  return h('div', { class: 'card' }, r.trading.closingStockTyped ? null : h('div', { class: 'warn' }, `Closing stock for ${range.to} is not typed: the opening stock is used. Reports → Closing stock.`),
    h('table', {}, h('tr', {}, h('th', { colspan: 2 }, 'Trading')), h('tr', {}, h('td', {}, 'Opening stock'), h('td', { class: 'n' }, rs(r.trading.openingStock))), rows(r.trading.expenses), rows(r.trading.income),
      h('tr', {}, h('td', {}, 'Closing stock'), h('td', { class: 'n' }, rs(r.trading.closingStock))), h('tr', { class: 'tot' }, h('td', {}, 'Gross profit'), h('td', { class: 'n' }, rs(r.grossProfit))),
      h('tr', {}, h('th', { colspan: 2 }, 'Other income and expenses')), rows(r.indirect.income), r.indirect.expenses.map((x) => h('tr', {}, h('td', {}, x.ledger), h('td', { class: 'n' }, rs(-Number(x.amount))))),
      h('tr', { class: 'tot' }, h('td', {}, Number(r.netProfit) >= 0 ? 'Net profit' : 'Net loss'), h('td', { class: 'n' }, rs(r.netProfit)))));
}
async function bsTab() {
  const r = await api(`/reports/bs?${qs({ asOf: range.to })}`);
  const side = (title, groups, total) => h('div', { class: 'card' }, h('b', {}, title), h('table', {}, groups.map((g) => [h('tr', { class: 'tot' }, h('td', {}, g.group), h('td', { class: 'n' }, rs(g.amount))), g.ledgers.map((l) => h('tr', {}, h('td', { class: 'muted' }, `   ${l.ledger}`), h('td', { class: 'n muted' }, rs(l.amount))))]),
    h('tr', { class: 'tot' }, h('td', {}, 'Total'), h('td', { class: 'n' }, rs(total)))));
  return h('div', {}, h('div', { class: r.balanced ? 'ok' : 'bad' }, r.balanced ? `Balance sheet on ${r.asOf} agrees` : 'Assets and liabilities differ'), h('div', { class: 'grid', style: 'grid-template-columns:1fr 1fr' }, side('Liabilities', r.liabilities, r.totalLiabilities), side('Assets', r.assets, r.totalAssets)));
}
async function statementTab(led) {
  const sel = ledgerSelect(led ?? 'cash');
  const out = h('div');
  const show = safe(async () => {
    if (!sel.value) return;
    const r = await api(`/books/${encodeURIComponent(sel.value)}?${qs({ from: range.from, to: range.to })}`);
    out.replaceChildren(h('table', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Voucher'), h('th', {}, 'Narration'), h('th', { class: 'n' }, 'Debit'), h('th', { class: 'n' }, 'Credit'), h('th', { class: 'n' }, 'Balance')),
      h('tr', {}, h('td', {}, ''), h('td', {}, ''), h('td', {}, 'Opening'), h('td', {}), h('td', {}), h('td', { class: 'n' }, drcr(r.opening))),
      r.lines.map((l) => h('tr', {}, h('td', {}, l.date), h('td', {}, l.number), h('td', {}, l.narration, l.billRef ? h('span', { class: 'muted' }, ` · ${l.billRef}`) : null), h('td', { class: 'n' }, Number(l.dr) ? rs(l.dr) : ''), h('td', { class: 'n' }, Number(l.cr) ? rs(l.cr) : ''), h('td', { class: 'n' }, drcr(l.balance)))),
      h('tr', { class: 'tot' }, h('td', {}), h('td', {}), h('td', {}, 'Closing'), h('td', {}), h('td', {}), h('td', { class: 'n' }, drcr(r.closing)))));
  });
  sel.addEventListener('change', show); show();
  return h('div', { class: 'card' }, h('div', { class: 'row' }, sel, meta.me.canExport ? h('button', { onclick: () => crm.open(`/books/${encodeURIComponent(sel.value)}?${qs({ from: range.from, to: range.to, format: 'csv' })}`) }, '⬇ CSV') : null), out);
}
async function stockTab() {
  const r = await api('/closing-stock');
  const d = h('input', { type: 'date', value: meta.today }), a = h('input', { type: 'number', step: '0.01', min: '0' }), n = h('input', { placeholder: 'How it was counted (optional)' });
  return h('div', { class: 'card form' }, h('p', {}, 'Type the value of your stock at the end of each period (month or year). The P&L and balance sheet use it. Automatic stock value from Inventory comes later.'),
    meta.me.canSettings ? [h('label', {}, 'Period end'), d, h('label', {}, 'Closing stock value ₹'), a, h('label', {}, 'Note'), n, h('button', { class: 'primary', onclick: safe(async () => { await api('/closing-stock', { method: 'PUT', body: { date: d.value, amount: a.value || 0, note: n.value || null } }); crm.toast('Saved'); render(); }) }, 'Save')] : null,
    h('table', {}, r.data.map((x) => h('tr', {}, h('td', {}, x.date), h('td', { class: 'n' }, rs(x.amount)), h('td', { class: 'muted' }, x.note ?? '')))));
}
async function lockTab() {
  const r = await api('/lock');
  const d = h('input', { type: 'date', value: r.lockedUntil ?? '' }), why = h('input', { placeholder: 'Reason (for example "May GST filed")' });
  return h('div', { class: 'card form' }, h('p', {}, r.lockedUntil ? `Locked till ${r.lockedUntil}: nothing can be posted or reversed on or before it. Invoices from Inventory dated in the locked period are posted on the first open day, with a note.` : 'Nothing is locked.'),
    meta.me.canSettings ? [h('label', {}, 'Lock till'), d, h('label', {}, 'Reason'), why, h('div', { class: 'row' }, h('button', { class: 'primary', onclick: safe(async () => { await api('/lock', { method: 'POST', body: { until: d.value, reason: why.value || null } }); crm.toast('Locked'); await loadMeta(); render(); }) }, 'Lock'),
      meta.me.canUnlock && r.lockedUntil ? h('button', { onclick: safe(async () => { if (!why.value) throw new Error('Write the reason to unlock'); await api('/unlock', { method: 'POST', body: { until: d.value && d.value < r.lockedUntil ? d.value : null, reason: why.value } }); crm.toast('Unlocked (logged)'); await loadMeta(); render(); }) }, 'Unlock (owner / admin)') : null)] : null,
    h('table', {}, r.history.map((x) => h('tr', {}, h('td', {}, new Date(x.at).toLocaleString('en-IN')), h('td', {}, x.action), h('td', {}, x.locked_until ?? '—'), h('td', { class: 'muted' }, x.reason ?? '')))));
}

// ------------------------------------------------------------------ GST returns + Tally
let gstTab = 'gstr1';
let month = null;
async function pageGst() {
  month ??= meta.today.slice(0, 7);
  const m = h('input', { type: 'month', value: month, onchange: (e) => { month = e.target.value; render(); } });
  const body = gstTab === 'gstr3b' ? await g3bTab() : gstTab === 'tally' ? await tallyTab() : await g1Tab();
  return [h('h2', {}, 'GST returns'), h('p', { class: 'sub' }, 'Files for the free GST offline tool and your CA. Verify with your CA before filing.'),
    tabs([['gstr1', 'GSTR-1'], ['gstr3b', 'GSTR-3B summary'], ['tally', 'Tally export']], gstTab, (k) => { gstTab = k; render(); }), gstTab !== 'tally' ? h('div', { class: 'row' }, 'Month', m) : null, body];
}
async function g1Tab() {
  const r = await api(`/gst/gstr1?month=${month}`);
  const count = (k) => (r.rows[k] || []).length;
  return h('div', { class: 'card' }, h('div', { class: 'warn' }, r.warning), h('div', { class: r.totals.match ? 'ok' : 'bad' }, `Taxable in documents ${rs(r.totals.documentsTaxable)} · in HSN summary ${rs(r.totals.hsnTaxable)}`),
    h('div', { class: 'grid' }, [['b2b', 'B2B invoices'], ['b2cl', 'B2C large'], ['b2cs', 'B2C small (rows)'], ['cdnr', 'Credit notes (registered)'], ['cdnur', 'Credit notes (unregistered)'], ['hsn', 'HSN rows'], ['docs', 'Document series']].map(([k, label]) => h('div', { class: 'stat' }, h('b', {}, count(k)), label))),
    meta.me.canExport ? h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => crm.open(`/gst/gstr1/download?month=${month}&format=json`) }, '⬇ JSON for the offline tool'), h('button', { onclick: () => crm.open(`/gst/gstr1/download?month=${month}&format=xls`) }, '⬇ Excel')) : null);
}
async function g3bTab() {
  const r = await api(`/gst/gstr3b?month=${month}`);
  const row = (label, x) => h('tr', {}, h('td', {}, label), h('td', { class: 'n' }, x.taxable != null ? rs(x.taxable) : ''), h('td', { class: 'n' }, rs(x.igst)), h('td', { class: 'n' }, rs(x.cgst)), h('td', { class: 'n' }, rs(x.sgst)), h('td', { class: 'n' }, rs(x.cess)));
  return h('div', { class: 'card' }, h('div', { class: 'warn' }, r.warning),
    h('table', {}, h('tr', {}, h('th', {}, 'Table'), h('th', { class: 'n' }, 'Taxable'), h('th', { class: 'n' }, 'IGST'), h('th', { class: 'n' }, 'CGST'), h('th', { class: 'n' }, 'SGST'), h('th', { class: 'n' }, 'Cess')),
      row('3.1(a) Outward taxable', r.t31.a), row('3.1(c) Nil / exempt', r.t31.c), row('3.1(d) Inward reverse charge', r.t31.d), row('4(A)(3) ITC reverse charge', r.t4.a3), row('4(A)(5) ITC all other', r.t4.a5),
      row('4(B)(1) ITC reversed 17(5)', r.t4.b1), row('4(C) Net ITC', r.t4.net), h('tr', { class: 'tot' }, h('td', {}, 'Tax to pay after ITC (estimate)'), h('td', {}), h('td', { class: 'n' }, rs(r.payableAfterItc.igst)), h('td', { class: 'n' }, rs(r.payableAfterItc.cgst)), h('td', { class: 'n' }, rs(r.payableAfterItc.sgst)), h('td', { class: 'n' }, rs(r.payableAfterItc.cess)))),
    r.t32.length ? h('p', {}, `3.2 inter-state to unregistered: ${r.t32.map((x) => `POS ${x.pos} ${rs(x.taxable)}`).join(', ')}`) : null,
    meta.me.canExport ? h('button', { onclick: () => crm.open(`/gst/gstr3b/download?month=${month}&format=xls`) }, '⬇ Excel') : null);
}
async function tallyTab() {
  range.from ??= meta.fy.from; range.to ??= meta.today;
  const r = meta.me.canExport ? await api(`/tally?${qs({ from: range.from, to: range.to })}`) : null;
  return h('div', { class: 'card' }, rangeBar(range, render), h('p', {}, 'Import in TallyPrime: Gateway of Tally → Import → Masters (first file), then Vouchers. Sales, credit notes and receipts from Inventory are left out by default — the Inventory "Tally" page exports those.'),
    r ? [h('div', { class: r.problems.length ? 'bad' : 'ok' }, r.problems.length ? r.problems.join('; ') : `${r.vouchers} vouchers ready, every one balanced`),
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => crm.open(`/tally?${qs({ from: range.from, to: range.to, part: 'masters' })}`) }, '⬇ 1. Masters'), h('button', { class: 'primary', onclick: () => crm.open(`/tally?${qs({ from: range.from, to: range.to, part: 'vouchers' })}`) }, '⬇ 2. Vouchers'))]
      : h('p', { class: 'muted' }, 'Needs the download permission.'));
}

// ------------------------------------------------------------------ routing
let path = ctx.path || '/';
function go(p) { path = p; crm.navigate(p); render(); }
crm.onPath((p) => { path = p; render(); });
async function render() {
  try {
    if (!meta) await loadMeta();
    const p = path.split('?')[0];
    const page = p.startsWith('/bills') ? await pageBills() : p.startsWith('/reports') ? await pageReports() : p.startsWith('/gst') ? await pageGst() : p.startsWith('/checks') ? await pageChecks() : await pageHome();
    root.replaceChildren(...[page].flat(Infinity).filter(Boolean),
      h('p', { class: 'muted', style: 'margin-top:24px' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); go('/checks'); } }, 'Checks'), ' · amounts in ₹ · verify with your CA before filing'));
  } catch (e) { root.replaceChildren(h('div', { class: 'card' }, h('p', {}, e.message), h('button', { onclick: () => render() }, 'Try again'))); }
}
render();
