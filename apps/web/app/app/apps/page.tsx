'use client';
import { useState } from 'react';
import Link from 'next/link';
import { api, errText } from '../../../lib/api';
import { Modal, PageHead, useToast, useWorkspace, type PluginRow } from '../../ui';
import { AiPanel, AppDatabasePanel, RazorpayPanel, WebhooksPanel, WhatsAppPanel } from '../integrations/panels';

const SETUP: Record<string, (p: { onChange: () => void }) => JSX.Element> = { ai: AiPanel, whatsapp: WhatsAppPanel, payments: RazorpayPanel, webhooks: WebhooksPanel };
const OPEN: Record<string, string> = { customers: '/app/customers', products: '/app/products', orders: '/app/orders', invoices: '/app/invoices', inventory: '/app/inventory', whatsapp: '/app/chats', ai: '/app/assistant', webhooks: '/app/tools' };

export default function Apps() {
  const toast = useToast(); const { plugins, refresh } = useWorkspace();
  const [adding, setAdding] = useState<PluginRow | null>(null);
  const [removing, setRemoving] = useState<PluginRow | null>(null);
  const [setup, setSetup] = useState<PluginRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [ownDb, setOwnDb] = useState(false);              // at Add: give this app a separate database
  const [dbFor, setDbFor] = useState<PluginRow | null>(null);

  async function toggle(p: PluginRow, install: boolean) {
    setBusy(true);
    try {
      const r = await api<{ endsAt?: string | null }>(`/v1/marketplace/apps/${p.slug}/${install ? 'subscribe' : 'cancel'}`, { body: install ? { withDependencies: true } : {} });
      await refresh(); setAdding(null); setRemoving(null);
      if (install && p.runtime === 'container' && ownDb) { toast(`${p.name} added. Now choose its database.`); setDbFor({ ...p, installed: true }); setOwnDb(false); }
      else if (install && p.setup === 'connect') { toast(`${p.name} added. One more step: connect your account.`); setSetup({ ...p, installed: true }); }
      else if (!install && r.endsAt) toast(`${p.name} is paid until ${new Date(r.endsAt).toLocaleDateString('en-IN')}. It turns off then; your data is kept.`);
      else toast(install ? `${p.name} added` : `${p.name} turned off. Your data is kept.`);
    } catch (x) {
      toast((x as { code?: string }).code === 'payment_required' ? `${errText(x)} Opening Billing…` : errText(x), true);
      if ((x as { code?: string }).code === 'payment_required') window.location.href = '/app/billing';
    } finally { setBusy(false); }
  }
  const Panel = setup ? SETUP[setup.slug] : undefined;

  return (<>
    <PageHead title="Apps" sub="Your workspace starts empty. Add only the apps your business needs; turn them off any time without losing data." />
    <div className="grid">
      {plugins.map((p) => (
        <div key={p.slug} className="card app">
          <div className="head"><span className="emoji">{p.icon}</span><div><b>{p.name}</b><div className="muted" style={{ fontSize: '.9rem' }}>{p.tagline}</div></div></div>
          <ul>{p.adds.map((a) => <li key={a}>{a}</li>)}</ul>
          <div className="foot">
            {!p.installed ? <button className="primary" onClick={() => setAdding(p)}>Add app</button> : <>
              <span className={`badge ${p.needsSetup || p.access === 'read_only' ? 'warn' : 'ok'}`}>{p.access === 'read_only' ? 'Read-only' : p.needsSetup ? 'Needs setup' : p.status === 'trial' ? 'Trial' : 'On'}</span>
              {p.needsSetup && <button className="primary small" onClick={() => setSetup(p)}>Finish setup</button>}
              {!p.needsSetup && OPEN[p.slug] && <Link href={OPEN[p.slug]!} className="ghost small" style={{ textDecoration: 'none', padding: '6px 12px', borderRadius: 9, border: '1px solid var(--line)' }}>Open</Link>}
              {SETUP[p.slug] && !p.needsSetup && <button className="ghost small" onClick={() => setSetup(p)}>Settings</button>}
              {p.runtime === 'container' && <button className="ghost small" onClick={() => setDbFor(p)}>Database</button>}
              <button className="ghost small right" onClick={() => setRemoving(p)}>{p.cancelAtPeriodEnd ? `Ends ${new Date(p.currentPeriodEnd ?? '').toLocaleDateString('en-IN')}` : 'Turn off'}</button></>}
          </div>
        </div>))}
    </div>

    {adding && <Modal title={`Add ${adding.name}`} onClose={() => setAdding(null)} footer={<><button className="ghost" onClick={() => setAdding(null)}>Not now</button><button className="primary" disabled={busy} onClick={() => toggle(adding, true)}>{busy ? 'Adding…' : 'Add app'}</button></>}>
      <p style={{ marginTop: 0 }}>{adding.description}</p>
      <b>What you will get</b><ul>{adding.adds.map((a) => <li key={a}>{a}</li>)}</ul>
      {adding.missingDependencies.length > 0 && <div className="notice">{adding.name} works with {adding.missingDependencies.map((d) => plugins.find((x) => x.slug === d)?.name ?? d).join(', ')}. {adding.missingDependencies.length > 1 ? 'They' : 'It'} will be added too.</div>}
      {adding.runtime === 'container' && <div className="notice"><b>Where should {adding.name} keep its data?</b>
        <label style={{ display: 'block', marginTop: 6 }}><input type="radio" checked={!ownDb} onChange={() => setOwnDb(false)} /> In my workspace database (simplest)</label>
        <label style={{ display: 'block' }}><input type="radio" checked={ownDb} onChange={() => setOwnDb(true)} /> In a separate database just for this app</label></div>}
      {adding.setup === 'connect' && <div className="notice">Next you will connect <b>your own account</b> for this. We never use a shared one, so you stay in control and the cost is billed to you by that provider.</div>}
    </Modal>}
    {removing && <Modal title={`Turn off ${removing.name}?`} onClose={() => setRemoving(null)} footer={<><button className="ghost" onClick={() => setRemoving(null)}>Keep it</button><button className="danger" disabled={busy} onClick={() => toggle(removing, false)}>{busy ? 'Turning off…' : 'Turn off'}</button></>}>
      <p style={{ marginTop: 0 }}>It will disappear from your menu and stop working.</p>
      <p><b>Nothing is deleted.</b> Your data and connections stay saved, and everything comes back when you add the app again.</p>
    </Modal>}
    {dbFor && <Modal title={`${dbFor.name}: database`} wide onClose={() => setDbFor(null)}><AppDatabasePanel slug={dbFor.slug} name={dbFor.name} onChange={refresh} /></Modal>}
    {setup && Panel && <Modal title={`${setup.name} setup`} wide onClose={() => { setSetup(null); void refresh(); }}><Panel onChange={refresh} /></Modal>}
  </>);
}
