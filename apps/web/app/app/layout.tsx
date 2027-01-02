'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { isNativeApp, oneTeam, savedConsent, startNative, forgetPhone } from '../../lib/native';
import Link from 'next/link';
import { api, can, clearSession, getSession } from '../../lib/api';
import { ToastProvider, WorkspaceProvider, useWorkspace } from '../ui';
import '../crm.css';
import { Bell } from './bell';
import { Help } from './help';
import { FeedbackButton } from './feedback-button';
import { BusinessSwitcher } from './switcher';

type Item = { href: string; label: string; icon: string; perm?: string; app?: string };
const SELL: Item[] = [
  { href: '/app', label: 'Home', icon: '🏠' }, { href: '/app/customers', label: 'Customers', icon: '👥', perm: 'customer.read', app: 'customers' },
  { href: '/app/products', label: 'Products', icon: '🏷️', perm: 'product.read', app: 'products' }
];
// Orders, Invoices & payments and Stock come from the Inventory app's own menu (its container, shown in a frame)
const APPS: Item[] = [
  { href: '/app/assistant', label: 'AI assistant', icon: '✨', perm: 'ai.use', app: 'ai' },
  { href: '/app/tools', label: 'Connected tools', icon: '🔌', perm: 'integration.manage', app: 'webhooks' }
];

function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { ws, has, plugins } = useWorkspace();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [path]);
  // phone menu: the page behind does not scroll; Escape closes; swipe left on the menu closes it, swipe right from the
  // screen's left edge opens it
  useEffect(() => {
    document.body.style.overflow = open ? 'hidden' : '';
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', esc);
    return () => { document.body.style.overflow = ''; document.removeEventListener('keydown', esc); };
  }, [open]);
  // phones: tables become cards; each cell gets its column name from the table's header (pages stay as they are)
  useEffect(() => {
    const label = () => { for (const t of document.querySelectorAll<HTMLTableElement>('.content table')) {
      const hs = [...t.querySelectorAll('thead th')].map((th) => th.textContent?.trim() ?? ''); if (!hs.length) continue;
      t.setAttribute('data-rt', '');
      for (const tr of t.querySelectorAll('tbody tr')) [...tr.children].forEach((td, i) => { if (!td.hasAttribute('data-label')) td.setAttribute('data-label', hs[i] ?? ''); });
    } };
    let queued = false;
    const mo = new MutationObserver(() => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; label(); }); });
    mo.observe(document.body, { childList: true, subtree: true }); label();
    return () => mo.disconnect();
  }, []);
  const touch = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const start = (e: TouchEvent) => { const t = e.touches[0]!; touch.current = { x: t.clientX, y: t.clientY }; };
    const end = (e: TouchEvent) => {
      const s0 = touch.current; touch.current = null; if (!s0) return;
      const t = e.changedTouches[0]!; const dx = t.clientX - s0.x; const dy = Math.abs(t.clientY - s0.y);
      if (dy > 60 || window.innerWidth > 860) return;            // a scroll, or a wide screen: not a menu gesture
      if (!open && s0.x < 24 && dx > 60) setOpen(true);
      if (open && dx < -60) setOpen(false);
    };
    document.addEventListener('touchstart', start, { passive: true }); document.addEventListener('touchend', end, { passive: true });
    return () => { document.removeEventListener('touchstart', start); document.removeEventListener('touchend', end); };
  }, [open]);
  const logout = async () => { await forgetPhone().catch(() => {}); const s = getSession(); try { if (s) await api('/v1/auth/logout', { body: { refreshToken: s.refreshToken } }); } catch { /* ignore */ } clearSession(); window.location.href = '/login'; };
  // N9b: the External channel's chats, once the business has joined a messaging tool
  const [extChats, setExtChats] = useState(false);
  useEffect(() => { if (can('comms.read')) api('/v1/channel-threads').then((r) => setExtChats(r.data.length > 0)).catch(() => {}); }, []);
  // N12: inside the One Team app: push, back button, deep links, update check; the consent screen on first run
  const router = useRouter();
  const [native, setNative] = useState(false);
  const [update, setUpdate] = useState<{ version: string; url: string; mandatory: boolean; notes: string | null } | null>(null);
  useEffect(() => {
    if (!isNativeApp()) return;
    setNative(true);
    void startNative((p) => router.push(p), setUpdate);
    if (!savedConsent() && path !== '/app/phone') router.push('/app/phone');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const link = (i: Item) => <Link key={i.href} href={i.href} className={path === i.href ? 'on' : ''}><span className="ico">{i.icon}</span>{i.label}</Link>;
  // apps in their own containers bring their own menu entries (shown in a sandboxed frame at /app/x/<slug>/...)
  const framed: Item[] = plugins.filter((p) => p.ui && has(p.slug)).flatMap((p) => p.ui!.nav.map((n) => ({ href: `/app/x/${p.slug}${n.path === '/' ? '' : n.path}`, label: n.label, icon: n.icon, app: p.slug })));
  const mine = [...APPS.filter((i) => has(i.app!) && (!i.perm || can(i.perm))), ...framed,
    ...(extChats ? [{ href: '/app/channel', label: 'External chats', icon: '📨' }] : [])];
  return (
    <div className="shell">
      {open && <div className="side-backdrop" onClick={() => setOpen(false)} aria-hidden="true" />}
      <nav className={`side ${open ? 'open' : ''}`} aria-label="Menu" onClick={(e) => { if ((e.target as HTMLElement).closest('a')) setOpen(false); }}>
        <div className="brand"><span className="logo">1</span>One<button className="ghost small side-close" onClick={() => setOpen(false)} aria-label="Close menu">×</button></div>
        {SELL.filter((i) => (!i.app || has(i.app)) && (!i.perm || can(i.perm))).map(link)}
        {mine.length > 0 && <div className="group">Your apps</div>}
        {mine.map(link)}
        <div className="group">Manage</div>
        {can('plugin.manage') && link({ href: '/app/apps', label: 'App Store', icon: '🧩' })}
        {can('billing.manage') && link({ href: '/app/billing', label: 'Billing', icon: '🧾' })}
        {link({ href: '/app/calls', label: 'Phone calls', icon: '📱' })}
        {native && link({ href: '/app/phone', label: 'Phone app permissions', icon: '🔐' })}
        {link({ href: '/app/settings', label: 'Settings', icon: '⚙️' })}
        {link({ href: '/app/feedback', label: 'Feedback', icon: '💬' })}
        <div className="spacer" />
        <button className="nav" onClick={logout}><span className="ico">↩︎</span>Sign out</button>
      </nav>
      <div className="main">
        <div className="topbar">
          <button className="ghost small hamburger" onClick={() => setOpen(!open)} aria-label={open ? 'Close menu' : 'Open menu'} aria-expanded={open}>☰</button>
          <BusinessSwitcher name={ws?.name ?? ''} />
          <FeedbackButton />
          <Help />
          <Bell />
        </div>
        <main className="content">
          {update && <div className={`notice${update.mandatory ? ' bad' : ''}`}><b>One Team {update.version} is available.</b> {update.mandatory ? 'Please update to keep using the app. ' : ''}{update.notes ?? ''} <button className="small" onClick={() => oneTeam()?.openUrl({ url: update.url })}>Download</button>{!update.mandatory && <button className="ghost small" onClick={() => setUpdate(null)}>Later</button>}</div>}
          {ws?.dataUnavailable && <div className="notice bad"><b>We cannot reach your database right now.</b> Check that it is running and that our server is allowed to connect. Your data is safe; try again in a moment.</div>}
          {children}
        </main>
      </div>
    </div>
  );
}

export default function CrmLayout({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => { if (!getSession()) window.location.href = '/login'; else setReady(true); }, []);
  if (!ready) return null;
  return <ToastProvider><WorkspaceProvider><Shell>{children}</Shell></WorkspaceProvider></ToastProvider>;
}
