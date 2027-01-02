'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api, errText } from '../../../lib/api';
import { Empty, PageHead, openProtected, useToast } from '../../ui';

/**
 * N12: calls synced from the team's phones (One Team app). Whose calls: your own always; others by "Kya dikhe" →
 * Phone calls. Unknown numbers stay here; one tap makes a lead (Leads app). Recordings open from the business's Drive.
 */
type Call = { id: string; userId: string; userName: string; phone: string | null; direction: 'in' | 'out' | 'missed' | 'rejected'; at: string; durationSec: number;
  match: 'lead' | 'customer' | 'unknown' | 'private'; leadId: string | null; leadName: string | null; customerId: string | null; customerName: string | null; hasRecording: boolean; recordingUrl: string | null };
const DIR: Record<Call['direction'], string> = { in: '↙️ Incoming', out: '↗️ Outgoing', missed: '⚠️ Missed', rejected: '⛔ Declined' };
const mins = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);
const when = (v: string) => new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export default function Calls() {
  const toast = useToast();
  const [filter, setFilter] = useState<'' | 'unknown' | 'lead' | 'customer'>('');
  const [rows, setRows] = useState<Call[] | null>(null); const [leadsApp, setLeadsApp] = useState(false);
  const load = useCallback(() => api(`/v1/calls?limit=100${filter ? `&match=${filter}` : ''}`).then((r) => { setRows(r.data); setLeadsApp(!!r.leadsApp); }).catch((e) => { setRows([]); toast(errText(e), true); }), [filter, toast]);
  useEffect(() => { load(); }, [load]);
  const makeLead = async (c: Call) => {
    const name = window.prompt('Name for the new lead (you can change it later)', c.phone ?? '');
    if (name === null) return;
    try { await api(`/v1/calls/${c.id}/lead`, { body: name.trim() ? { name: name.trim() } : {} }); toast('Lead made'); load(); } catch (e) { toast(errText(e), true); }
  };
  const who = (c: Call) => c.match === 'lead' && c.leadId ? <Link href={`/app/x/leads/l/${c.leadId}`}>🎯 {c.leadName ?? 'Lead'}</Link>
    : c.match === 'customer' ? <Link href="/app/customers">👥 {c.customerName ?? 'Customer'}</Link>
      : c.match === 'private' ? <span className="muted">Private number</span> : <span className="muted">Not in One</span>;
  return (<>
    <PageHead title="Phone calls" sub="Calls from your team's phones (One Team app), put on the lead or customer they belong to."
      actions={<div className="row">{(['', 'unknown', 'lead', 'customer'] as const).map((f) => <button key={f} className={filter === f ? 'primary small' : 'ghost small'} onClick={() => setFilter(f)}>{({ '': 'All', unknown: 'Unknown numbers', lead: 'Leads', customer: 'Customers' })[f]}</button>)}</div>} />
    {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 ? (
      <div className="card"><Empty icon="📱" title="No calls yet" text="Install the One Team app on your phone, allow the call log, and calls appear here and on each lead's timeline. An admin turns call tracking on in Settings → Phone app." action={<Link href="/app/phone" className="btn primary">Set up the phone app</Link>} /></div>
    ) : (
      <div className="card tablewrap" style={{ padding: 0 }}><table>
        <thead><tr><th>Number</th><th>Call</th><th>When</th><th>Who</th><th>With</th><th></th></tr></thead>
        <tbody>{rows.map((c) => <tr key={c.id}>
          <td><b className="mono">{c.phone ?? '—'}</b></td>
          <td>{DIR[c.direction]}{c.durationSec ? ` · ${mins(c.durationSec)}` : ''}</td>
          <td>{when(c.at)}</td><td>{c.userName}</td><td>{who(c)}</td>
          <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
            {c.hasRecording && <button className="ghost small" onClick={() => openProtected(`/v1/calls/${c.id}/recording`).catch(() => toast('Could not open the recording', true))}>▶ Recording</button>}
            {c.recordingUrl && <a className="ghost small" style={{ marginLeft: 6 }} href={c.recordingUrl} target="_blank" rel="noopener noreferrer">Drive</a>}
            {c.match === 'unknown' && leadsApp && <button className="small" style={{ marginLeft: 6 }} onClick={() => makeLead(c)}>+ Lead</button>}
          </td></tr>)}</tbody></table></div>
    )}
  </>);
}
