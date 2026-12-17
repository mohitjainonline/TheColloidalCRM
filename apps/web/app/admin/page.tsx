'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { errText } from '../../lib/api';
import { adminApi, when } from '../../lib/admin';

type App = { slug: string; status: string; trialEndsAt: string | null };
type Biz = { id: string; name: string; createdAt: string; ownerEmail: string | null; members: number; lastActivity: string | null; apps: App[]; dataWhere: string;
  stores: { app: string; where: string; status: string }[]; masterData: { customers: string; products: string } };
const tone: Record<string, string> = { trial: 'info', active: 'ok', grace: 'warn', read_only: 'warn' };

/** N13: every business on One, metadata only (no customer names, phones or orders). */
export default function Businesses() {
  const [rows, setRows] = useState<Biz[] | null>(null); const [err, setErr] = useState(''); const [q, setQ] = useState('');
  useEffect(() => { adminApi<{ data: Biz[] }>('/v1/admin/businesses').then((r) => setRows(r.data)).catch((e) => setErr(errText(e))); }, []);
  const shown = (rows ?? []).filter((b) => !q || `${b.name} ${b.ownerEmail ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  const paid = (rows ?? []).filter((b) => b.apps.some((a) => a.status === 'active')).length;
  return (<>
    <h1 style={{ marginTop: 0 }}>Businesses</h1>
    <p className="muted">Platform details only. One Admin never shows a business's own data (customers, orders, messages).</p>
    {err && <div className="err">{err}</div>}
    {rows && <div className="row" style={{ gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
      <div className="card stat"><b style={{ fontSize: '1.4rem' }}>{rows.length}</b><div className="muted">businesses</div></div>
      <div className="card stat"><b style={{ fontSize: '1.4rem' }}>{paid}</b><div className="muted">with a paid app</div></div>
      <div className="card stat"><b style={{ fontSize: '1.4rem' }}>{rows.reduce((s, b) => s + b.members, 0)}</b><div className="muted">people</div></div>
    </div>}
    <p><input className="search" placeholder="Search by name or owner e-mail" value={q} onChange={(e) => setQ(e.target.value)} /></p>
    {rows === null && !err ? <p className="muted">Loading…</p> : <div className="card tablewrap" style={{ padding: 0 }}><table>
      <thead><tr><th>Business</th><th>Owner</th><th>Apps</th><th>People</th><th>Data</th><th>Last active</th></tr></thead>
      <tbody>{shown.map((b) => <tr key={b.id}>
        <td><Link href={`/admin/businesses/${b.id}`}><b>{b.name}</b></Link><div className="muted" style={{ fontSize: '.8rem' }}>since {new Date(b.createdAt).toLocaleDateString('en-IN')}</div></td>
        <td style={{ wordBreak: 'break-all' }}>{b.ownerEmail ?? '—'}</td>
        <td className="wrap">{b.apps.length ? b.apps.map((a) => <span key={a.slug} className={`badge ${tone[a.status] ?? ''}`} style={{ marginRight: 4, marginBottom: 2, display: 'inline-block' }}>{a.slug}{a.status !== 'active' ? ` · ${a.status.replace('_', ' ')}` : ''}</span>) : <span className="muted">none</span>}</td>
        <td>{b.members}</td>
        <td>{b.dataWhere}{b.stores.length > 0 && <div className="muted" style={{ fontSize: '.8rem' }}>{b.stores.length} app store{b.stores.length > 1 ? 's' : ''}</div>}</td>
        <td>{when(b.lastActivity)}</td></tr>)}</tbody></table>
      {rows && shown.length === 0 && <p className="muted" style={{ padding: 16 }}>No business matches.</p>}</div>}
  </>);
}
