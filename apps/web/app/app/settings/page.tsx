'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { api, can, errText } from '../../../lib/api';
import { Field, PageHead, useToast, useWorkspace } from '../../ui';
import { DatabasePanel } from '../integrations/panels';
import { RolesPanel, TeamPanel } from './team';

function Business() {
  const toast = useToast(); const { refresh } = useWorkspace();
  const [f, setF] = useState({ legalName: '', gstin: '', stateCode: '', line1: '', city: '', pincode: '' });
  const [loaded, setLoaded] = useState(false); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('/v1/business-profile').then((p) => { setF({ legalName: p.legalName ?? '', gstin: p.gstin ?? '', stateCode: p.stateCode ?? '', line1: p.address?.line1 ?? '', city: p.address?.city ?? '', pincode: p.address?.pincode ?? '' }); setLoaded(true); }).catch((e) => toast(errText(e), true));
  }, [toast]);
  async function save(e: FormEvent) {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      await api('/v1/business-profile', { method: 'PATCH', body: {
        legalName: f.legalName.trim(), gstin: f.gstin.trim() ? f.gstin.trim().toUpperCase() : null, stateCode: f.gstin.trim() ? null : (f.stateCode.trim() || null),
        address: { line1: f.line1.trim(), city: f.city.trim(), pincode: f.pincode.trim() } } });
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
      <div className="row"><div style={{ flex: 1, minWidth: 160 }}><Field label="City"><input disabled={!canEdit} value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} /></Field></div>
        <div style={{ width: 160 }}><Field label="PIN code"><input disabled={!canEdit} inputMode="numeric" value={f.pincode} onChange={(e) => setF({ ...f, pincode: e.target.value })} /></Field></div></div>
      {err && <div className="err">{err}</div>}
      {canEdit && <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>}
    </form>);
}

const noop = () => {}; // stable reference: the panel reloads whenever this changes
type Tab = 'business' | 'data' | 'team' | 'roles';
export default function Settings() {
  const [tab, setTab] = useState<Tab>('business');
  useEffect(() => { const h = window.location.hash.slice(1); if (h === 'data' || ((h === 'team' || h === 'roles') && can('team.manage'))) setTab(h as Tab); }, []);
  return (<>
    <PageHead title="Settings" />
    <div className="row" style={{ marginBottom: 16 }}>
      <button className={tab === 'business' ? 'primary small' : 'ghost small'} onClick={() => setTab('business')}>Business details</button>
      {can('integration.manage') && <button className={tab === 'data' ? 'primary small' : 'ghost small'} onClick={() => setTab('data')}>Where my data is kept</button>}
      {/* Team & roles (N1): only here in Settings, only for people who manage the team; nothing new in the menu */}
      {can('team.manage') && <button className={tab === 'team' ? 'primary small' : 'ghost small'} onClick={() => setTab('team')}>Team</button>}
      {can('team.manage') && <button className={tab === 'roles' ? 'primary small' : 'ghost small'} onClick={() => setTab('roles')}>Roles</button>}
    </div>
    {tab === 'business' ? <Business /> : tab === 'data' ? <DatabasePanel onChange={noop} /> : tab === 'team' ? <TeamPanel /> : <RolesPanel />}
  </>);
}
