'use client';
import { useEffect, useState } from 'react';
import { errText } from '../../../lib/api';
import { adminApi, when } from '../../../lib/admin';

/** N13: everything done in One Admin (who, what, when, from where). */
export default function Audit() {
  const [rows, setRows] = useState<{ at: string; email: string | null; action: string; target: string | null; ip: string | null }[] | null>(null); const [err, setErr] = useState('');
  useEffect(() => { adminApi<{ data: typeof rows }>('/v1/admin/audit').then((r) => setRows(r.data)).catch((e) => setErr(errText(e))); }, []);
  return (<>
    <h1 style={{ marginTop: 0 }}>Audit log</h1>
    {err && <div className="err">{err}</div>}
    {rows === null && !err ? <p className="muted">Loading…</p> : <div className="card tablewrap" style={{ padding: 0 }}><table>
      <thead><tr><th>When</th><th>Who</th><th>What</th><th>On</th><th>From</th></tr></thead>
      <tbody>{(rows ?? []).map((r, i) => <tr key={i}><td>{when(r.at)}</td><td style={{ wordBreak: 'break-all' }}>{r.email ?? '—'}</td><td>{r.action}</td><td style={{ wordBreak: 'break-all', fontSize: '.85rem' }}>{r.target ?? '—'}</td><td>{r.ip ?? '—'}</td></tr>)}</tbody></table></div>}
  </>);
}
