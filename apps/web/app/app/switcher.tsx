'use client';
import { useEffect, useState } from 'react';
import { api, errText, getSession, setSession } from '../../lib/api';

/**
 * Business switcher in the top bar (N1). Shown only to accounts with 2+ businesses (a subscriber's own, or the businesses a
 * team member works in); with one business the top bar shows just its name, as before. Switching = a fresh session there.
 */
export interface Biz { id: string; name: string; role: string; last: boolean }
export async function switchTo(tenantId: string) {
  const s = getSession();
  setSession(await api('/v1/auth/switch', { body: { tenantId, ...(s ? { refreshToken: s.refreshToken } : {}) } }));
  window.location.href = '/app';
}
/** "Add another business" (subscribers only): a new business in the same account, then you are in it. */
export async function addBusiness(): Promise<void> {
  const name = window.prompt('Name of the new business');
  if (!name || name.trim().length < 2) return;
  setSession(await api('/v1/auth/businesses', { body: { businessName: name.trim() } }));
  window.location.href = '/app';
}

export function BusinessSwitcher({ name }: { name: string }) {
  const [list, setList] = useState<{ data: Biz[]; current: string; accountType: 'subscriber' | 'member' } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { api('/v1/auth/businesses').then(setList).catch(() => {}); }, []);
  if (!list || list.data.length < 2) return <div className="ws">{name}</div>;
  return (<div className="ws" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
    <select aria-label="Business" value={list.current} title={err || 'Switch business'} style={{ maxWidth: '100%', fontWeight: 600 }}
      onChange={(e) => {
        const v = e.target.value;
        if (v === '__add') { addBusiness().catch((x) => setErr(errText(x))); return; }
        switchTo(v).catch((x) => setErr(errText(x)));
      }}>
      {list.data.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      {list.accountType === 'subscriber' && <option value="__add">+ Add another business</option>}
    </select>
    {err && <span className="err" style={{ fontSize: '.8rem' }}>{err}</span>}
  </div>);
}
