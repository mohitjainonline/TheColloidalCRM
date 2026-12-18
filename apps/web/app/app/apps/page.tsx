'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api, can, errText } from '../../../lib/api';
import { Modal, PageHead, useToast, useWorkspace, type PluginRow } from '../../ui';
import { AiPanel, finishOpenRouter, AppDatabasePanel, RazorpayPanel, WebhooksPanel, WhatsAppPanel } from '../integrations/panels';

/** The public setup guides (P32, www.thecolloidal.com/guides), per app. */
const GUIDES_URL = 'https://www.thecolloidal.com/guides';
const GUIDE_PAGE: Record<string, string> = { whatsapp: 'whatsapp', payments: 'online-payments', ai: 'ai-assistant', webhooks: 'connect-other-tools' };

const SETUP: Record<string, (p: { onChange: () => void }) => JSX.Element> = { ai: AiPanel, whatsapp: WhatsAppPanel, payments: RazorpayPanel, webhooks: WebhooksPanel };
const OPEN: Record<string, string> = { customers: '/app/customers', products: '/app/products', inventory: '/app/x/inventory/orders', ai: '/app/assistant', webhooks: '/app/tools' };
const openHref = (p: PluginRow) => OPEN[p.slug] ?? (p.ui ? `/app/x/${p.slug}` : null);
const date = (v: string | null) => (v ? new Date(v).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '');
const linkBtn = { textDecoration: 'none', padding: '6px 12px', borderRadius: 9, border: '1px solid var(--line)' } as const;

/** Price line: list prices exclude GST (shown on the Billing page with GST). */
const price = (p: PluginRow) => (p.priceMonthlyInr === null ? 'Price coming soon' : p.priceMonthlyInr === 0 ? 'Free' : `₹${p.priceMonthlyInr}/month + GST`);

function statusBadge(p: PluginRow): [string, string] {
  if (p.access === 'read_only') return ['Read-only: renew', 'warn'];
  if (p.cancelAtPeriodEnd) return [`Ends ${date(p.currentPeriodEnd)}`, 'warn'];
  if (p.needsSetup) return ['Needs setup', 'warn'];
  if (p.status === 'trial') return [`Trial until ${date(p.trialEndsAt)}`, 'info'];
  if (p.status === 'grace') return ['Payment failed', 'warn'];
  return ['On', 'ok'];
}

/** App Store: what each app costs and gives, what it needs, how to set it up; add, pay, turn off. */
export default function Apps() {
  const toast = useToast(); const { plugins, refresh } = useWorkspace();
  const [detail, setDetail] = useState<PluginRow | null>(null);
  const [removing, setRemoving] = useState<PluginRow | null>(null);
  const [setup, setSetup] = useState<PluginRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [ownDb, setOwnDb] = useState(false);              // at Add: give this app a separate database
  const [dbFor, setDbFor] = useState<PluginRow | null>(null);
  // back from Google after "Connect Google Sheet" (P22): say how it went, then clean the address
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const sheet = q.get('sheet');
    if (!sheet) return;
    const why: Record<string, string> = { access_denied: 'You did not allow access in Google.', oauth_state_invalid: 'That link expired. Press "Connect Google Sheet" again.',
      google_no_refresh_token: 'Google did not give long-term access. Remove One in your Google account permissions, then connect again.', google_scope_missing: 'Please allow One to create its spreadsheet in your Google Drive.',
      google_sheets_api_disabled: 'Google Sheets is not switched on for One yet (the One team must enable the Google Sheets API). Please try again later.' };
    if (sheet === 'connected') toast('Google Sheet connected. The app now keeps its data in the spreadsheet in your Drive.');
    else toast(why[q.get('reason') ?? ''] ?? 'Google Sheet could not be connected. Try again.', true);
    window.history.replaceState(null, '', '/app/apps');
    void refresh();
  }, [toast, refresh]);
  // back from OpenRouter after "Connect with OpenRouter" (AI assistant): finish on the server, say how it went
  useEffect(() => {
    finishOpenRouter().then((r) => {
      if (!r) return;
      if (r === 'connected') toast('AI connected with OpenRouter. The assistant is ready.'); else toast(r, true);
      void refresh();
    });
  }, [toast, refresh]);
  // N15: the setup checklist links here with ?setup=<app> (e.g. whatsapp, ai): open that app's set-up straight away
  useEffect(() => {
    const want = new URLSearchParams(window.location.search).get('setup');
    if (!want || !SETUP[want]) return;
    const p = plugins.find((x) => x.slug === want && x.installed);
    if (!p) return;
    setSetup(p);
    window.history.replaceState(null, '', '/app/apps');
  }, [plugins]);
  const nameOf = (slug: string) => plugins.find((x) => x.slug === slug)?.name ?? slug;
  const names = (l: string[]) => l.map(nameOf).join(', ');

  async function toggle(p: PluginRow, install: boolean) {
    setBusy(true);
    try {
      const r = await api<{ endsAt?: string | null }>(`/v1/marketplace/apps/${p.slug}/${install ? 'subscribe' : 'cancel'}`, { body: install ? { withDependencies: true } : {} });
      await refresh(); setDetail(null); setRemoving(null);
      if (install && p.runtime === 'container' && ownDb) { toast(`${p.name} added. Now choose its database.`); setDbFor({ ...p, installed: true }); setOwnDb(false); }
      else if (install && p.setup === 'connect') { toast(`${p.name} added. One more step: connect your account.`); setSetup({ ...p, installed: true }); }
      else if (!install && r.endsAt) toast(`${p.name} is paid until ${new Date(r.endsAt).toLocaleDateString('en-IN')}. It turns off then; your data is kept.`);
      else toast(install ? `${p.name} added` : `${p.name} turned off. Your data is kept.`);
    } catch (x) {
      const code = (x as { code?: string }).code;
      toast(code === 'payment_required' ? `${errText(x)} Opening Billing…` : errText(x), true);
      if (code === 'payment_required') window.location.href = '/app/billing';
    } finally { setBusy(false); }
  }
  const Panel = setup ? SETUP[setup.slug] : undefined;
  const mine = plugins.filter((p) => p.installed);
  const store = plugins.filter((p) => !p.installed);

  const card = (p: PluginRow) => {
    const href = openHref(p); const [label, tone] = statusBadge(p);
    return (
      <div key={p.slug} className="card app">
        <div className="head"><span className="emoji">{p.icon}</span><div><b>{p.name}</b><div className="muted" style={{ fontSize: '.9rem' }}>{p.tagline}</div></div></div>
        <div className="muted" style={{ fontSize: '.85rem', margin: '6px 0' }}>{price(p)}{!p.installed && p.trialDays > 0 && p.status === null ? ` · ${p.trialDays}-day free trial` : ''}
          {p.dependsOn.length > 0 && <> · needs {names(p.dependsOn)}</>}</div>
        <div className="foot">
          {!p.installed ? <>
            <button className="primary" onClick={() => setDetail(p)}>{p.status === null ? 'Add app' : 'Add again'}</button>
            <button className="ghost small" onClick={() => setDetail(p)}>Details</button></> : <>
            <span className={`badge ${tone}`}>{label}</span>
            {p.access === 'read_only' && can('billing.manage') && <Link href="/app/billing" className="primary small" style={linkBtn}>Renew</Link>}
            {p.needsSetup && <button className="primary small" onClick={() => setSetup(p)}>Finish setup</button>}
            {!p.needsSetup && href && <Link href={href} className="ghost small" style={linkBtn}>Open</Link>}
            {SETUP[p.slug] && !p.needsSetup && <button className="ghost small" onClick={() => setSetup(p)}>Settings</button>}
            {p.runtime === 'container' && <button className="ghost small" onClick={() => setDbFor(p)}>Database</button>}
            <button className="ghost small" onClick={() => setDetail(p)}>Guide</button>
            {!p.cancelAtPeriodEnd && <button className="ghost small right" onClick={() => setRemoving(p)}>Turn off</button>}</>}
        </div>
      </div>);
  };

  return (<>
    <PageHead title="App Store" sub="Your workspace starts empty. Add only the apps your business needs; turn them off any time without losing data." />
    {mine.length > 0 && <><h2>Your apps</h2><div className="grid" style={{ marginBottom: 24 }}>{mine.map(card)}</div></>}
    {store.length > 0 && <><h2>{mine.length ? 'More apps' : 'Start here'}</h2>
      {!mine.length && <p className="muted" style={{ marginTop: 0 }}>Most businesses start with Customers and Products, then add Orders and Invoices.</p>}
      <div className="grid">{store.map(card)}</div></>}

    {detail && <Modal title={detail.name} wide onClose={() => setDetail(null)} footer={detail.installed ? <button className="ghost" onClick={() => setDetail(null)}>Close</button> :
      <><button className="ghost" onClick={() => setDetail(null)}>Not now</button><button className="primary" disabled={busy || !can('plugin.manage')} onClick={() => toggle(detail, true)}>{busy ? 'Adding…' : detail.status === null && detail.trialDays > 0 ? `Start ${detail.trialDays}-day free trial` : 'Add app'}</button></>}>
      <p style={{ marginTop: 0 }}>{detail.description}</p>
      <p className="muted">{price(detail)}{detail.trialDays > 0 && detail.status === null ? `. Free for ${detail.trialDays} days, then billed monthly; no card needed to start.` : '.'}</p>
      {detail.adds.length > 0 && <><b>What you get</b><ul>{detail.adds.map((a) => <li key={a}>{a}</li>)}</ul></>}
      {detail.guide.length > 0 && <><b>How to set it up</b><ol>{detail.guide.map((g) => <li key={g}>{g}</li>)}</ol></>}
      {GUIDE_PAGE[detail.slug] && <p><a href={`${GUIDES_URL}/${GUIDE_PAGE[detail.slug]}`} target="_blank" rel="noreferrer">Read the full setup guide →</a></p>}
      {detail.dependsOn.length > 0 && <p><b>Works with:</b> {names(detail.dependsOn)}.</p>}
      {!detail.installed && detail.missingDependencies.length > 0 && <div className="notice">{names(detail.missingDependencies)} will be added too ({detail.missingDependencies.length > 1 ? 'they are' : 'it is'} needed).</div>}
      {!detail.installed && detail.runtime === 'container' && <div className="notice"><b>Where should {detail.name} keep its data?</b>
        <label style={{ display: 'block', marginTop: 6 }}><input type="radio" checked={!ownDb} onChange={() => setOwnDb(false)} /> In my workspace database (simplest)</label>
        <label style={{ display: 'block' }}><input type="radio" checked={ownDb} onChange={() => setOwnDb(true)} /> In a separate database just for this app</label></div>}
      {!detail.installed && detail.setup === 'connect' && <div className="notice">Next you connect <b>your own account</b> for this. We never use a shared one, so you stay in control and the provider bills you directly.</div>}
    </Modal>}
    {removing && <Modal title={`Turn off ${removing.name}?`} onClose={() => setRemoving(null)} footer={<><button className="ghost" onClick={() => setRemoving(null)}>Keep it</button><button className="danger" disabled={busy} onClick={() => toggle(removing, false)}>{busy ? 'Turning off…' : 'Turn off'}</button></>}>
      <p style={{ marginTop: 0 }}>{removing.paid && removing.status === 'active' ? 'It keeps working until the end of the period you paid for, then disappears from your menu.' : 'It will disappear from your menu and stop working.'}</p>
      <p><b>Nothing is deleted.</b> Your data and connections stay saved, and everything comes back when you add the app again.</p>
    </Modal>}
    {dbFor && <Modal title={`${dbFor.name}: database`} wide onClose={() => setDbFor(null)}><AppDatabasePanel slug={dbFor.slug} name={dbFor.name} onChange={refresh} /></Modal>}
    {setup && Panel && <Modal title={`${setup.name} setup`} wide onClose={() => { setSetup(null); void refresh(); }}><Panel onChange={refresh} /></Modal>}
  </>);
}
