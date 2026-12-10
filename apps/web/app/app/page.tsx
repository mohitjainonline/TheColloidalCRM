'use client';
import { useEffect } from 'react';
import Link from 'next/link';
import { can } from '../../lib/api';
import { PageHead, useWorkspace } from '../ui';

export default function Home() {
  const { ws, plugins, has, refresh } = useWorkspace();
  // the shell loads the workspace once; the numbers here must be fresh each time Home is opened or the tab comes back
  // (an order or invoice made in an app's page meanwhile)
  useEffect(() => {
    void refresh();
    const again = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, [refresh]);
  if (!ws) return <p className="muted">Loading…</p>;
  const c = ws.counts;
  const steps = [
    { done: ws.profileComplete, title: 'Add your business details', text: 'Your name and GST number appear on every invoice.', href: '/app/settings', cta: 'Add details', show: can('settings.manage') },
    { done: (c?.products ?? 0) > 0, title: 'Add your first product', text: 'What you sell, with its price and GST rate.', href: '/app/products', cta: 'Add a product', show: has('products') && can('product.write') },
    { done: (c?.customers ?? 0) > 0, title: 'Add your first customer', text: 'The businesses you sell to.', href: '/app/customers', cta: 'Add a customer', show: has('customers') && can('customer.write') },
    { done: (c?.orders ?? 0) > 0, title: 'Create your first order', text: 'Pick a customer and the products they want. Prices are worked out for you.', href: '/app/x/inventory/orders', cta: 'Create an order', show: has('inventory') && can('order.create') },
    { done: (c?.invoices ?? 0) > 0, title: 'Send your first invoice', text: 'Turn an order into a GST invoice and record the payment when it arrives.', href: '/app/x/inventory/orders', cta: 'Open orders', show: has('inventory') && can('invoice.write') }
  ].filter((s) => s.show);
  const doneN = steps.filter((s) => s.done).length;
  const next = steps.findIndex((s) => !s.done);
  const offered = plugins.filter((p) => !p.installed);

  return (<>
    <PageHead title={`Welcome${ws.name ? `, ${ws.name}` : ''}`} sub={doneN === steps.length ? 'Everything is set up. Here is where things stand.' : 'Let us get you set up. Each step takes about a minute.'} />
    {c && steps.length > 0 && doneN < steps.length && <div className="card">
      <div className="row"><b>Getting started</b><span className="muted right">{doneN} of {steps.length} done</span></div>
      <div className="progress"><i style={{ width: `${(doneN / steps.length) * 100}%` }} /></div>
      <ul className="steps">
        {steps.map((s, i) => <li key={s.title} className={s.done ? 'done' : i === next ? 'next' : ''}>
          <span className="dot">{s.done ? '✓' : i + 1}</span>
          <span className="t"><b>{s.title}</b><span className="muted">{s.text}</span></span>
          {!s.done && <Link href={s.href} className={i === next ? 'primary' : 'ghost'} style={{ textDecoration: 'none', padding: '9px 16px', borderRadius: 9 }}>{s.cta}</Link>}
        </li>)}
      </ul>
    </div>}
    {ws.apps.length === 0 && <div className="card"><b>Your workspace is empty.</b> <span className="muted">Add the apps your business needs, starting with Customers and Products.</span>
      {can('plugin.manage') && <div style={{ marginTop: 12 }}><Link href="/app/apps" className="primary" style={{ textDecoration: 'none', padding: '9px 16px', borderRadius: 9 }}>Browse apps</Link></div>}</div>}
    {c && ws.apps.length > 0 && doneN === steps.length && <div className="grid" style={{ marginBottom: 16 }}>
      <Link href="/app/customers" className="card stat"><div className="n">{c.customers}</div><div className="l">Customers</div></Link>
      <Link href="/app/products" className="card stat"><div className="n">{c.products}</div><div className="l">Products</div></Link>
      {has('inventory') && <><Link href="/app/x/inventory/orders" className="card stat"><div className="n">{c.orders}</div><div className="l">Orders</div></Link>
      <Link href="/app/x/inventory/invoices" className="card stat"><div className="n">{c.invoices}</div><div className="l">Invoices</div></Link></>}
    </div>}
    {offered.length > 0 && can('plugin.manage') && <>
      <h2 style={{ marginTop: 24 }}>Add more when you need it</h2>
      <p className="muted" style={{ marginTop: 0 }}>Your CRM starts simple. Switch on only what helps your business.</p>
      <div className="grid">
        {offered.map((p) => <Link key={p.slug} href="/app/apps" className="card app" style={{ textDecoration: 'none', color: 'inherit' }}>
          <div className="head"><span className="emoji">{p.icon}</span><div><b>{p.name}</b><div className="muted" style={{ fontSize: '.9rem' }}>{p.tagline}</div></div></div>
        </Link>)}
      </div>
    </>}
  </>);
}
