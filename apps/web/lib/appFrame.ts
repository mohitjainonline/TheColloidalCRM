/**
 * How the shell shows an app's own UI (apps in their own containers).
 *
 * The app's bundle runs in a sandboxed iframe (allow-scripts, no same-origin): it cannot read the login token, the
 * shell's page or cookies, and its CSP forbids any network access. Everything goes through `window.crm`, a small bridge
 * that posts messages to the shell, which checks each request and calls only /api/v1/apps/<this app>/... for it.
 *
 * Contract for app bundles (plain ES module; render into #app):
 *   await crm.ready                     -> { app: { slug, name }, path, perms, workspace, apps }   (apps: the workspace's app slugs)
 *   await crm.api('/greetings', { method: 'POST', body: { name } })  -> { status, data }
 *   crm.navigate('/greetings/42')       -> the shell's address bar follows (deep links work)
 *   crm.onPath((path) => ...)           -> called when the person goes back/forward
 *   crm.toast('Saved') / crm.toast('Failed', true)
 *   crm.open('/invoices/42/pdf')       -> the shell downloads one of the app's files (GET) and opens it in a new tab
 *   await crm.action('payment_link', { invoiceId })  -> { status, data }: a few named actions of OTHER apps, allowed per app
 *                                         by the shell (FRAME_ACTIONS) and done with the person's own rights
 *   crm.copy('text')                    -> the shell copies text to the clipboard (the sandbox cannot)
 *   crm.external('https://wa.me/...')   -> the shell opens a link in a new tab; only WhatsApp (wa.me), this site's own
 *                                         payment pages (/pay/...), its public lead forms and Facebook's login window
 *                                         for Lead Sources are allowed (see safeExternal)
 *   crm.go('whatsapp', '/send/<id>')    -> opens another app's screen that the workspace has (same tab, the person's own
 *                                         rights apply there); the path follows the same rules as navigate
 *   await crm.locate()                  -> { status, data: { lat, lng, accuracy } }: the phone's location, asked by the shell
 *                                         (the sandbox has none); only for apps in FRAME_GEO_APPS (N18 Field sales)
 *   await crm.call('+9198…', { leadId }) -> { status, data: { dialed, logged } }: N12, calls a number. In the One Team app the
 *                                         phone dials directly (CALL_PHONE, else its dialer opens with the number); in a
 *                                         browser the tel: link opens the dialer. logged = the call comes on the timeline
 *                                         by itself (call tracking on for this phone). crm.ready's ctx.native = in the app.
 */
export const FRAME_PROTOCOL = 1;

const BOOTSTRAP = `(() => {
  let seq = 0; const waiting = new Map(); const pathListeners = [];
  let resolveReady; const ready = new Promise((r) => { resolveReady = r; });
  const post = (m) => parent.postMessage(Object.assign({ crm: ${FRAME_PROTOCOL} }, m), '*');
  addEventListener('message', (e) => {
    if (e.source !== parent || !e.data || e.data.crm !== ${FRAME_PROTOCOL}) return;
    const m = e.data;
    if (m.type === 'init') resolveReady(m.ctx);
    else if (m.type === 'api:result' && waiting.has(m.id)) { waiting.get(m.id)({ status: m.status, data: m.data }); waiting.delete(m.id); }
    else if (m.type === 'path') pathListeners.forEach((f) => f(m.path));
  });
  window.crm = Object.freeze({
    ready,
    api: (path, opts = {}) => new Promise((resolve) => { const id = ++seq; waiting.set(id, resolve); post({ type: 'api', id, path, method: opts.method || 'GET', body: opts.body }); }),
    navigate: (path) => post({ type: 'navigate', path }),
    open: (path) => post({ type: 'open', path }),
    action: (name, args = {}) => new Promise((resolve) => { const id = ++seq; waiting.set(id, resolve); post({ type: 'action', id, name, args }); }),
    onPath: (f) => { pathListeners.push(f); },
    toast: (text, bad) => post({ type: 'toast', text: String(text).slice(0, 300), bad: !!bad }),
    copy: (text) => post({ type: 'copy', text: String(text).slice(0, 4000) }),
    external: (url) => post({ type: 'external', url: String(url).slice(0, 4000) }),
    go: (app, path) => post({ type: 'go', app: String(app).slice(0, 40), path: String(path).slice(0, 500) }),
    locate: () => new Promise((resolve) => { const id = ++seq; waiting.set(id, resolve); post({ type: 'locate', id }); }),
    call: (phone, ref = {}) => new Promise((resolve) => { const id = ++seq; waiting.set(id, resolve); post({ type: 'call', id, phone: String(phone).slice(0, 40), ref: Object.assign({}, ref) }); })
  });
  // phones: tables become cards; each cell gets its column name (data-label) from the table's header
  const label = () => { for (const t of document.querySelectorAll('table')) { const hs = [...t.querySelectorAll('thead th')].map((th) => th.textContent.trim()); if (!hs.length) continue;
    t.setAttribute('data-rt', ''); for (const tr of t.querySelectorAll('tbody tr')) [...tr.children].forEach((td, i) => { if (!td.hasAttribute('data-label')) td.setAttribute('data-label', hs[i] || ''); }); } };
  let queued = false; new MutationObserver(() => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; label(); }); })
    .observe(document.documentElement, { childList: true, subtree: true });
  post({ type: 'hello' });
})();`;

const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";

/** The frame's whole document: CSP, base styles, the bridge, then the app's bundle. */
export function buildSrcdoc(bundle: string, title: string): string {
  const esc = (s: string) => s.replace(/<\/(script)/gi, '<\\/$1');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>${title.replace(/[<>&"]/g, '')}</title>
<style>:root{color-scheme:light dark;--bg:#f6f7fb;--surface:#fff;--fg:#1b2030;--muted:#667085;--line:#e6e8f0;--soft:#f1f3f9;--accent:#4f46e5;--accent-fg:#fff;--accent-soft:#eef0ff;--ok:#12805c;--ok-soft:#e6f6ef;--warn:#b54708;--warn-soft:#fff4e5;--bad:#c0362c;--bad-soft:#fdecea}
@media (prefers-color-scheme:dark){:root{--bg:#0f1220;--surface:#171b2d;--fg:#e8ebf5;--muted:#98a2b3;--line:#2a3048;--soft:#1e2338;--accent:#7c83ff;--accent-fg:#0f1220;--accent-soft:#232857;--ok:#4ade9d;--ok-soft:#10382b;--warn:#fbb04b;--warn-soft:#3b2a10;--bad:#ff7b72;--bad-soft:#3d1a18}}
*{box-sizing:border-box}body{font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:16px;color:var(--fg);background:transparent;overflow-wrap:anywhere}
h1,h2,h3,h4,b,strong{color:var(--fg)}a{color:var(--accent)}img{max-width:100%}
button{font:inherit;padding:8px 14px;border-radius:9px;border:1px solid var(--line);background:var(--surface);color:var(--fg);cursor:pointer;min-height:40px}button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
input,select,textarea{font:inherit;padding:8px 10px;border-radius:9px;border:1px solid var(--line);background:var(--surface);color:var(--fg);max-width:100%;min-height:40px}
table{border-collapse:collapse;width:100%}td,th{padding:8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}th{color:var(--muted);font-size:.8rem;font-weight:600}
@media (max-width:640px){body{padding:12px;font-size:16px}
table[data-rt],table[data-rt] tbody,table[data-rt] tr,table[data-rt] td{display:block;width:100%}table[data-rt] thead{display:none}
table[data-rt] tr{border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-bottom:10px;background:var(--surface)}
table[data-rt] td{border:0;padding:3px 0;display:flex;justify-content:space-between;align-items:baseline;gap:12px;text-align:right}
table[data-rt] td::before{content:attr(data-label);color:var(--muted);font-size:.82rem;text-align:left;flex-shrink:0}
table[data-rt] td:first-child{display:block;text-align:left;font-size:1.02rem;padding-bottom:6px}table[data-rt] td:first-child::before,table[data-rt] td[data-label=""]::before{display:none}
table[data-rt] td[data-label=""]{justify-content:flex-end}}</style>
<script>${esc(BOOTSTRAP)}</script></head><body><div id="app"></div><script type="module">${esc(bundle)}</script></body></html>`;
}

/** A path the frame may ask for: relative to the app, no dot segments, no app-internal "_" routes. */
export function safeAppPath(p: unknown): string | null {
  if (typeof p !== 'string' || !p.startsWith('/') || p.length > 500) return null;
  const [path] = p.split('?');
  for (const seg of path!.split('/').filter(Boolean)) {
    let s: string;
    try { s = decodeURIComponent(seg); } catch { return null; }
    if (s === '.' || s === '..' || s.startsWith('_') || /[\\/]/.test(s)) return null;
  }
  return p;
}

export const FRAME_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Actions an app's screen may ask the shell to do in another app: which app asks, the app that must be on, and the call.
 * Only these exist; the shell checks the ids and the person's own login decides what is allowed.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A link an app may open outside the frame: WhatsApp's wa.me (with a prepared message) or this site's payment pages. */
export function safeExternal(url: unknown, origin: string): string | null {
  if (typeof url !== 'string' || url.length > 4000) return null;
  // lead page actions (2026-12-17): the phone's own dialler and the mail program, for one number / one address only
  const tel = /^tel:(\+?\d{6,15})$/.exec(url);
  if (tel) return `tel:${tel[1]}`;
  const mail = /^mailto:([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24})(\?(subject|body)=[^&#]{0,1500}(&(subject|body)=[^&#]{0,3000})?)?$/.exec(url);
  if (mail) return url;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (u.hostname === 'wa.me' && /^\/\d{6,15}$/.test(u.pathname)) return u.toString();
  // Leads forms (2026-12-30): "Share on WhatsApp" — WhatsApp's own share screen with a prepared text only (the person picks the chat)
  if (u.hostname === 'wa.me' && u.pathname === '/' && [...u.searchParams.keys()].every((k) => k === 'text') && u.searchParams.has('text')) return u.toString();
  if (u.origin === origin && /^\/pay\/[A-Za-z0-9_-]{64}$/.test(u.pathname) && !u.search) return u.toString();
  // N4: Facebook's own login window (connect a Page for lead ads); it comes back to One's callback, which checks a signed state
  if (u.hostname === 'www.facebook.com' && /^\/v\d+\.\d+\/dialog\/oauth$/.test(u.pathname) && u.searchParams.get('redirect_uri')?.startsWith(`${origin}/api/v1/leads/facebook/callback`)) return u.toString();
  // N18 Field sales: a point on OpenStreetMap (free, no key): only the marker and the map position
  if (u.hostname === 'www.openstreetmap.org' && u.pathname === '/' && [...u.searchParams.keys()].every((k) => k === 'mlat' || k === 'mlon') && /^(#map=\d{1,2}\/-?\d{1,3}(\.\d{1,7})?\/-?\d{1,3}(\.\d{1,7})?)?$/.test(u.hash)) return u.toString();
  // N12: a call recording in the business's own Google Drive (opened there; Google checks who may see it)
  if (DRIVE_FILE.test(u.toString()) && !u.search && !u.hash) return u.toString();
  // N4: the business's own public lead form, opened to look at it
  if (u.origin === origin && /^\/api\/public\/leads\/[0-9a-f-]{36}\/form\/[0-9a-f-]{36}$/.test(u.pathname) && !u.search) return u.toString();
  return null;
}

/** N12: a number an app may ask the shell to call (crm.call): digits with an optional +, 6–15 digits. */
export function safePhone(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\s()-]/g, '');
  return /^\+?\d{6,15}$/.test(s) ? s : null;
}
/** N12: an open-only link to a call recording in the business's own Google Drive (the file page, nothing else). */
export const DRIVE_FILE = /^https:\/\/drive\.google\.com\/file\/d\/[A-Za-z0-9_-]{10,200}\/view$/;

/** Apps whose screen may ask the shell for the phone's location (crm.locate); the browser asks the person once. */
export const FRAME_GEO_APPS = new Set(['fieldsales']);

export const FRAME_ACTIONS: Record<string, { from: string; needs: string; call: (args: Record<string, unknown>) => { path: string; body: unknown } | null }> = {
  // Inventory's invoice screen: a Razorpay payment link (the Online payments app, its own container since P16)
  // Inventory's invoice screen: a free UPI payment request (the merchant's own UPI ID; Online payments app)
  upi_request: { from: 'inventory', needs: 'payments', call: (a) => (typeof a.invoiceId === 'string' && UUID.test(a.invoiceId) && (a.accountId === undefined || (typeof a.accountId === 'string' && UUID.test(a.accountId)))
    ? { path: '/v1/apps/payments/upi/generate', body: { invoiceId: a.invoiceId, ...(a.accountId ? { accountId: a.accountId } : {}) } } : null) },
  payment_link: { from: 'inventory', needs: 'payments', call: (a) => (typeof a.invoiceId === 'string' && UUID.test(a.invoiceId) ? { path: `/v1/apps/payments/invoices/${a.invoiceId}/link`, body: {} } : null) }
};
