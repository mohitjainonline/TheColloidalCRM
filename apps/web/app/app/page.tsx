'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api, can } from '../../lib/api';
import { PageHead, useWorkspace } from '../ui';

/** N15: the setup checklist, worked out by core from real data (GET /v1/onboarding). */
type Step = { key: string; title: string; text: string; hi: string; href: string; cta: string; done: boolean };
type Onboarding = { mode: 'setup' | 'staff'; steps: Step[]; done: number; total: number; dismissed: boolean };
const btn = { textDecoration: 'none', padding: '9px 16px', borderRadius: 9, whiteSpace: 'nowrap' } as const;

export default function Home() {
  const { ws, plugins, has, refresh } = useWorkspace();
  const [ob, setOb] = useState<Onboarding | null>(null);
  const loadOb = useCallback(() => api<Onboarding>('/v1/onboarding').then(setOb).catch(() => setOb(null)), []);
  // the shell loads the workspace once; the numbers and steps here must be fresh each time Home is opened or the tab
  // comes back (an order made, a number connected in an app's page meanwhile)
  useEffect(() => {
    void refresh(); void loadOb();
    const again = () => { if (document.visibilityState === 'visible') { void refresh(); void loadOb(); } };
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, [refresh, loadOb]);
  if (!ws) return <p className="muted">Loading…</p>;
  const c = ws.counts;
  const setDismissed = async (dismissed: boolean) => { await api('/v1/onboarding', { body: { dismissed } }).catch(() => {}); void loadOb(); };
  const setup = ob?.mode === 'setup';
  const allDone = !!ob && setup && ob.total > 0 && ob.done === ob.total;
  const showCard = !!ob && !ob.dismissed && ob.steps.length > 0 && !allDone;
  const next = ob ? ob.steps.findIndex((s) => !s.done) : -1;
  const offered = plugins.filter((p) => !p.installed);

  return (<>
    <PageHead title={`Welcome${ws.name ? `, ${ws.name}` : ''}`} sub={!setup ? 'Here is where your work is.' : allDone ? 'Everything is set up. Here is where things stand.' : showCard ? 'Let us get you set up. Each step takes about a minute.' : 'Here is where things stand. The setup checklist is under ? Help whenever you want it.'} />
    {showCard && setup && <div className="card welcome">
      <div className="row"><b>Getting started</b><span className="muted">{ob!.done} of {ob!.total} done</span>
        <button className="ghost small later" onClick={() => setDismissed(true)} title="Bring it back any time from ? Help">Later</button></div>
      <span className="hi">Shuruaat: har kadam ek minute ka. Jo ho gaya, us par apne aap ✓ lagta hai.</span>
      <div className="progress"><i style={{ width: `${(ob!.done / Math.max(1, ob!.total)) * 100}%` }} /></div>
      <ul className="steps">
        {ob!.steps.map((s, i) => <li key={s.key} className={s.done ? 'done' : i === next ? 'next' : ''}>
          <span className="dot">{s.done ? '✓' : i + 1}</span>
          <span className="t"><b>{s.title}</b><span className="muted">{s.text}</span><span className="hi">{s.hi}</span></span>
          {!s.done && <Link href={s.href} className={i === next ? 'primary' : 'ghost'} style={btn}>{s.cta}</Link>}
        </li>)}
      </ul>
    </div>}
    {showCard && !setup && <div className="card welcome">
      <div className="row"><b>Where your work is</b><button className="ghost small later" onClick={() => setDismissed(true)}>Got it</button></div>
      <span className="hi">Aapka kaam yahan hai. Kisi bhi page par “?” dabakar madad dekhein.</span>
      <ul className="steps">
        {ob!.steps.map((s) => <li key={s.key}><span className="dot">→</span>
          <span className="t"><b>{s.title}</b><span className="muted">{s.text}</span><span className="hi">{s.hi}</span></span>
          <Link href={s.href} className="ghost" style={btn}>{s.cta}</Link></li>)}
      </ul>
    </div>}
    {ws.apps.length === 0 && <div className="card"><b>Your workspace is empty.</b> <span className="muted">Add the apps your business needs, starting with Customers and Products.</span>
      {can('plugin.manage') && <div style={{ marginTop: 12 }}><Link href="/app/apps" className="primary" style={btn}>Browse apps</Link></div>}</div>}
    {c && ws.apps.length > 0 && (!showCard || !setup) && <div className="grid" style={{ marginBottom: 16 }}>
      {has('customers') && can('customer.read') && <Link href="/app/customers" className="card stat"><div className="n">{c.customers}</div><div className="l">Customers</div></Link>}
      {has('products') && can('product.read') && <Link href="/app/products" className="card stat"><div className="n">{c.products}</div><div className="l">Products</div></Link>}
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
