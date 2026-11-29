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
    toast: (text, bad) => post({ type: 'toast', text: String(text).slice(0, 300), bad: !!bad })
  });
  post({ type: 'hello' });
})();`;

const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";

/** The frame's whole document: CSP, base styles, the bridge, then the app's bundle. */
export function buildSrcdoc(bundle: string, title: string): string {
  const esc = (s: string) => s.replace(/<\/(script)/gi, '<\\/$1');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>${title.replace(/[<>&"]/g, '')}</title>
<style>body{font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:16px;color:#1d2433;background:transparent}
button{font:inherit;padding:7px 14px;border-radius:8px;border:1px solid #c9d1e0;background:#fff;cursor:pointer}button.primary{background:#2f6fed;border-color:#2f6fed;color:#fff}
input,select,textarea{font:inherit;padding:7px 10px;border-radius:8px;border:1px solid #c9d1e0}table{border-collapse:collapse;width:100%}td,th{padding:6px 8px;border-bottom:1px solid #e6e9f0;text-align:left}</style>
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
export const FRAME_ACTIONS: Record<string, { from: string; needs: string; call: (args: Record<string, unknown>) => { path: string; body: unknown } | null }> = {
  // Inventory's invoice screen: a Razorpay payment link (the Online payments app, its own container since P16)
  payment_link: { from: 'inventory', needs: 'payments', call: (a) => (typeof a.invoiceId === 'string' && UUID.test(a.invoiceId) ? { path: `/v1/apps/payments/invoices/${a.invoiceId}/link`, body: {} } : null) }
};
