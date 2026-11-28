// Hello app UI. Runs inside the shell's sandboxed frame: no network, no access to the login token.
// Everything goes through window.crm (see apps/web/lib/appFrame.ts for the contract).
const root = document.getElementById('app');
const ctx = await crm.ready;

const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v);
  for (const k of kids) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};

async function render() {
  const [list, stats] = await Promise.all([crm.api('/greetings'), crm.api('/stats')]);
  if (list.status !== 200) { root.replaceChildren(h('p', {}, list.data?.error?.message ?? 'Could not load greetings.')); return; }
  const input = h('input', { placeholder: 'Your name', maxlength: '80', 'aria-label': 'Name' });
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    const r = await crm.api('/greetings', { method: 'POST', body: { name: input.value } });
    if (r.status === 201) { crm.toast(r.data.message); input.value = ''; render(); } else crm.toast(r.data?.error?.message ?? 'Failed', true);
  } }, input, ' ', h('button', { class: 'primary' }, 'Say hello'));
  const counts = new Map((stats.data?.items ?? []).map((s) => [s.name, s.count]));
  const rows = list.data.items.map((g) => h('tr', {}, h('td', {}, g.message), h('td', {}, new Date(g.createdAt).toLocaleString()), h('td', {}, counts.get(g.name) ?? 0)));
  root.replaceChildren(
    h('h2', { style: 'margin-top:0' }, `Hello, ${ctx.workspace || 'there'}`),
    form,
    h('table', { style: 'margin-top:16px' }, h('thead', {}, h('tr', {}, h('th', {}, 'Greeting'), h('th', {}, 'When'), h('th', {}, 'Times (from events)'))), h('tbody', {}, ...rows))
  );
}
render();
