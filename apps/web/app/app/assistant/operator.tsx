'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, errText } from '../../../lib/api';

/**
 * N8 AI operator: the person writes (English / Hindi / Hinglish), their own AI plans calls over One's curated tools,
 * reads run at once, writes show a card ("exactly what will happen") until the person confirms (unless the business set
 * "auto" for small ones). Actions from connected AI apps (MCP) wait here too.
 */
type Step = { tool: string; status: 'done' | 'pending' | 'refused' | 'failed'; summary: string; category?: string; actionId?: string; details?: string[]; data?: unknown; error?: string };
type Action = { id: string; tool: string; category: string; summary: string; details: string[]; status: string; source: string; client_name: string | null; created_at: string; error: string | null };
type Turn = { role: 'user' | 'assistant'; content: string; steps?: Step[] };

const CAT: Record<string, string> = { money: 'Money', bulk_message: 'Bulk message', message: 'Message', export: 'Export', delete: 'Delete', create: 'New record', update: 'Change' };

function Card({ a, onDone }: { a: { id: string; summary: string; details: string[]; category: string; source?: string; client?: string | null }; onDone: () => void }) {
  const [busy, setBusy] = useState(false); const [out, setOut] = useState<string>(''); const [err, setErr] = useState('');
  const decide = async (k: 'confirm' | 'reject') => {
    setBusy(true); setErr('');
    try { const r = await api(`/v1/operator/actions/${a.id}/${k}`, { method: 'POST', body: {} }); setOut(k === 'reject' ? 'Rejected. Nothing was done.' : r.status === 'done' ? 'Done.' : `Failed: ${r.error ?? ''}`); onDone(); }
    catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (<div className="panel" id={`action-${a.id}`} style={{ borderLeft: '4px solid var(--warn, #d97706)' }}>
    <span className="badge">{CAT[a.category] ?? a.category}</span>{a.source === 'mcp' && <span className="badge" style={{ marginLeft: 6 }}>{a.client ?? 'Connected AI app'}</span>}
    <p style={{ margin: '6px 0' }}><b>{a.summary}</b></p>
    {a.details?.length > 0 && <ul style={{ margin: '4px 0' }}>{a.details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
    {out ? <p className="muted">{out}</p> : <p className="row"><button className="primary" disabled={busy} onClick={() => decide('confirm')}>Yes, do it</button>
      <button className="ghost" disabled={busy} onClick={() => decide('reject')}>No</button></p>}
    {err && <div className="err">{err}</div>}
  </div>);
}

function Data({ v }: { v: unknown }) {
  const rows = Array.isArray(v) ? v : Array.isArray((v as { data?: unknown[] })?.data) ? (v as { data: unknown[] }).data : null;
  if (rows) {
    if (!rows.length) return <span className="muted">Nothing found.</span>;
    const keys = Object.keys(rows[0] as object).filter((k) => !/^(id|tenant_id|.*_id)$/.test(k)).slice(0, 6);
    return <table><thead><tr>{keys.map((k) => <th key={k}>{k}</th>)}</tr></thead><tbody>{rows.slice(0, 20).map((r, i) => <tr key={i}>{keys.map((k) => <td key={k}>{String((r as Record<string, unknown>)[k] ?? '')}</td>)}</tr>)}</tbody></table>;
  }
  return <pre style={{ whiteSpace: 'pre-wrap', fontSize: '.8rem', maxHeight: 200, overflow: 'auto' }}>{JSON.stringify(v, null, 1)?.slice(0, 3000)}</pre>;
}

export function OperatorPanel() {
  const [turns, setTurns] = useState<Turn[]>([]); const [text, setText] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const [pending, setPending] = useState<Action[]>([]);
  const loadPending = useCallback(() => { api('/v1/operator/actions?status=pending').then((r) => setPending(r.data)).catch(() => {}); }, []);
  useEffect(() => {
    loadPending();
    const id = new URLSearchParams(window.location.search).get('action');
    if (id) setTimeout(() => document.getElementById(`action-${id}`)?.scrollIntoView({ behavior: 'smooth' }), 600);
  }, [loadPending]);
  const send = async () => {
    const t = text.trim(); if (!t || busy) return;
    setErr(''); setBusy(true); setText('');
    const history = turns.slice(-6).map((x) => ({ role: x.role, content: x.content }));
    setTurns((v) => [...v, { role: 'user', content: t }]);
    try {
      const r = await api('/v1/operator/chat', { body: { text: t, history } });
      setTurns((v) => [...v, { role: 'assistant', content: r.reply || (r.steps.length ? '' : 'OK'), steps: r.steps }]);
      loadPending();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  const pendingIds = new Set(turns.flatMap((x) => x.steps ?? []).filter((s) => s.status === 'pending').map((s) => s.actionId));
  return (<div className="card" style={{ marginBottom: 16 }}>
    <h2 style={{ marginTop: 0 }}>AI operator</h2>
    <p className="muted" style={{ marginTop: 0 }}>Tell it what to do: &quot;Sharma ka 10 peti order bana do&quot;, &quot;kal ke due walon ko reminder&quot;, &quot;naya product ₹250 18%&quot;. It works with your own AI key and only as you (your role, what you can see). Money, messages to many people, exports and deletes always wait for your &quot;Yes&quot;.</p>
    {turns.map((t, i) => <div key={i} style={{ margin: '8px 0', textAlign: t.role === 'user' ? 'right' : 'left' }}>
      {t.content && <div className={t.role === 'user' ? 'badge' : ''} style={{ display: 'inline-block', padding: t.role === 'user' ? '6px 10px' : 0 }}>{t.content}</div>}
      {(t.steps ?? []).map((s, j) => s.status === 'pending' && s.actionId
        ? <Card key={j} a={{ id: s.actionId, summary: s.summary, details: s.details ?? [], category: s.category ?? '' }} onDone={loadPending} />
        : <div key={j} className="panel" style={{ textAlign: 'left' }}>
          <span className="muted">{s.status === 'done' ? '✓' : s.status === 'refused' ? 'Not allowed:' : 'Failed:'} {s.summary}</span>
          {s.error && <div className="err">{s.error}</div>}
          {s.status === 'done' && s.data !== undefined && <Data v={s.data} />}
        </div>)}
    </div>)}
    {err && <div className="err">{err}</div>}
    <div className="row"><input style={{ flex: 1, minWidth: 240 }} placeholder="Type in English, Hindi or Hinglish…" value={text} maxLength={2000}
      onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void send(); }} />
      <button className="primary" disabled={busy || !text.trim()} onClick={() => void send()}>{busy ? 'Working…' : 'Send'}</button></div>
    {pending.filter((p) => !pendingIds.has(p.id)).length > 0 && <>
      <h3>Waiting for you</h3>
      {pending.filter((p) => !pendingIds.has(p.id)).map((p) => <Card key={p.id} a={{ id: p.id, summary: p.summary, details: p.details, category: p.category, source: p.source, client: p.client_name }} onDone={loadPending} />)}
    </>}
  </div>);
}
