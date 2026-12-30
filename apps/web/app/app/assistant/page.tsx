'use client';
import { useEffect, useState } from 'react';
import { api, errText } from '../../../lib/api';
import { NeedsApp, PageHead } from '../../ui';
import { OperatorPanel } from './operator';

type Item = { text: string; qty: string | null; unit: string | null; status: string; productId?: string; productName?: string; sku?: string; candidates: { productId: string; sku: string; name: string }[] };

function Proposal({ p, onDone }: { p: any; onDone: (r: any) => void }) {
  const [res, setRes] = useState<Record<number, { productId?: string; qty?: string }>>({});
  const [skip, setSkip] = useState(false);
  const [err, setErr] = useState(''); const [out, setOut] = useState<any>(null); const [busy, setBusy] = useState(false);
  const items: Item[] = p.payload.items ?? [];
  async function decide(kind: 'confirm' | 'reject') {
    setErr(''); setBusy(true);
    try {
      const body = kind === 'confirm' ? { skipUnresolved: skip, resolutions: Object.entries(res).map(([i, v]) => ({ index: Number(i), ...(v.productId ? { productId: v.productId } : {}), ...(v.qty ? { qty: Number(v.qty) } : {}) })) } : undefined;
      const r = await api(`/v1/apps/ai/proposals/${p.id}/${kind}`, { method: 'POST', body: body ?? {} });
      setOut(r); onDone(r);
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  }
  if (out) return <div className="panel ok">{out.status === 'rejected' ? 'Rejected. Nothing was done.' : p.kind === 'order_draft' ? `Order ${out.result?.orderNo} created.` : `Order ${out.result?.orderNo} cancelled.`}</div>;
  return (
    <div className="panel">
      <b>{p.kind === 'order_draft' ? `Order draft for ${p.payload.customer.name}` : `Cancel order ${p.payload.orderNo} (${p.payload.customerName}, now ${p.payload.currentStatus})`}</b>
      <p className="muted">AI-generated proposal. Nothing happens until you confirm.</p>
      {p.kind === 'cancel_order' && <p>Reason: {p.payload.reason}</p>}
      {p.kind === 'order_draft' && <table><thead><tr><th>#</th><th>They wrote</th><th>Product</th><th>Qty</th></tr></thead><tbody>
        {items.map((it, i) => <tr key={i}><td>{i + 1}</td><td>{it.text}</td>
          <td>{it.status === 'matched' || it.status === 'needs_qty' ? `${it.productName} (${it.sku})` :
            <select value={res[i]?.productId ?? ''} onChange={(e) => setRes({ ...res, [i]: { ...res[i], productId: e.target.value } })}>
              <option value="">{it.status === 'unmatched' ? 'No match' : 'Choose…'}</option>{it.candidates.map((c) => <option key={c.productId} value={c.productId}>{c.name} ({c.sku})</option>)}</select>}</td>
          <td>{it.qty ?? <input type="number" min="0.001" step="any" style={{ width: 80 }} value={res[i]?.qty ?? ''} onChange={(e) => setRes({ ...res, [i]: { ...res[i], qty: e.target.value } })} />}</td></tr>)}
      </tbody></table>}
      {p.kind === 'order_draft' && <label><input type="checkbox" checked={skip} onChange={(e) => setSkip(e.target.checked)} /> Leave out lines I haven&apos;t resolved</label>}
      {err && <div className="err">{err}</div>}
      <p className="row"><button className="primary" disabled={busy} onClick={() => decide('confirm')}>Confirm</button><button className="ghost" disabled={busy} onClick={() => decide('reject')}>Reject</button></p>
    </div>
  );
}

function Result({ r }: { r: any }) {
  if (r.type === 'proposal') return <Proposal p={r.proposal} onDone={() => {}} />;
  if (r.type === 'message') return <div className="panel">{r.message}</div>;
  if (r.type === 'needs_clarification') return <div className="panel"><b>{r.message}</b><ul>{r.candidates.map((c: any) => <li key={c.id}>{c.name} ({c.code})</li>)}</ul><p className="muted">Repeat the command with the exact name or code.</p></div>;
  const d = r.data;
  return <div className="panel">{Array.isArray(d)
    ? (d.length ? <table><thead><tr>{Object.keys(d[0]).map((k) => <th key={k}>{k}</th>)}</tr></thead><tbody>{d.map((row: any, i: number) => <tr key={i}>{Object.values(row).map((v, j) => <td key={j}>{String(v)}</td>)}</tr>)}</tbody></table> : <span className="muted">Nothing found.</span>)
    : <table><tbody>{Object.entries(d).map(([k, v]) => <tr key={k}><th>{k}</th><td>{String(v)}</td></tr>)}</tbody></table>}</div>;
}

function AssistantInner() {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [text, setText] = useState(''); const [results, setResults] = useState<any[]>([]);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const [customers, setCustomers] = useState<any[]>([]); const [cid, setCid] = useState(''); const [msg, setMsg] = useState('');
  useEffect(() => { api('/v1/apps/ai/status').then((s) => setConfigured(s.configured)).catch(() => setConfigured(false)); api('/v1/customers?limit=100').then((r) => setCustomers(r.data)).catch(() => {}); }, []);
  const ask = async (path: string, body: object) => { setErr(''); setBusy(true); try { const r = await api(path, { body }); setResults([r.proposal ? { type: 'proposal', proposal: r.proposal } : r, ...results]); } catch (e) { setErr(errText(e)); } finally { setBusy(false); } };
  return (<>
    {configured === false && <div className="panel">Your AI is not connected yet. <a href="/app/apps">Finish setup in Apps</a>.</div>}
    <div className="panel"><label>Ask or tell it what to do (English / Hindi / Hinglish)</label>
      <div className="row"><input style={{ flex: 1, minWidth: 240 }} placeholder="e.g. Sharma Traders ka balance kitna hai?" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && text.trim().length > 1 && !busy) ask('/v1/apps/ai/command', { text }); }} />
        <button className="primary" disabled={busy || text.trim().length < 2} onClick={() => ask('/v1/apps/ai/command', { text })}>Run</button></div>
      <p className="muted">Only your request text goes to your AI provider, not your customer data. Changes always need your confirmation.</p></div>
    <div className="panel"><b>Create an order from a customer&apos;s message</b>
      <label>Customer</label><select value={cid} onChange={(e) => setCid(e.target.value)}><option value="">Select…</option>{customers.map((c) => <option key={c.id} value={c.id}>{c.business_name}</option>)}</select>
      <label>Message</label><textarea value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="Paste the WhatsApp message here" />
      <p><button className="primary" disabled={busy || !cid || msg.trim().length < 2} onClick={() => ask('/v1/apps/ai/order-drafts', { customerId: cid, text: msg })}>Draft order</button></p></div>
    {err && <div className="err">{err}</div>}
    {results.map((r, i) => <Result key={i} r={r} />)}</>);
}

export default function Assistant() {
  return (<><PageHead title="AI assistant" sub="Ask in plain words, or paste a customer message and get an order to approve." /><NeedsApp slug="ai"><OperatorPanel /><AssistantInner /></NeedsApp></>);
}
