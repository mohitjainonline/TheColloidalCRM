'use client';
import { useEffect, useState } from 'react';
import { errText } from '../../../lib/api';
import { adminApi, bytes, when } from '../../../lib/admin';

type Health = { health: null | { at: string; containers: { name: string; state: string; health: string | null; restarts: number; startedAt: string }[];
  disk: { total: number; used: number; free: number; usedPct: number };
  backups: { database: { name: string; bytes: number; at: string } | null; secrets: { name: string; at: string } | null; offsitePrepared: { name: string; bytes: number; at: string } | null; offsitePrepError: string | null };
  timers: { unit: string; result: string | null; lastRun: string | null }[] }; ageSec: number | null; stale: boolean; digest: string | null };

/** N13: server health, written by the host every 5 minutes (containers, disk, backups, timers) and today's error digest. */
export default function HealthPage() {
  const [h, setH] = useState<Health | null>(null); const [err, setErr] = useState('');
  const load = () => adminApi<Health>('/v1/admin/health').then(setH).catch((e) => setErr(errText(e)));
  useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, []);
  if (err) return <div className="err">{err}</div>;
  if (!h) return <p className="muted">Loading…</p>;
  const x = h.health;
  const bad = (c: { state: string; health: string | null }) => c.state !== 'running' || c.health === 'unhealthy';
  return (<>
    <h1 style={{ marginTop: 0 }}>Health</h1>
    {h.stale && <div className="notice">{x ? `The server's health report is ${Math.round((h.ageSec ?? 0) / 60)} minutes old.` : 'No health report from the server yet.'} It is written every 5 minutes by the host job crm-admin-host.</div>}
    {x && <>
      <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
        <div className="card stat"><b style={{ fontSize: '1.4rem', color: x.disk.usedPct > 80 ? 'var(--bad)' : undefined }}>{x.disk.usedPct}%</b><div className="muted">disk used · {bytes(x.disk.free)} free</div></div>
        <div className="card stat"><b style={{ fontSize: '1.4rem' }}>{x.containers.filter((c) => !bad(c)).length}/{x.containers.length}</b><div className="muted">containers fine</div></div>
        <div className="card stat"><b style={{ fontSize: '1.1rem' }}>{when(x.backups.database?.at)}</b><div className="muted">last database backup · {bytes(x.backups.database?.bytes)}</div></div>
        <div className="card stat"><b style={{ fontSize: '1.1rem' }}>{when(x.backups.offsitePrepared?.at)}</b><div className="muted">last encrypted off-server set</div></div>
      </div>
      {x.backups.offsitePrepError && <div className="err">Making the encrypted set failed: {x.backups.offsitePrepError}</div>}
      <h3>Containers</h3>
      <div className="card tablewrap" style={{ padding: 0 }}><table><thead><tr><th>Name</th><th>State</th><th>Health</th><th>Restarts</th><th>Since</th></tr></thead>
        <tbody>{x.containers.map((c) => <tr key={c.name}><td>{c.name}</td><td><span className={`badge ${bad(c) ? 'warn' : 'ok'}`}>{c.state}</span></td><td>{c.health ?? '—'}</td><td>{c.restarts}</td><td>{when(c.startedAt)}</td></tr>)}</tbody></table></div>
      <h3>Scheduled jobs</h3>
      <div className="card tablewrap" style={{ padding: 0 }}><table><thead><tr><th>Job</th><th>Result</th><th>Last run</th></tr></thead>
        <tbody>{x.timers.map((t) => <tr key={t.unit}><td>{t.unit}</td><td><span className={`badge ${t.result === 'success' ? 'ok' : 'warn'}`}>{t.result || '—'}</span></td><td>{t.lastRun || '—'}</td></tr>)}</tbody></table></div>
      <p className="muted" style={{ fontSize: '.85rem' }}>Report from {when(x.at)}.</p>
    </>}
    <h3>Today's error digest</h3>
    {h.digest ? <pre className="card" style={{ whiteSpace: 'pre-wrap', fontSize: '.85rem', maxHeight: 480, overflow: 'auto' }}>{h.digest}</pre> : <p className="muted">No digest yet (made every day at 03:20 UTC).</p>}
  </>);
}
