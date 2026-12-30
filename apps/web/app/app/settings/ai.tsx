'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, can, errText } from '../../../lib/api';
import { Field, useToast } from '../../ui';

/**
 * Settings → AI (N8): AI on/off, connected AI apps (MCP) on/off, AI calls per day, "auto" for small actions, the MCP
 * address to give Claude / ChatGPT, the connected AI apps (revoke), and the AI activity log.
 */
type S = { enabled: boolean; mcpEnabled: boolean; dailyCalls: number; auto: { create: boolean; update: boolean; message: boolean; money: { on: boolean; maxAmount: number } } };
type Conn = { id: string; user_name: string | null; client_name: string; scopes: string[]; created_at: string; last_used_at: string | null };
type Act = { id: string; tool: string; summary: string; status: string; source: string; client_name: string | null; created_at: string };
const when = (v: string | null) => (v ? new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

export function AiPanel() {
  const toast = useToast();
  const [s, setS] = useState<S | null>(null); const [today, setToday] = useState(0); const [url, setUrl] = useState('');
  const [conns, setConns] = useState<Conn[]>([]); const [acts, setActs] = useState<Act[]>([]); const [err, setErr] = useState('');
  const manage = can('integration.manage');
  const load = useCallback(() => {
    api('/v1/operator/settings').then((r) => { setS(r.settings); setToday(r.today); setUrl(r.mcpUrl); }).catch((e) => setErr(errText(e)));
    api('/v1/oauth/connections').then((r) => setConns(r.data)).catch(() => {});
    api(`/v1/operator/actions${manage ? '?all=1' : ''}`).then((r) => setActs(r.data)).catch(() => {});
  }, [manage]);
  useEffect(load, [load]);
  const save = async (n: S) => { setS(n); try { await api('/v1/operator/settings', { method: 'PUT', body: n }); toast('Saved'); } catch (e) { toast(errText(e), true); load(); } };
  const revoke = async (id: string) => { try { await api(`/v1/oauth/connections/${id}/revoke`, { method: 'POST', body: {} }); toast('Disconnected'); load(); } catch (e) { toast(errText(e), true); } };
  if (err) return <div className="err">{err}</div>;
  if (!s) return <p className="muted">Loading…</p>;
  const box = (label: string, v: boolean, f: (v: boolean) => S) => <label style={{ display: 'block', margin: '4px 0' }}><input type="checkbox" disabled={!manage} checked={v} onChange={(e) => void save(f(e.target.checked))} /> {label}</label>;
  return (<>
    <div className="card" style={{ maxWidth: 720 }}>
      <h2>AI operator</h2>
      <p className="muted" style={{ marginTop: 0 }}>The AI works with your business&apos;s own AI key and only as the person using it. It can never change roles, billing, API keys, passwords or the team, delete the business or move your data. Used today: {today} of {s.dailyCalls} AI calls.</p>
      {box('AI is on for this business', s.enabled, (v) => ({ ...s, enabled: v }))}
      {box('Connected AI apps (Claude, ChatGPT …) may be used', s.mcpEnabled, (v) => ({ ...s, mcpEnabled: v }))}
      <Field label="AI calls per day (whole business)"><input type="number" min={0} max={10000} disabled={!manage} defaultValue={s.dailyCalls}
        onBlur={(e) => { const n = Math.max(0, Math.min(10000, Number(e.target.value) || 0)); if (n !== s.dailyCalls) void save({ ...s, dailyCalls: n }); }} /></Field>
      <h3>Do without asking me</h3>
      <p className="muted">Off = every change waits for your &quot;Yes&quot;. Messages to more than one person, exports and deletes always wait. After the AI has read text from customers or leads, it always asks.</p>
      {box('New records (customer, product, lead, ticket)', s.auto.create, (v) => ({ ...s, auto: { ...s.auto, create: v } }))}
      {box('Changes (customer details, lead stage, workflow on/off)', s.auto.update, (v) => ({ ...s, auto: { ...s.auto, update: v } }))}
      {box('A message to one person (WhatsApp template, email)', s.auto.message, (v) => ({ ...s, auto: { ...s.auto, message: v } }))}
      {box('Orders and payments up to an amount', s.auto.money.on, (v) => ({ ...s, auto: { ...s.auto, money: { ...s.auto.money, on: v } } }))}
      {s.auto.money.on && <Field label="Up to (₹)"><input type="number" min={0} disabled={!manage} defaultValue={s.auto.money.maxAmount}
        onBlur={(e) => { const n = Math.max(0, Number(e.target.value) || 0); if (n !== s.auto.money.maxAmount) void save({ ...s, auto: { ...s.auto, money: { on: true, maxAmount: n } } }); }} /></Field>}
      {!manage && <p className="muted">Only a person who manages integrations can change these.</p>}
    </div>
    <div className="card" style={{ maxWidth: 720 }}>
      <h2>Connected AI apps</h2>
      <p className="muted" style={{ marginTop: 0 }}>Use One from Claude, ChatGPT or any AI app that supports MCP: add a custom connector with this address, sign in to One and press Allow.</p>
      <div style={{ fontFamily: 'monospace', background: 'var(--soft, #f4f4f5)', padding: 8, borderRadius: 8, wordBreak: 'break-all' }}>{url}</div>
      <p><button className="ghost small" onClick={() => { navigator.clipboard?.writeText(url).then(() => toast('Copied'), () => {}); }}>Copy</button> <a href="https://www.thecolloidal.com/guides/mcp" target="_blank" rel="noreferrer">How to connect</a></p>
      {!conns.length ? <p className="muted">No AI app is connected.</p>
        : <table><thead><tr><th>App</th><th>Person</th><th>Allowed</th><th>Last used</th><th /></tr></thead><tbody>
          {conns.map((c) => <tr key={c.id}><td><b>{c.client_name}</b></td><td>{c.user_name ?? '—'}</td><td>{c.scopes.join(', ')}</td><td>{when(c.last_used_at)}</td>
            <td style={{ textAlign: 'right' }}><button className="ghost small" onClick={() => void revoke(c.id)}>Disconnect</button></td></tr>)}</tbody></table>}
    </div>
    <div className="card" style={{ maxWidth: 720 }}>
      <h2>AI activity</h2>
      {!acts.length ? <p className="muted">Nothing yet.</p>
        : <table><thead><tr><th>When</th><th>What</th><th>From</th><th>Status</th></tr></thead><tbody>
          {acts.map((a) => <tr key={a.id}><td>{when(a.created_at)}</td><td>{a.summary}</td><td>{a.source === 'mcp' ? a.client_name ?? 'AI app' : 'Chat'}</td><td>{a.status}</td></tr>)}</tbody></table>}
    </div>
  </>);
}
