'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { api, can, errText } from '../../../lib/api';
import { Field, Modal, PageHead, useToast, useWorkspace, type PluginRow } from '../../ui';
import { PhonePanel } from './phone';
import { AppDatabasePanel, DatabasePanel } from '../integrations/panels';
import { RolesPanel, TeamPanel } from './team';
import { TeamsPanel } from './hierarchy';
import { ApiPanel } from './api';
import { AiPanel } from './ai';
import { addBusiness, switchTo, type Biz } from '../switcher';

/** Each installed app's data place (owner 2026-12-29: subscribers must see the choices here, not only in Apps). */
function AppStores() {
  const { plugins, refresh } = useWorkspace();
  const [info, setInfo] = useState<any>(null);
  const [dbFor, setDbFor] = useState<PluginRow | null>(null);
  const load = () => { api('/v1/data-stores').then(setInfo).catch(() => {}); };
  useEffect(load, []);
  const apps = plugins.filter((p) => p.installed && p.runtime === 'container');
  const where = (slug: string) => {
    const own = info?.apps?.find((s: any) => s.app_slug === slug);
    if (!own) return 'Hosted by One (free, backed up nightly)';
    return ({ sheets: 'Your Google Sheet', mysql: 'Your MySQL database', mssql: 'Your SQL Server database', mongodb: 'Your MongoDB database' } as Record<string, string>)[own.engine] ?? 'Your PostgreSQL database';
  };
  return (<div className="panel">
    <h3 style={{ marginTop: 0 }}>Each app&apos;s data</h3>
    <p className="muted">Every app can keep its data in a different place: <b>hosted by One</b> (free), <b>your own PostgreSQL</b>, <b>your own MySQL 8</b>, <b>your own SQL Server</b> (2019+, Azure SQL), <b>your own MongoDB</b> (Atlas or a replica set) or <b>a Google Sheet in your Drive</b>.</p>
    {!apps.length ? <p className="muted">No apps yet. Add apps from Apps.</p>
      : <table><tbody>{apps.map((p) => <tr key={p.slug}><td><b>{p.name}</b></td><td>{where(p.slug)}</td>
        <td style={{ textAlign: 'right' }}><button className="ghost small" onClick={() => setDbFor(p)}>Change</button></td></tr>)}</tbody></table>}
    {dbFor && <Modal title={`${dbFor.name}: database`} wide onClose={() => { setDbFor(null); load(); }}><AppDatabasePanel slug={dbFor.slug} name={dbFor.name} onChange={refresh} /></Modal>}
  </div>);
}

/** A subscriber's businesses (N1): one account can run several; "Add another business" makes a new one in the same account. */
function Businesses() {
  const toast = useToast();
  const [l, setL] = useState<{ data: Biz[]; current: string; accountType: 'subscriber' | 'member' } | null>(null);
  useEffect(() => { api('/v1/auth/businesses').then(setL).catch(() => {}); }, []);
  if (!l || l.accountType !== 'subscriber') return null;
  return (<div className="card" style={{ maxWidth: 640 }}>
    <h2>Your businesses</h2>
    <p className="muted" style={{ marginTop: 0 }}>One account can run more than one business. Each has its own customers, apps and team.</p>
    {l.data.map((b) => <div key={b.id} className="row" style={{ justifyContent: 'space-between', padding: '6px 0', borderTop: '1px solid var(--line)' }}>
      <span><b>{b.name}</b>{b.id === l.current && <span className="badge" style={{ marginLeft: 6 }}>Open now</span>}</span>
      {b.id !== l.current && <button className="ghost small" onClick={() => switchTo(b.id).catch((x) => toast(errText(x), true))}>Open</button>}</div>)}
    <p><button className="ghost" onClick={() => addBusiness().catch((x) => toast(errText(x), true))}>+ Add another business</button></p>
  </div>);
}

function Business() {
  const toast = useToast(); const { refresh } = useWorkspace();
  const [f, setF] = useState({ legalName: '', gstin: '', stateCode: '', line1: '', line2: '', city: '', pincode: '' });
  const [loaded, setLoaded] = useState(false); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('/v1/business-profile').then((p) => { setF({ legalName: p.legalName ?? '', gstin: p.gstin ?? '', stateCode: p.stateCode ?? '', line1: p.address?.line1 ?? '', line2: p.address?.line2 ?? '', city: p.address?.city ?? '', pincode: p.address?.pincode ?? '' }); setLoaded(true); }).catch((e) => toast(errText(e), true));
  }, [toast]);
  async function save(e: FormEvent) {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      await api('/v1/business-profile', { method: 'PATCH', body: {
        legalName: f.legalName.trim(), gstin: f.gstin.trim() ? f.gstin.trim().toUpperCase() : null, stateCode: f.gstin.trim() ? null : (f.stateCode.trim() || null),
        address: { line1: f.line1.trim(), ...(f.line2.trim() ? { line2: f.line2.trim() } : {}), city: f.city.trim(), pincode: f.pincode.trim() } } });
      toast('Business details saved'); void refresh();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  const canEdit = can('settings.manage');
  if (!loaded) return <p className="muted">Loading…</p>;
  return (
    <form className="card" onSubmit={save} style={{ maxWidth: 640 }}>
      <h2>Your business</h2><p className="muted" style={{ marginTop: 0 }}>These details are printed on your invoices.</p>
      <Field label="Business name"><input required disabled={!canEdit} value={f.legalName} onChange={(e) => setF({ ...f, legalName: e.target.value })} /></Field>
      <Field label="GST number (GSTIN)" hint="15 characters, for example 27ABCDE1234F1Z5. We take your state from it."><input disabled={!canEdit} value={f.gstin} onChange={(e) => setF({ ...f, gstin: e.target.value })} /></Field>
      {!f.gstin.trim() && <Field label="State code" hint="No GST number? Enter your 2-digit GST state code instead (Maharashtra is 27, Delhi 07, Karnataka 29)."><input disabled={!canEdit} inputMode="numeric" maxLength={2} value={f.stateCode} onChange={(e) => setF({ ...f, stateCode: e.target.value })} /></Field>}
      <Field label="Address"><input disabled={!canEdit} placeholder="Street and area" value={f.line1} onChange={(e) => setF({ ...f, line1: e.target.value })} /></Field>
      <Field label="Address line 2" hint="Optional: building, landmark. The e-invoice needs address, city, 6-digit PIN code and state."><input disabled={!canEdit} value={f.line2} onChange={(e) => setF({ ...f, line2: e.target.value })} /></Field>
      <div className="row"><div style={{ flex: 1, minWidth: 160 }}><Field label="City"><input disabled={!canEdit} value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} /></Field></div>
        <div style={{ width: 160 }}><Field label="PIN code"><input disabled={!canEdit} inputMode="numeric" value={f.pincode} onChange={(e) => setF({ ...f, pincode: e.target.value })} /></Field></div></div>
      {err && <div className="err">{err}</div>}
      {canEdit && <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>}
    </form>);
}

const noop = () => {}; // stable reference: the panel reloads whenever this changes
type Tab = 'business' | 'data' | 'team' | 'teams' | 'roles' | 'api' | 'ai' | 'phone';
export default function Settings() {
  const [tab, setTab] = useState<Tab>('business');
  useEffect(() => { const h = window.location.hash.slice(1); if (h === 'data' || (h === 'ai' && can('ai.use')) || (h === 'phone' && can('calls.settings')) || (h === 'api' && can('integration.manage')) || ((h === 'team' || h === 'teams' || h === 'roles') && can('team.manage'))) setTab(h as Tab); }, []);
  return (<>
    <PageHead title="Settings" />
    <div className="row" style={{ marginBottom: 16 }}>
      <button className={tab === 'business' ? 'primary small' : 'ghost small'} onClick={() => setTab('business')}>Business details</button>
      {can('integration.manage') && <button className={tab === 'data' ? 'primary small' : 'ghost small'} onClick={() => setTab('data')}>Where my data is kept</button>}
      {can('integration.manage') && <button className={tab === 'api' ? 'primary small' : 'ghost small'} onClick={() => setTab('api')}>API</button>}
      {can('ai.use') && <button className={tab === 'ai' ? 'primary small' : 'ghost small'} onClick={() => setTab('ai')}>AI</button>}
      {can('calls.settings') && <button className={tab === 'phone' ? 'primary small' : 'ghost small'} onClick={() => setTab('phone')}>Phone app</button>}
      {/* Team & roles (N1): only here in Settings, only for people who manage the team; nothing new in the menu */}
      {can('team.manage') && <button className={tab === 'team' ? 'primary small' : 'ghost small'} onClick={() => setTab('team')}>Team</button>}
      {can('team.manage') && <button className={tab === 'teams' ? 'primary small' : 'ghost small'} onClick={() => setTab('teams')}>Teams</button>}
      {can('team.manage') && <button className={tab === 'roles' ? 'primary small' : 'ghost small'} onClick={() => setTab('roles')}>Roles</button>}
    </div>
    {tab === 'business' ? <><Business /><Businesses /></> : tab === 'data' ? <><AppStores /><DatabasePanel onChange={noop} /></> : tab === 'api' ? <ApiPanel /> : tab === 'ai' ? <AiPanel /> : tab === 'phone' ? <PhonePanel /> : tab === 'team' ? <TeamPanel /> : tab === 'teams' ? <TeamsPanel /> : <RolesPanel />}
  </>);
}
