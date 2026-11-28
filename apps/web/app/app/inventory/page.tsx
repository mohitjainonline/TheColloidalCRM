'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { api, can, errText } from '../../../lib/api';
import { Empty, Field, Modal, NeedsApp, PageHead, day, useToast } from '../../ui';

type P = { id: string; sku: string; name: string; on_hand: string; reserved: string; available: string; track_stock: boolean };

function Inner() {
  const toast = useToast();
  const [rows, setRows] = useState<P[] | null>(null);
  const [q, setQ] = useState('');
  const [adj, setAdj] = useState<{ p: P; mode: 'add' | 'remove' } | null>(null);
  const [hist, setHist] = useState<{ p: P; rows: any[] | null } | null>(null);
  const [qty, setQty] = useState(''); const [reason, setReason] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const load = useCallback(() => api(`/v1/products?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}`).then((r) => setRows(r.data)).catch((e) => { setRows([]); toast(errText(e), true); }), [q, toast]);
  useEffect(() => { const t = setTimeout(load, q ? 250 : 0); return () => clearTimeout(t); }, [load, q]);

  async function save(e: FormEvent) {
    e.preventDefault(); if (!adj) return; setErr(''); setBusy(true);
    try {
      const n = Number(qty) * (adj.mode === 'add' ? 1 : -1);
      const r = await api('/v1/inventory/adjust', { body: { productId: adj.p.id, qty: n, reason: reason.trim(), type: Number(adj.p.on_hand) === 0 && adj.mode === 'add' ? 'opening' : 'adjustment' } });
      toast(`${adj.p.name}: ${Number(r.onHand)} in stock`); setAdj(null); void load();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  async function showHist(p: P) { setHist({ p, rows: null }); try { setHist({ p, rows: (await api(`/v1/inventory/${p.id}/movements`)).data }); } catch (x) { toast(errText(x), true); setHist(null); } }

  if (rows === null) return <p className="muted">Loading…</p>;
  if (rows.length === 0 && !q) return <div className="card"><Empty icon="📦" title="Add products first" text="Stock is kept for each product. Add your products, then come back here to say how many you have." action={<Link href="/app/products" className="primary" style={{ textDecoration: 'none', padding: '10px 18px', borderRadius: 9 }}>Add a product</Link>} /></div>;
  return (<>
    <p><input className="search" placeholder="Search by name or code" value={q} onChange={(e) => setQ(e.target.value)} /></p>
    <div className="card tablewrap" style={{ padding: 0 }}><table>
      <thead><tr><th>Product</th><th className="num">In stock</th><th className="num">Promised to orders</th><th className="num">Free to sell</th><th></th></tr></thead>
      <tbody>{rows.map((p) => <tr key={p.id}>
        <td><b>{p.name}</b><div className="muted" style={{ fontSize: '.85rem' }}>{p.sku}</div></td>
        <td className="num">{Number(p.on_hand)}</td><td className="num">{Number(p.reserved)}</td>
        <td className="num"><span className={`badge ${Number(p.available) <= 0 ? 'bad' : 'ok'}`}>{Number(p.available)}</span></td>
        <td><div className="row" style={{ justifyContent: 'flex-end' }}>
          {can('inventory.write') && <><button className="primary small" onClick={() => { setAdj({ p, mode: 'add' }); setQty(''); setReason(''); setErr(''); }}>+ Add stock</button>
            <button className="ghost small" onClick={() => { setAdj({ p, mode: 'remove' }); setQty(''); setReason(''); setErr(''); }}>Remove</button></>}
          <button className="ghost small" onClick={() => showHist(p)}>History</button></div></td></tr>)}</tbody></table>
      {rows.length === 0 && <p className="muted" style={{ padding: 18 }}>No product matches “{q}”.</p>}</div>

    {adj && <Modal title={`${adj.mode === 'add' ? 'Add stock' : 'Remove stock'} · ${adj.p.name}`} onClose={() => setAdj(null)}
      footer={<><button className="ghost" onClick={() => setAdj(null)}>Cancel</button><button className="primary" form="stockform" disabled={busy || !Number(qty) || reason.trim().length < 3}>{busy ? 'Saving…' : 'Save'}</button></>}>
      <form id="stockform" onSubmit={save}>
        <p className="muted" style={{ marginTop: 0 }}>Now in stock: <b>{Number(adj.p.on_hand)}</b></p>
        <Field label={adj.mode === 'add' ? 'How many are you adding?' : 'How many are you removing?'}><input autoFocus required type="number" min="0.001" step="any" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
        <Field label="Why?" hint={adj.mode === 'add' ? 'For example: received from supplier, opening stock.' : 'For example: damaged, counted less.'}><input required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        {err && <div className="err">{err}</div>}
      </form>
    </Modal>}
    {hist && <Modal title={`History · ${hist.p.name}`} wide onClose={() => setHist(null)}>
      {hist.rows === null ? <p className="muted">Loading…</p> : hist.rows.length === 0 ? <p className="muted">No stock changes yet.</p> :
        <div className="tablewrap"><table><thead><tr><th>When</th><th>What happened</th><th className="num">Change</th><th>Note</th></tr></thead>
          <tbody>{hist.rows.map((m, i) => <tr key={i}><td>{day(m.created_at)}</td><td>{({ opening: 'Opening stock', adjustment: 'Manual change', reserve: 'Reserved for an order', release: 'Order cancelled', consume: 'Sent to customer' } as Record<string, string>)[m.movement_type] ?? m.movement_type}</td><td className="num">{Number(m.qty) > 0 ? '+' : ''}{Number(m.qty)}</td><td>{m.reason ?? ''}</td></tr>)}</tbody></table></div>}
    </Modal>}
  </>);
}

export default function Inventory() {
  return (<><PageHead title="Inventory" sub="How much of each product you have, and how much is already promised to orders." /><NeedsApp slug="inventory"><Inner /></NeedsApp></>);
}
