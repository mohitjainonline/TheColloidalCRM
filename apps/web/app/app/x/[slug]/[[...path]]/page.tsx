'use client';
import { useEffect, useRef, useState } from 'react';
import { useParams, usePathname, useRouter } from 'next/navigation';
import { apiRaw, perms } from '../../../../../lib/api';
import { FRAME_ACTIONS, FRAME_GEO_APPS, safeExternal, safePhone, FRAME_METHODS, FRAME_PROTOCOL, buildSrcdoc, safeAppPath } from '../../../../../lib/appFrame';
import { isNativeApp, placeCall } from '../../../../../lib/native';
import { Empty, NeedsApp, openProtected, useToast, useWorkspace } from '../../../../ui';

/** /app/x/<slug>/<path...>: an app's own UI (container apps), in a sandboxed frame with the crm bridge (lib/appFrame.ts). */
export default function AppPage() {
  const { slug } = useParams<{ slug: string }>();
  // the app's path comes from the address bar (in-app navigation uses history.pushState, which Next keeps in usePathname)
  const pathname = usePathname();
  const prefix = `/app/x/${slug}`;
  const path = pathname.startsWith(prefix) ? pathname.slice(prefix.length) || '/' : '/';
  return <NeedsApp slug={slug}><AppFrame slug={slug} path={path} /></NeedsApp>;
}

function AppFrame({ slug, path }: { slug: string; path: string }) {
  const { plugins, ws, has } = useWorkspace();
  const toast = useToast();
  const router = useRouter();
  const frame = useRef<HTMLIFrameElement>(null);
  const [doc, setDoc] = useState<string | null>(null);
  const [error, setError] = useState('');
  const app = plugins.find((p) => p.slug === slug);
  const pathRef = useRef(path);

  // load the bundle once per app (through the gateway, with the login token), then build the frame document
  useEffect(() => {
    if (!app?.ui) return;
    let gone = false;
    apiRaw(`/v1/apps/${slug}${app.ui.bundle}`).then((r) => {
      if (gone) return;
      if (r.status !== 200 || typeof r.data !== 'string') { setError(r.status === 503 ? `${app.name} is not available right now. Try again in a minute.` : `Could not load ${app.name}.`); return; }
      setDoc(buildSrcdoc(r.data, app.name));
    });
    return () => { gone = true; };
  }, [slug, app?.ui, app?.name]);

  // back / forward in the shell: tell the app
  useEffect(() => {
    if (pathRef.current === path) return;
    pathRef.current = path;
    frame.current?.contentWindow?.postMessage({ crm: FRAME_PROTOCOL, type: 'path', path }, '*');
  }, [path]);

  // the bridge: every request from the frame is checked here and only ever reaches this app's own routes
  useEffect(() => {
    const onMessage = async (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win || !e.data || e.data.crm !== FRAME_PROTOCOL) return;
      const m = e.data as { type: string; id?: number; path?: unknown; method?: string; body?: unknown; text?: string; bad?: boolean; name?: string; args?: unknown; url?: unknown; app?: unknown; phone?: unknown };
      const reply = (msg: Record<string, unknown>) => win.postMessage({ crm: FRAME_PROTOCOL, ...msg }, '*');
      if (m.type === 'hello') reply({ type: 'init', ctx: { app: { slug, name: app?.name ?? slug }, path: pathRef.current, perms: perms(), workspace: ws?.name ?? '', apps: ws?.apps ?? [], native: isNativeApp() } });
      else if (m.type === 'api') {
        const p = safeAppPath(m.path); const method = String(m.method ?? 'GET').toUpperCase();
        if (!p || !FRAME_METHODS.has(method)) return reply({ type: 'api:result', id: m.id, status: 400, data: { error: { code: 'bad_request', message: 'Not allowed' } } });
        const r = await apiRaw(`/v1/apps/${slug}${p}`, { method, body: method === 'GET' ? undefined : m.body ?? {} });
        reply({ type: 'api:result', id: m.id, status: r.status, data: r.data });
      } else if (m.type === 'navigate') {
        const p = safeAppPath(m.path);
        // only the address bar follows (Next keeps it in sync); router.push would remount the page and reload the whole app
        if (p) { pathRef.current = p; window.history.pushState(null, '', `/app/x/${slug}${p === '/' ? '' : p}`); }
      } else if (m.type === 'action') {
        // a named action of another app, allowed for this app only (lib/appFrame.ts FRAME_ACTIONS), with the person's own login
        const a = typeof m.name === 'string' && Object.hasOwn(FRAME_ACTIONS, m.name) ? FRAME_ACTIONS[m.name]! : undefined;
        const c = a && a.from === slug && has(a.needs) && m.args && typeof m.args === 'object' ? a.call(m.args as Record<string, unknown>) : null;
        if (!c) return reply({ type: 'api:result', id: m.id, status: 403, data: { error: { code: 'forbidden', message: 'Not allowed' } } });
        const r = await apiRaw(c.path, { method: 'POST', body: c.body });
        reply({ type: 'api:result', id: m.id, status: r.status, data: r.data });
      } else if (m.type === 'open') {
        // a file of this app (e.g. an invoice PDF): fetched by the shell with the login token, shown in a new tab
        const p = safeAppPath(m.path);
        if (p) openProtected(`/v1/apps/${slug}${p}`).catch(() => toast('Could not open the file', true));
      } else if (m.type === 'go') {
        // another app's screen (e.g. Inventory order → WhatsApp "send template"): only an app this workspace has, a safe path
        const target = typeof m.app === 'string' && /^[a-z][a-z0-9-]{1,39}$/.test(m.app) ? m.app : null; const p = safeAppPath(m.path);
        if (target && target !== slug && has(target) && p) router.push(`/app/x/${target}${p === '/' ? '' : p}`); else toast('That screen cannot be opened from here', true);
      } else if (m.type === 'locate') {
        // N18: the phone's location for a field app (the sandboxed frame has no access); accuracy in metres goes along
        if (!FRAME_GEO_APPS.has(slug) || !navigator.geolocation) return reply({ type: 'api:result', id: m.id, status: 403, data: { error: { code: 'forbidden', message: 'Location is not available here' } } });
        navigator.geolocation.getCurrentPosition(
          (p) => reply({ type: 'api:result', id: m.id, status: 200, data: { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Math.min(100_000, p.coords.accuracy) } }),
          (e) => reply({ type: 'api:result', id: m.id, status: 403, data: { error: { code: 'location_denied', message: e.code === 1 ? 'Location is off. Allow location for this site in the browser settings.' : 'Could not get your location. Try again in the open.' } } }),
          { enableHighAccuracy: true, timeout: 20_000, maximumAge: 30_000 });
      } else if (m.type === 'call') {
        // N12: call a number: in the One Team app the phone dials directly, in a browser the tel: link opens the dialer
        const phone = safePhone(m.phone);
        if (!phone) return reply({ type: 'api:result', id: m.id, status: 400, data: { error: { code: 'bad_phone', message: 'Phone number looks wrong' } } });
        placeCall(phone).then((r) => reply({ type: 'api:result', id: m.id, status: 200, data: r }),
          (e) => reply({ type: 'api:result', id: m.id, status: 403, data: { error: { code: 'call_failed', message: e instanceof Error ? e.message : 'Could not start the call' } } }));
      } else if (m.type === 'toast' && typeof m.text === 'string') toast(m.text, !!m.bad);
      else if (m.type === 'copy' && typeof m.text === 'string') navigator.clipboard.writeText(m.text).then(() => toast('Copied'), () => toast('Could not copy', true));
      else if (m.type === 'external') {
        // only wa.me (a prepared WhatsApp message) and this site's own payment pages
        const u = safeExternal(m.url, window.location.origin);
        if (u && /^(tel|mailto):/.test(u)) window.location.href = u;   // the dialler / mail program; the page stays
        else if (u) window.open(u, '_blank', 'noopener,noreferrer'); else toast('That link cannot be opened from here', true);
      }
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, [slug, app?.name, ws?.name, ws?.apps, has, router, toast]);

  if (!app?.ui) return <Empty icon="🧩" title="Nothing to show" text="This app has no screen of its own." />;
  if (error) return <Empty icon={app.icon} title={app.name} text={error} />;
  if (!doc) return <p className="muted">Loading {app.name}…</p>;
  return <iframe ref={frame} title={app.name} srcDoc={doc} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer"
    style={{ width: '100%', minHeight: 'calc(100vh - 120px)', border: 0, background: 'transparent' }} />;
}
