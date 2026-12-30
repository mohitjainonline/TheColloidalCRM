// Field sales app UI (N18). Runs in the shell's sandboxed frame; everything goes through window.crm (contract in
// apps/web/lib/appFrame.ts). Phone first: big buttons, one thing per screen. The phone's location comes from the shell
// (crm.locate: the browser asks the person once); the frame itself has no location access.
// Pages: My day (/), a visit (/v/<id>), Beats (/beats), Field team (/team: live check-ins, missed, attendance, leaderboard, targets, settings).
// Offline is not here (the N12 Android app will queue visits offline).
const root = document.getElementById('app');
const ctx = await crm.ready;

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
const time = (v) => (v ? new Date(v).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '');
const rs = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const OUT = { order: ['Order', '#16a34a'], no_order: ['No order', '#dc2626'], payment: ['Payment', '#2563eb'], note: ['Note', '#6b7280'] };

document.head.append(h('style', {}, `h2{margin:0 0 4px}.sub{color:var(--muted);margin:0 0 12px}.muted{color:var(--muted)}.card{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:12px}
.big{width:100%;min-height:56px;font-size:1.1rem;font-weight:600;border-radius:14px;margin:6px 0}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}.right{margin-left:auto}
.badge{display:inline-block;padding:2px 9px;border-radius:9px;font-size:.78rem;color:#fff;white-space:nowrap}.shop{display:flex;align-items:center;gap:10px;padding:12px 4px;border-bottom:1px solid var(--line)}
.shop .n{flex:1;min-width:0}.shop button{min-height:48px;min-width:96px}.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px}.stat{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:10px}
.stat b{display:block;font-size:1.35rem}.bar{height:6px;background:var(--soft);border-radius:3px;overflow:hidden;margin-top:4px}.bar i{display:block;height:100%;background:var(--accent)}
.tabs{display:flex;gap:6px;overflow-x:auto;margin-bottom:10px}.tabs button{white-space:nowrap}.tabs button.on{background:var(--accent-soft)}.form label{display:block;margin-top:10px;font-weight:600;font-size:.9rem}
.form input,.form select,.form textarea{width:100%;box-sizing:border-box;min-height:48px}textarea{font:inherit}.warn{background:var(--warn-soft);border-radius:10px;padding:10px 12px;margin:8px 0}
.ok{background:var(--ok-soft);border-radius:10px;padding:10px 12px;margin:8px 0}.overlay{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:flex-start;justify-content:center;padding:16px 8px;overflow:auto;z-index:10}
.dialog{background:var(--surface);border-radius:16px;padding:16px;width:min(560px,100%)}.choice{display:grid;grid-template-columns:1fr 1fr;gap:8px}.choice button{min-height:64px;font-weight:600}.choice button.on{background:var(--accent);color:var(--accent-fg)}
.line{display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid var(--line)}.line .n{flex:1;min-width:0}.line input{width:80px}.mono{font-family:ui-monospace,monospace;font-size:.82rem}`));

let meta = null;
const loadMeta = async () => { meta = await api('/meta'); return meta; };
function dialog(title, body, onOk, okLabel = 'Save') {
  const ov = h('div', { class: 'overlay', onclick: (e) => { if (e.target === ov) ov.remove(); } });
  const ok = h('button', { class: 'primary big', onclick: safe(async () => { ok.disabled = true; try { if ((await onOk()) !== false) ov.remove(); } finally { ok.disabled = false; } }) }, okLabel);
  ov.append(h('div', { class: 'dialog form', role: 'dialog' }, h('h3', { style: 'margin-top:0' }, title), body, onOk ? ok : null, h('button', { class: 'big', onclick: () => ov.remove() }, 'Cancel')));
  document.body.append(ov);
  return ov;
}

/** The phone's location through the shell; null when the person says no or it is not available (the server decides if that is OK). */
async function locate() {
  if (!crm.locate) return null;
  crm.toast('Getting your location…');
  const r = await crm.locate();
  if (r.status !== 200) { crm.toast(r.data?.error?.message || 'Location is off. Allow location for this site in the browser.', true); return null; }
  return r.data;
}
const accText = (l) => (l ? `±${Math.round(l.accuracy)} m` : 'no location');

// ------------------------------------------------------------------ My day
async function pageDay() {
  const d = await api('/today');
  const a = d.attendance;
  const wrap = h('div');
  wrap.append(h('h2', {}, `${d.weekday}, ${new Date(d.day + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`));
  if (!a) wrap.append(h('div', { class: 'card' }, h('p', { class: 'muted' }, 'Start your day to check in at shops. Your phone will ask to share your location.'),
    h('button', { class: 'primary big', onclick: safe(async () => { const l = await locate(); await api('/day/start', { method: 'POST', body: { location: l } }); crm.toast('Day started'); render(); }) }, '▶ Start day')));
  else wrap.append(h('div', { class: 'row muted' }, `Day started ${time(a.startAt)}`, a.endAt ? ` · ended ${time(a.endAt)} (${a.hours} h)` : ''));
  if (d.open) wrap.append(h('div', { class: 'card ok' }, h('b', {}, `In shop: ${d.open.customerName}`), h('div', { class: 'muted' }, `since ${time(d.open.inAt)}`),
    h('button', { class: 'primary big', onclick: () => go(`/v/${d.open.id}`) }, 'Open visit')));

  // today's numbers against the month's target
  const m = d.month, t = d.today || {};
  const stat = (label, val, got, want) => h('div', { class: 'stat' }, h('span', { class: 'muted' }, label), h('b', {}, val), want ? h('div', { class: 'bar' }, h('i', { style: `width:${Math.min(100, Math.round(got / want * 100))}%` })) : null,
    want ? h('small', { class: 'muted' }, `month ${Math.round(got / want * 100)}% of ${label === 'Orders' ? rs(want) : want}`) : null);
  wrap.append(h('div', { class: 'stats' }, stat('Visits today', t.visits ?? 0, m.visits, m.target?.visits), stat('Orders', rs(t.ordersValue), m.ordersValue, m.target?.ordersValue),
    stat('Collected', rs(t.collected)), stat('New shops', t.newShops ?? 0, m.newShops, m.target?.newShops)));

  // today's beat(s)
  if (!d.beats.length) wrap.append(h('div', { class: 'card muted' }, 'No beat for today. Check in at any shop below.'));
  for (const b of d.beats) {
    const done = b.shops.filter((s) => s.state === 'visited').length;
    wrap.append(h('div', { class: 'card' }, h('div', { class: 'row' }, h('b', {}, `🗺️ ${b.name}`), h('span', { class: 'right muted' }, `${done} / ${b.shops.length}`)),
      b.shops.map((s, i) => h('div', { class: 'shop' }, h('span', { class: 'muted' }, i + 1), h('div', { class: 'n' }, h('div', {}, s.name), s.outcome ? h('span', { class: 'badge', style: `background:${OUT[s.outcome][1]}` }, OUT[s.outcome][0]) : null,
        s.map ? h('a', { href: '#', class: 'muted', style: 'margin-left:6px;font-size:.85rem', onclick: (e) => { e.preventDefault(); crm.external(s.map); } }, 'map') : null),
        s.state === 'pending' ? h('button', { class: 'primary', disabled: !a || a.endAt || d.open ? true : null, onclick: safe(() => checkIn(s.customerId, b.id)) }, 'Check in')
          : s.state === 'in_shop' ? h('button', { onclick: () => go(`/v/${s.visitId}`) }, 'Open') : h('button', { onclick: () => go(`/v/${s.visitId}`) }, '✓')))));
  }
  if (a && !a.endAt) wrap.append(h('div', { class: 'card' },
    h('button', { class: 'big', disabled: d.open ? true : null, onclick: () => pickShop() }, '🏪 Check in at another shop'),
    h('button', { class: 'big', onclick: () => newShop() }, '➕ New shop'),
    h('button', { class: 'big', disabled: d.open ? true : null, onclick: safe(async () => { if (!confirm('End your day?')) return; const l = await locate(); await api('/day/end', { method: 'POST', body: { location: l } }); crm.toast('Day ended'); render(); }) }, '⏹ End day')));
  if (d.visits.length) wrap.append(h('div', { class: 'card' }, h('b', {}, 'Visits today'), d.visits.map((v) => h('div', { class: 'shop', onclick: () => go(`/v/${v.id}`) },
    h('div', { class: 'n' }, v.customerName, h('div', { class: 'muted' }, `${time(v.inAt)}${v.outAt ? ` – ${time(v.outAt)}` : ''}${v.far ? ` · ⚠ ${v.distanceM} m from shop` : ''}`)),
    v.outcome ? h('span', { class: 'badge', style: `background:${OUT[v.outcome][1]}` }, OUT[v.outcome][0]) : h('span', { class: 'badge', style: 'background:#7c3aed' }, 'In shop')))));
  return wrap;
}
async function checkIn(customerId, beatId) {
  const l = await locate();
  const v = await api('/visits', { method: 'POST', body: { customerId, beatId: beatId || null, location: l } });
  if (v.far) crm.toast(`You are ${v.distanceM} m from this shop's saved place. The visit is flagged.`, true);
  go(`/v/${v.id}`);
}
function pickShop() {
  const list = h('div'); const q = h('input', { placeholder: 'Shop name, code or phone', autofocus: true });
  const search = safe(async () => { const r = await api(`/customers?q=${encodeURIComponent(q.value)}`);
    list.replaceChildren(r.data.length ? r.data.map((c) => h('div', { class: 'shop' }, h('div', { class: 'n' }, c.name, h('div', { class: 'muted' }, c.code)), h('button', { class: 'primary', onclick: safe(async () => { ov.remove(); await checkIn(c.id); }) }, 'Check in'))) : h('p', { class: 'muted' }, 'No shop found.')); });
  q.addEventListener('input', () => { clearTimeout(q.t); q.t = setTimeout(search, 300); });
  const ov = dialog('Check in at a shop', h('div', {}, q, list), null);
  search();
}
function newShop() {
  const name = h('input', { placeholder: 'Shop name' }), phone = h('input', { placeholder: 'WhatsApp number (optional)', inputmode: 'tel' });
  dialog('New shop', h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Phone'), phone, h('p', { class: 'muted' }, 'Add it while you are at the shop: its place is saved from your location.')), async () => {
    const l = await locate();
    const s = await api('/shops', { method: 'POST', body: { name: name.value, phone: phone.value.trim() || null, location: l } });
    crm.toast(`${s.name} added`);
    if (confirm('Check in at this shop now?')) await checkIn(s.id); else render();
  }, 'Add shop');
}

// ------------------------------------------------------------------ one visit: order, payment, check-out
async function pageVisit(id) {
  const v = await api(`/visits/${id}`);
  const mine = v.userId === meta.me.id;
  const wrap = h('div', {}, h('button', { onclick: () => go('/') }, '← My day'), h('h2', { style: 'margin-top:10px' }, v.customerName),
    h('p', { class: 'sub' }, `In ${time(v.inAt)}${v.outAt ? ` · out ${time(v.outAt)}` : ''} · ${v.inLocation ? accText(v.inLocation) : 'no location'}`));
  if (v.far) wrap.append(h('div', { class: 'warn' }, `⚠ Checked in ${v.distanceM} m from the shop's saved place.`));
  if (v.distanceM === null && v.inLocation) wrap.append(h('p', { class: 'muted' }, 'This shop had no saved place; a good location from this visit saved it.'));
  const info = h('div', { class: 'card muted' }, 'Loading the shop’s balance…');
  wrap.append(info);
  api(`/visits/${id}/customer`).then((r) => { info.replaceChildren(r.summary ? h('div', {}, h('div', {}, 'Outstanding: ', h('b', {}, rs(r.summary.outstanding)), r.summary.overdue && Number(r.summary.overdue) > 0 ? h('span', { style: 'color:var(--bad)' }, ` · overdue ${rs(r.summary.overdue)}`) : null),
    r.orders.length ? h('div', {}, 'Last orders: ', r.orders.map((o) => `${o.order_no} ${rs(o.total)}`).join(', ')) : null) : 'No balance from Inventory.'); }, () => info.remove());

  if (v.order) wrap.append(h('div', { class: 'ok' }, `🧾 Order ${v.order.number} · ${rs(v.order.total)}`));
  if (v.payment) wrap.append(h('div', { class: 'ok' }, `💰 ${rs(v.payment.amount)} ${v.payment.method.toUpperCase()}${v.payment.ref ? ` · ${v.payment.ref}` : ''}`));
  if (v.status === 'open' && mine) {
    wrap.append(!v.order ? h('button', { class: 'primary big', onclick: () => orderDialog(v) }, '🧾 Take order') : null,
      !v.payment ? h('button', { class: 'big', onclick: () => paymentDialog(v) }, '💰 Collect payment') : null,
      h('button', { class: 'big', style: 'background:var(--ok);color:#fff;border-color:var(--ok)', onclick: () => checkoutDialog(v) }, '✓ Check out'));
  } else if (v.outcome) wrap.append(h('div', { class: 'card' }, h('span', { class: 'badge', style: `background:${OUT[v.outcome][1]}` }, OUT[v.outcome][0]), v.reason ? ` ${v.reason}` : '', v.note ? h('p', {}, v.note) : null));
  if (v.map) wrap.append(h('button', { class: 'big', onclick: () => crm.external(v.map) }, '📍 Where I checked in (OpenStreetMap)'));
  return wrap;
}
function orderDialog(v) {
  const cart = new Map(); // productId -> { p, qty }
  const list = h('div'), lines = h('div'), total = h('div', { class: 'row' }); const q = h('input', { placeholder: 'Search product or SKU' });
  const draw = safe(async () => {
    lines.replaceChildren([...cart.values()].map((c) => h('div', { class: 'line' }, h('div', { class: 'n' }, c.p.name, h('div', { class: 'muted' }, c.price ? `${rs(c.price)} / ${c.p.uom}` : c.p.sku)),
      h('input', { type: 'number', min: '0', step: 'any', inputmode: 'decimal', value: c.qty, onchange: (e) => { const n = Number(e.target.value); if (n > 0) c.qty = n; else cart.delete(c.p.id); draw(); } }))));
    if (!cart.size) { total.replaceChildren(h('span', { class: 'muted' }, 'Add products from the list.')); return; }
    const r = await api(`/visits/${v.id}/quote`, { method: 'POST', body: { lines: [...cart.values()].map((c) => ({ productId: c.p.id, qty: c.qty })) } });
    for (const l of r.lines) { const c = cart.get(l.productId); if (c) c.price = l.ok ? l.unitPrice : null; }
    const bad = r.lines.filter((l) => !l.ok);
    total.replaceChildren(h('b', {}, `Total ${rs(r.total)}`), h('span', { class: 'muted' }, ' (this customer’s prices, with GST)'), bad.length ? h('div', { class: 'warn' }, bad.map((l) => l.message).join('; ')) : null);
    lines.querySelectorAll('.line .muted').forEach((el, i) => { const c = [...cart.values()][i]; if (c?.price) el.textContent = `${rs(c.price)} / ${c.p.uom}`; });
  });
  const search = safe(async () => { const r = await api(`/products?q=${encodeURIComponent(q.value)}`);
    list.replaceChildren(r.data.slice(0, 12).map((p) => h('div', { class: 'line' }, h('div', { class: 'n' }, p.name, h('div', { class: 'muted' }, p.sku)),
      h('button', { onclick: () => { const c = cart.get(p.id); if (c) c.qty += 1; else cart.set(p.id, { p, qty: Number(p.minQty) > 0 ? Number(p.minQty) : 1 }); draw(); } }, '+')))); });
  q.addEventListener('input', () => { clearTimeout(q.t); q.t = setTimeout(search, 300); });
  dialog(`Order for ${v.customerName}`, h('div', {}, h('b', {}, 'In the order'), lines, total, h('label', {}, 'Add products'), q, list), async () => {
    if (!cart.size) throw new Error('Add at least one product');
    const r = await api(`/visits/${v.id}/order`, { method: 'POST', body: { lines: [...cart.values()].map((c) => ({ productId: c.p.id, qty: c.qty })) } });
    crm.toast(`Order ${r.order.number} placed${r.order.approval === 'pending' ? ' (waits for approval)' : ''}`); render();
  }, 'Place order');
  search(); draw();
}
function paymentDialog(v) {
  let method = 'cash';
  const amount = h('input', { type: 'number', min: '1', step: '0.01', inputmode: 'decimal', placeholder: 'Amount ₹' }), ref = h('input', { placeholder: 'UPI reference (UTR) / cheque number' });
  const btns = h('div', { class: 'choice' }); const refBox = h('div', {}, h('label', {}, 'Reference'), ref);
  const draw = () => { btns.replaceChildren(['cash', 'upi', 'cheque'].map((m) => h('button', { class: m === method ? 'on' : '', onclick: () => { method = m; draw(); } }, m === 'upi' ? 'UPI' : m[0].toUpperCase() + m.slice(1)))); refBox.style.display = method === 'cash' ? 'none' : ''; };
  draw();
  dialog(`Payment from ${v.customerName}`, h('div', {}, h('label', {}, 'Amount'), amount, h('label', {}, 'How'), btns, refBox), async () => {
    const r = await api(`/visits/${v.id}/payment`, { method: 'POST', body: { amount: Number(amount.value), method, ref: ref.value.trim() || null } });
    crm.toast(`${rs(r.amount)} recorded`); render();
  }, 'Save payment');
}
function checkoutDialog(v) {
  let outcome = v.order ? 'order' : v.payment ? 'payment' : 'no_order';
  const reason = h('select', {}, meta.settings.noOrderReasons.map((r) => h('option', { value: r }, r))), note = h('textarea', { rows: 3, placeholder: 'Note (optional)' });
  const btns = h('div', { class: 'choice' }); const rBox = h('div', {}, h('label', {}, 'Why no order?'), reason);
  const draw = () => { btns.replaceChildren(Object.entries(OUT).map(([k, [l]]) => h('button', { class: k === outcome ? 'on' : '', disabled: (k === 'order' && !v.order) || (k === 'payment' && !v.payment) ? true : null, onclick: () => { outcome = k; draw(); } }, l))); rBox.style.display = outcome === 'no_order' ? '' : 'none'; };
  draw();
  dialog('Check out', h('div', {}, btns, rBox, h('label', {}, 'Note'), note), async () => {
    const l = await locate();
    await api(`/visits/${v.id}/checkout`, { method: 'POST', body: { outcome, reason: outcome === 'no_order' ? reason.value : null, note: note.value.trim() || null, location: l } });
    crm.toast('Visit saved'); go('/');
  }, 'Check out');
}

// ------------------------------------------------------------------ beats
async function pageBeats() {
  const r = await api('/beats');
  const name = (id) => meta.people.find((p) => p.id === id)?.name || 'Nobody yet';
  return h('div', {}, h('h2', {}, 'Beats'), h('p', { class: 'sub' }, 'A beat is a route: the shops a salesman visits on a day, in order.'),
    meta.me.canPlan ? h('button', { class: 'primary big', onclick: () => beatDialog(null) }, '➕ New beat') : null,
    r.data.length ? r.data.map((b) => h('div', { class: 'card', onclick: meta.me.canPlan ? () => beatDialog(b) : null },
      h('div', { class: 'row' }, h('b', {}, b.name), b.active ? null : h('span', { class: 'badge', style: 'background:#6b7280' }, 'Off'), h('span', { class: 'right muted' }, b.weekday == null ? 'Any day' : meta.weekdays[b.weekday])),
      h('div', { class: 'muted' }, `${name(b.salesmanId)} · ${b.shops.length} shops`), h('div', { class: 'muted', style: 'font-size:.85rem' }, b.shops.slice(0, 6).map((s) => s.name).join(' → ') + (b.shops.length > 6 ? ' …' : ''))))
      : h('p', { class: 'muted' }, 'No beats yet.'));
}
function beatDialog(b) {
  const shops = (b?.shops || []).map((s) => ({ ...s }));
  const name = h('input', { value: b?.name || '', placeholder: 'e.g. Monday – Sadar Bazar' });
  const day = h('select', {}, h('option', { value: '' }, 'Any day'), meta.weekdays.map((w, i) => h('option', { value: String(i), selected: b?.weekday === i ? true : null }, w)));
  const who = h('select', {}, h('option', { value: '' }, 'Nobody yet'), meta.people.map((p) => h('option', { value: p.id, selected: b?.salesmanId === p.id ? true : null }, p.name)));
  const active = h('input', { type: 'checkbox', checked: b ? b.active : true });
  const list = h('div'), found = h('div'), q = h('input', { placeholder: 'Add a shop: name or code' });
  const draw = () => list.replaceChildren(shops.length ? shops.map((s, i) => h('div', { class: 'line' }, h('span', { class: 'muted' }, i + 1), h('div', { class: 'n' }, s.name),
    h('button', { disabled: i === 0 ? true : null, onclick: () => { [shops[i - 1], shops[i]] = [shops[i], shops[i - 1]]; draw(); } }, '↑'),
    h('button', { disabled: i === shops.length - 1 ? true : null, onclick: () => { [shops[i + 1], shops[i]] = [shops[i], shops[i + 1]]; draw(); } }, '↓'),
    h('button', { onclick: () => { shops.splice(i, 1); draw(); } }, '✕'))) : h('p', { class: 'muted' }, 'No shops yet.'));
  const search = safe(async () => { if (!q.value.trim()) { found.replaceChildren(); return; } const r = await api(`/customers?q=${encodeURIComponent(q.value)}`);
    found.replaceChildren(r.data.filter((c) => !shops.some((s) => s.customerId === c.id)).slice(0, 8).map((c) => h('div', { class: 'line' }, h('div', { class: 'n' }, c.name, h('span', { class: 'muted' }, ` ${c.code}`)),
      h('button', { onclick: () => { shops.push({ customerId: c.id, name: c.name }); q.value = ''; found.replaceChildren(); draw(); } }, 'Add')))); });
  q.addEventListener('input', () => { clearTimeout(q.t); q.t = setTimeout(search, 300); });
  draw();
  const body = h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Day'), day, h('label', {}, 'Salesman'), who, h('label', {}, h('span', {}, active, ' Active')),
    h('label', {}, 'Shops in visiting order'), list, q, found,
    b ? h('button', { class: 'big', style: 'color:var(--bad)', onclick: safe(async () => { if (!confirm('Delete this beat?')) return; await api(`/beats/${b.id}`, { method: 'DELETE' }); document.querySelector('.overlay')?.remove(); render(); }) }, 'Delete beat') : null);
  dialog(b ? 'Edit beat' : 'New beat', body, async () => {
    const payload = { name: name.value, weekday: day.value === '' ? null : Number(day.value), salesmanId: who.value || null, active: active.checked, shops: shops.map((s) => ({ customerId: s.customerId, name: s.name })) };
    await api(b ? `/beats/${b.id}` : '/beats', { method: b ? 'PUT' : 'POST', body: payload }); crm.toast('Beat saved'); render();
  });
}

// ------------------------------------------------------------------ field team (managers)
let tab = 'live';
async function pageTeam() {
  if (!meta.me.canReport && !meta.me.canPlan) return h('p', { class: 'muted' }, 'This page is for managers.');
  const tabs = [['live', 'Today'], ['board', 'Leaderboard'], ['att', 'Attendance'], ['targets', 'Targets'], meta.me.canManage ? ['settings', 'Settings'] : null].filter(Boolean)
    .filter(([k]) => meta.me.canReport || k === 'targets');
  if (!tabs.some(([k]) => k === tab)) tab = tabs[0][0];
  const body = h('div');
  const wrap = h('div', {}, h('h2', {}, 'Field team'), h('div', { class: 'tabs' }, tabs.map(([k, l]) => h('button', { class: k === tab ? 'on' : '', onclick: () => { tab = k; render(); } }, l))), body);
  if (tab === 'live') body.append(await teamLive());
  if (tab === 'board') body.append(await teamBoard());
  if (tab === 'att') body.append(await teamAttendance());
  if (tab === 'targets') body.append(await teamTargets());
  if (tab === 'settings') body.append(await teamSettings());
  return wrap;
}
async function teamLive() {
  const d = await api('/team/today');
  const open = (u) => (u ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); crm.external(u); } }, '📍 map') : null);
  return h('div', {},
    h('div', { class: 'stats' }, h('div', { class: 'stat' }, h('span', { class: 'muted' }, 'Out today'), h('b', {}, d.attendance.filter((a) => a.startAt).length)), h('div', { class: 'stat' }, h('span', { class: 'muted' }, 'Check-ins'), h('b', {}, d.checkins.length)),
      h('div', { class: 'stat' }, h('span', { class: 'muted' }, 'Far from shop'), h('b', {}, d.checkins.filter((c) => c.far).length)), h('div', { class: 'stat' }, h('span', { class: 'muted' }, 'Missed so far'), h('b', {}, d.missed.length))),
    h('div', { class: 'card' }, h('b', {}, 'Check-ins (latest first)'), d.checkins.length ? [...d.checkins].reverse().map((c) => h('div', { class: 'shop' }, h('div', { class: 'n' }, h('div', {}, `${c.name} → ${c.customerName}`),
      h('div', { class: 'muted' }, `${time(c.inAt)}${c.outAt ? ` – ${time(c.outAt)}` : ' · in shop now'}${c.far ? ` · ⚠ ${c.distanceM} m away` : ''}${c.order ? ` · order ${rs(c.order.total)}` : ''}${c.payment ? ` · ${rs(c.payment.amount)} ${c.payment.method}` : ''}`)),
      c.outcome ? h('span', { class: 'badge', style: `background:${OUT[c.outcome][1]}` }, OUT[c.outcome][0]) : null, open(c.map))) : h('p', { class: 'muted' }, 'No check-ins yet today.')),
    h('div', { class: 'card' }, h('b', {}, 'Not visited yet (today’s beats)'), d.missed.length ? d.missed.map((m) => h('div', { class: 'line' }, h('div', { class: 'n' }, m.customerName, h('div', { class: 'muted' }, `${m.name} · ${m.beat}`)))) : h('p', { class: 'muted' }, 'Nothing missed.')),
    h('div', { class: 'card' }, h('b', {}, 'Attendance'), d.attendance.map((a) => h('div', { class: 'line' }, h('div', { class: 'n' }, a.name, h('div', { class: 'muted' }, a.startAt ? `${time(a.startAt)} – ${a.endAt ? time(a.endAt) : 'working'} · ${a.visits} visits` : 'not started')), open(a.start?.map)))));
}
async function teamBoard() {
  const r = await api('/leaderboard');
  return h('div', { class: 'card' }, h('b', {}, `Leaderboard ${r.month}`), r.data.length ? r.data.map((x) => h('div', { class: 'shop' }, h('b', {}, `#${x.rank}`), h('div', { class: 'n' }, x.name,
    h('div', { class: 'muted' }, `${rs(x.ordersValue)} orders${x.pct?.ordersValue != null ? ` (${x.pct.ordersValue}%)` : ''} · ${x.visits} visits${x.pct?.visits != null ? ` (${x.pct.visits}%)` : ''} · ${x.newShops} new shops · collected ${rs(x.collected)}`),
    h('div', { class: 'muted' }, `Today: ${x.today.visits} visits, ${rs(x.today.ordersValue)}`)))) : h('p', { class: 'muted' }, 'No salesmen with beats or targets yet.'));
}
async function teamAttendance() {
  const to = meta.day, from = to.slice(0, 8) + '01';
  const f = h('input', { type: 'date', value: from }), t = h('input', { type: 'date', value: to }); const out = h('div');
  const load = safe(async () => { const r = await api(`/reports/attendance?from=${f.value}&to=${t.value}`);
    out.replaceChildren(r.data.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Day', 'Salesman', 'Start', 'End', 'Hours', 'Visits', 'Orders'].map((x) => h('th', {}, x)))),
      h('tbody', {}, r.data.map((a) => h('tr', {}, h('td', {}, a.day), h('td', {}, a.name), h('td', {}, time(a.startAt)), h('td', {}, time(a.endAt)), h('td', {}, a.hours ?? ''), h('td', {}, a.visits), h('td', {}, a.orders))))) : h('p', { class: 'muted' }, 'No attendance in these days.')); });
  load();
  return h('div', { class: 'card form' }, h('div', { class: 'row' }, f, t, h('button', { onclick: load }, 'Show')),
    h('div', { class: 'row' }, h('button', { onclick: () => crm.open(`/reports/attendance.csv?from=${f.value}&to=${t.value}`) }, '⬇ Attendance CSV'), h('button', { onclick: () => crm.open(`/reports/visits.csv?from=${f.value}&to=${t.value}`) }, '⬇ Visits CSV')), out);
}
async function teamTargets() {
  const month = meta.day.slice(0, 7);
  const r = await api(`/targets?month=${month}`);
  const people = meta.people.filter((p) => p.id !== meta.me.id || ctx.perms.includes('*'));
  return h('div', {}, h('p', { class: 'sub' }, `Targets for ${month}: order value (₹), visits and new shops.`), people.map((p) => {
    const t = r.data.find((x) => x.userId === p.id) || {};
    const ov = h('input', { type: 'number', min: '0', value: t.ordersValue ?? '', placeholder: '₹ orders' }), vi = h('input', { type: 'number', min: '0', value: t.visits ?? '', placeholder: 'visits' }), ns = h('input', { type: 'number', min: '0', value: t.newShops ?? '', placeholder: 'new shops' });
    const n = (el) => (el.value === '' ? null : Number(el.value));
    return h('div', { class: 'card form' }, h('b', {}, p.name), h('div', { class: 'row' }, ov, vi, ns), meta.me.canPlan ? h('button', { class: 'primary', onclick: safe(async () => {
      await api('/targets', { method: 'PUT', body: { userId: p.id, month, ordersValue: n(ov), visits: n(vi), newShops: n(ns) } }); crm.toast('Target saved'); }) }, 'Save') : null);
  }));
}
async function teamSettings() {
  const s = await api('/settings');
  const dist = h('input', { type: 'number', min: '20', value: s.maxDistanceM }), acc = h('input', { type: 'number', min: '10', value: s.goodAccuracyM });
  const learn = h('input', { type: 'checkbox', checked: s.learnShopLocation }), req = h('input', { type: 'checkbox', checked: s.requireLocation });
  const reasons = h('textarea', { rows: 6 }, s.noOrderReasons.join('\n'));
  return h('div', { class: 'card form' }, h('label', {}, 'Flag a check-in farther than (metres) from the shop'), dist, h('label', {}, 'A location must be this accurate (metres) to save a shop’s place'), acc,
    h('label', {}, h('span', {}, learn, ' The first check-in saves the shop’s place')), h('label', {}, h('span', {}, req, ' Location is needed to start the day and check in')),
    h('label', {}, 'No-order reasons (one per line)'), reasons,
    h('button', { class: 'primary big', onclick: safe(async () => { await api('/settings', { method: 'PUT', body: { maxDistanceM: Number(dist.value), goodAccuracyM: Number(acc.value), learnShopLocation: learn.checked, requireLocation: req.checked,
      noOrderReasons: reasons.value.split('\n').map((x) => x.trim()).filter(Boolean) } }); crm.toast('Saved'); await loadMeta(); }) }, 'Save'));
}

// ------------------------------------------------------------------ routing
let path = ctx.path || '/';
function go(p) { path = p; crm.navigate(p); render(); }
crm.onPath((p) => { path = p; render(); });
async function render() {
  try {
    if (!meta) await loadMeta();
    const m = /^\/v\/([0-9a-f-]{36})$/.exec(path);
    const page = m ? await pageVisit(m[1]) : path.startsWith('/beats') ? await pageBeats() : path.startsWith('/team') ? await pageTeam() : await pageDay();
    root.replaceChildren(page);
  } catch (e) { root.replaceChildren(h('div', { class: 'card' }, h('p', {}, e.message), h('button', { onclick: () => render() }, 'Try again'))); }
}
render();
