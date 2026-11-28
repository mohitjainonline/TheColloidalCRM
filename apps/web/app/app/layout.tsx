'use client';
import { useEffect, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { api, can, clearSession, getSession } from '../../lib/api';
import { ToastProvider, WorkspaceProvider, useWorkspace } from '../ui';
import '../crm.css';

type Item = { href: string; label: string; icon: string; perm?: string; app?: string };
const SELL: Item[] = [
  { href: '/app', label: 'Home', icon: '🏠' }, { href: '/app/customers', label: 'Customers', icon: '👥', perm: 'customer.read', app: 'customers' },
  { href: '/app/products', label: 'Products', icon: '🏷️', perm: 'product.read', app: 'products' }, { href: '/app/orders', label: 'Orders', icon: '🧾', perm: 'order.read', app: 'orders' },
  { href: '/app/invoices', label: 'Invoices & payments', icon: '💰', perm: 'invoice.read', app: 'invoices' }
];
const APPS: Item[] = [
  { href: '/app/inventory', label: 'Inventory', icon: '📦', perm: 'inventory.read', app: 'inventory' },
  { href: '/app/chats', label: 'WhatsApp chats', icon: '💬', perm: 'comms.read', app: 'whatsapp' },
  { href: '/app/assistant', label: 'AI assistant', icon: '✨', perm: 'ai.use', app: 'ai' },
  { href: '/app/tools', label: 'Connected tools', icon: '🔌', perm: 'integration.manage', app: 'webhooks' }
];

function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { ws, has, plugins } = useWorkspace();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [path]);
  const logout = async () => { const s = getSession(); try { if (s) await api('/v1/auth/logout', { body: { refreshToken: s.refreshToken } }); } catch { /* ignore */ } clearSession(); window.location.href = '/login'; };
  const link = (i: Item) => <Link key={i.href} href={i.href} className={path === i.href ? 'on' : ''}><span className="ico">{i.icon}</span>{i.label}</Link>;
  // apps in their own containers bring their own menu entries (shown in a sandboxed frame at /app/x/<slug>/...)
  const framed: Item[] = plugins.filter((p) => p.ui && has(p.slug)).flatMap((p) => p.ui!.nav.map((n) => ({ href: `/app/x/${p.slug}${n.path === '/' ? '' : n.path}`, label: n.label, icon: n.icon, app: p.slug })));
  const mine = [...APPS.filter((i) => has(i.app!) && (!i.perm || can(i.perm))), ...framed];
  return (
    <div className="shell">
      <nav className={`side ${open ? 'open' : ''}`}>
        <div className="brand"><span className="logo">U</span>Unified CRM</div>
        {SELL.filter((i) => (!i.app || has(i.app)) && (!i.perm || can(i.perm))).map(link)}
        {mine.length > 0 && <div className="group">Your apps</div>}
        {mine.map(link)}
        <div className="group">Manage</div>
        {can('plugin.manage') && link({ href: '/app/apps', label: 'App Store', icon: '🧩' })}
        {can('billing.manage') && link({ href: '/app/billing', label: 'Billing', icon: '🧾' })}
        {link({ href: '/app/settings', label: 'Settings', icon: '⚙️' })}
        <div className="spacer" />
        <button className="nav" onClick={logout}><span className="ico">↩︎</span>Sign out</button>
      </nav>
      <div className="main">
        <div className="topbar">
          <button className="ghost small hamburger" onClick={() => setOpen(!open)} aria-label="Menu">☰</button>
          <div className="ws">{ws?.name ?? ''}</div>
        </div>
        <main className="content">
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
