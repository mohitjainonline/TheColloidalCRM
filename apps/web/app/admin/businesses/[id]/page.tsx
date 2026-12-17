'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { errText } from '../../../../lib/api';
import { adminApi, when } from '../../../../lib/admin';

type Detail = { id: string; name: string; createdAt: string; ownerEmail: string | null; members: number; lastActivity: string | null; dataWhere: string;
  apps: { slug: string; status: string; trialEndsAt: string | null }[]; stores: { app: string; where: string; status: string }[];
  masterData: { customers: string; products: string }; counts: Record<string, number | null> | null };

/** N13: one business — platform details and numbers only. */
export default function BusinessDetail() {
  const { id } = useParams<{ id: string }>();
  const [b, setB] = useState<Detail | null>(null); const [err, setErr] = useState('');
  useEffect(() => { adminApi<Detail>(`/v1/admin/businesses/${id}`).then(setB).catch((e) => setErr(errText(e))); }, [id]);
  if (err) return <div className="err">{err}</div>;
  if (!b) return <p className="muted">Loading…</p>;
  return (<>
    <p><Link href="/admin">← Businesses</Link></p>
    <h1 style={{ marginTop: 0 }}>{b.name}</h1>
    <p className="muted">Owner {b.ownerEmail ?? '—'} · since {new Date(b.createdAt).toLocaleDateString('en-IN')} · last active {when(b.lastActivity)} · {b.members} people</p>
    <h3>Numbers</h3>
    <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
      {['customers', 'products', 'leads', 'orders', 'invoices'].map((k) => <div key={k} className="card stat" style={{ minWidth: 110 }}><b style={{ fontSize: '1.3rem' }}>{b.counts?.[k] ?? '—'}</b><div className="muted">{k}</div></div>)}
    </div>
    <h3>Apps</h3>
    <div className="card tablewrap" style={{ padding: 0 }}><table><thead><tr><th>App</th><th>Status</th><th>Trial ends</th></tr></thead>
      <tbody>{b.apps.map((a) => <tr key={a.slug}><td>{a.slug}</td><td><span className="badge">{a.status.replace('_', ' ')}</span></td><td>{a.trialEndsAt ? new Date(a.trialEndsAt).toLocaleDateString('en-IN') : '—'}</td></tr>)}</tbody></table>
      {b.apps.length === 0 && <p className="muted" style={{ padding: 12 }}>No apps.</p>}</div>
    <h3>Where the data is</h3>
    <p>{b.dataWhere}. Customers: {b.masterData.customers === 'app' ? 'Customers app' : 'core (old)'} · Products: {b.masterData.products === 'app' ? 'Products app' : 'core (old)'}</p>
    {b.stores.length > 0 && <div className="card tablewrap" style={{ padding: 0 }}><table><thead><tr><th>For</th><th>Where</th><th>Status</th></tr></thead>
      <tbody>{b.stores.map((s, i) => <tr key={i}><td>{s.app}</td><td>{s.where}</td><td>{s.status}</td></tr>)}</tbody></table></div>}
    <p className="muted" style={{ marginTop: 16, fontSize: '.85rem' }}>Opening this page is written to the audit log.</p>
  </>);
}
