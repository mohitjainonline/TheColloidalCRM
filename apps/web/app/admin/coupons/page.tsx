'use client';
import { useCallback, useEffect, useState } from 'react';
import { errText } from '../../../lib/api';
import { adminApi, when } from '../../../lib/admin';

type Coupon = { id: string; code: string; percent: number; months: number | null; apps: string[] | null; max_uses: number | null; uses: number; valid_until: string | null; note: string | null; active: boolean; created_at: string; live: number };
type Use = { id: string; business: string; percent: number; starts_at: string; ends_at: string | null; applied_by: string; removed_at: string | null };

/** Coupons (owner 2026-12-20): make discount codes (1–100 %, months or for good, all or some apps); see who used them. */
export default function Coupons() {
  const [rows, setRows] = useState<Coupon[] | null>(null); const [err, setErr] = useState(''); const [ok, setOk] = useState('');
  const [f, setF] = useState({ code: '', percent: '100', months: '3', apps: '', maxUses: '', validUntil: '', note: '' });
  const [uses, setUses] = useState<{ id: string; rows: Use[] } | null>(null);
  const load = useCallback(() => adminApi<{ data: Coupon[] }>('/v1/admin/coupons').then((r) => setRows(r.data)).catch((e) => setErr(errText(e))), []);
  useEffect(() => { void load(); }, [load]);
  async function create() {
    setErr(''); setOk('');
    try {
      await adminApi('/v1/admin/coupons', { method: 'POST', body: { code: f.code.trim().toUpperCase(), percent: Number(f.percent), months: f.months ? Number(f.months) : null,
        apps: f.apps.trim() ? f.apps.split(',').map((x) => x.trim()).filter(Boolean) : null, maxUses: f.maxUses ? Number(f.maxUses) : null,
        validUntil: f.validUntil ? new Date(`${f.validUntil}T23:59:59`).toISOString() : null, note: f.note.trim() || null } });
      setOk(`Coupon ${f.code.toUpperCase()} ready. Give the code to the business, or apply it from Businesses → business.`); setF({ ...f, code: '', note: '' }); void load();
    } catch (e) { setErr(errText(e)); }
  }
  async function toggle(c: Coupon) { try { await adminApi(`/v1/admin/coupons/${c.id}`, { method: 'PATCH', body: { active: !c.active } }); void load(); } catch (e) { setErr(errText(e)); } }
  async function showUses(c: Coupon) { try { const r = await adminApi<{ data: Use[] }>(`/v1/admin/coupons/${c.id}/uses`); setUses({ id: c.id, rows: r.data }); } catch (e) { setErr(errText(e)); } }
  const desc = (c: Coupon) => `${c.percent === 100 ? 'Free' : `${c.percent}% off`} · ${c.months ? `${c.months} month${c.months > 1 ? 's' : ''}` : 'for good'} · ${c.apps ? c.apps.join(', ') : 'all apps'}`;
  return (<>
    <h1 style={{ marginTop: 0 }}>Coupons</h1>
    <p className="muted" style={{ marginTop: 0 }}>100% = free for that time (the apps run as a trial until the coupon ends). Less than 100% = a lower monthly price for that many months. One coupon per business at a time; a new one replaces the old.</p>
    <div className="card">
      <b>New coupon</b>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, marginTop: 8 }}>
        <label>Code<input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} placeholder="PILOT100" maxLength={32} /></label>
        <label>Discount %<input type="number" min={1} max={100} value={f.percent} onChange={(e) => setF({ ...f, percent: e.target.value })} /></label>
        <label>Months (empty = for good)<input type="number" min={1} max={60} value={f.months} onChange={(e) => setF({ ...f, months: e.target.value })} /></label>
        <label>Apps (empty = all; e.g. inventory, leads)<input value={f.apps} onChange={(e) => setF({ ...f, apps: e.target.value })} /></label>
        <label>Max uses (empty = no limit)<input type="number" min={1} value={f.maxUses} onChange={(e) => setF({ ...f, maxUses: e.target.value })} /></label>
        <label>Valid until (optional)<input type="date" value={f.validUntil} onChange={(e) => setF({ ...f, validUntil: e.target.value })} /></label>
      </div>
      <label>Note (only for you)<input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="Pilot users, Diwali offer…" /></label>
      <p><button className="primary" disabled={f.code.trim().length < 3 || !f.percent} onClick={create}>Create coupon</button></p>
      {ok && <div className="ok">{ok}</div>}{err && <div className="err">{err}</div>}
    </div>
    {rows === null && !err ? <p className="muted">Loading…</p> : <div className="card tablewrap" style={{ padding: 0, marginTop: 12 }}><table>
      <thead><tr><th>Code</th><th>What</th><th className="num">Used</th><th className="num">Live</th><th>Valid until</th><th /></tr></thead>
      <tbody>{(rows ?? []).map((c) => <tr key={c.id}>
        <td><b>{c.code}</b>{c.note && <div className="muted" style={{ fontSize: '.85rem' }}>{c.note}</div>}{!c.active && <span className="badge warn">off</span>}</td>
        <td>{desc(c)}</td><td className="num">{c.uses}{c.max_uses ? ` / ${c.max_uses}` : ''}</td><td className="num">{c.live}</td>
        <td>{c.valid_until ? when(c.valid_until) : '—'}</td>
        <td className="num" style={{ whiteSpace: 'nowrap' }}><button className="ghost small" onClick={() => showUses(c)}>Who used it</button> <button className="ghost small" onClick={() => toggle(c)}>{c.active ? 'Switch off' : 'Switch on'}</button></td>
      </tr>)}</tbody></table></div>}
    {uses && <div className="card" style={{ marginTop: 12 }}><b>Used by</b> <button className="ghost small" onClick={() => setUses(null)}>Close</button>
      {uses.rows.length === 0 ? <p className="muted">Nobody yet.</p> : <table><thead><tr><th>Business</th><th>From</th><th>Until</th><th>By</th></tr></thead>
        <tbody>{uses.rows.map((u) => <tr key={u.id}><td>{u.business}{u.removed_at && <span className="badge">removed</span>}</td><td>{when(u.starts_at)}</td><td>{u.ends_at ? when(u.ends_at) : 'for good'}</td><td>{u.applied_by}</td></tr>)}</tbody></table>}</div>}
  </>);
}
