'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, can, errText } from '../../../lib/api';
import { Empty, Field, Modal, PageHead, money, useToast, useWorkspace } from '../../ui';

type Prod = { id: string; sku: string; name: string; base_price: string; tax_rate: string; is_active: boolean; available: string; track_stock: boolean };
const GST = ['0', '5', '12', '18', '28'];
const blank = { name: '', sku: '', price: '', gst: '18' };
const autoSku = (name: string) => `${name.replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase() || 'ITEM'}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

export default function Products() {
  const toast = useToast(); const { refresh, has } = useWorkspace();
  const [rows, setRows] = useState<Prod[] | null>(null);
  const [q, setQ] = useState('');
  const [edit, setEdit] = useState<Prod | 'new' | null>(null);
  const [f, setF] = useState(blank);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const load = useCallback(() => api(`/v1/products?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}`).then((r) => setRows(r.data)).catch((e) => { setRows([]); toast(errText(e), true); }), [q, toast]);
  useEffect(() => { const t = setTimeout(load, q ? 250 : 0); return () => clearTimeout(t); }, [load, q]);

  const open = (p: Prod | 'new') => { setErr(''); setEdit(p); setF(p === 'new' ? blank : { name: p.name, sku: p.sku, price: p.base_price, gst: String(Number(p.tax_rate)) }); };
  async function save(e: FormEvent) {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      if (edit === 'new') await api('/v1/products', { body: { name: f.name.trim(), sku: f.sku.trim() || autoSku(f.name), basePrice: Number(f.price), taxRate: Number(f.gst) } });
      else await api(`/v1/products/${(edit as Prod).id}`, { method: 'PATCH', body: { name: f.name.trim(), basePrice: Number(f.price), taxRate: Number(f.gst) } });
      toast(edit === 'new' ? 'Product added' : 'Saved'); setEdit(null); void load(); void refresh();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  const add = can('product.write') ? <button className="primary" onClick={() => open('new')}>+ Add product</button> : null;
  const stock = has('inventory');

  return (<>
    <PageHead title="Products" sub="What you sell, with its price and GST rate." actions={add} />
    {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 && !q ? (
      <div className="card"><Empty icon="🏷️" title="No products yet" text="Add what you sell. You only need a name and a price to start." action={add} /></div>
    ) : (<>
      <p><input className="search" placeholder="Search by name or code" value={q} onChange={(e) => setQ(e.target.value)} /></p>
      <div className="card tablewrap" style={{ padding: 0 }}><table>
        <thead><tr><th>Product</th><th className="num">Price</th><th className="num">GST</th>{stock && <th className="num">In stock</th>}</tr></thead>
        <tbody>{rows.map((p) => <tr key={p.id} className={can('product.write') ? 'click' : ''} onClick={() => can('product.write') && open(p)}>
          <td><b>{p.name}</b><div className="muted" style={{ fontSize: '.85rem' }}>{p.sku}</div></td>
          <td className="num">{money(p.base_price)}</td><td className="num">{Number(p.tax_rate)}%</td>
          {stock && <td className="num">{p.track_stock ? <span className={Number(p.available) <= 0 ? 'badge bad' : ''}>{Number(p.available)}</span> : '—'}</td>}</tr>)}</tbody></table>
        {rows.length === 0 && <p className="muted" style={{ padding: 18 }}>No product matches “{q}”.</p>}</div>
    </>)}
    {edit && <Modal title={edit === 'new' ? 'Add a product' : 'Edit product'} onClose={() => setEdit(null)}
      footer={<><button className="ghost" onClick={() => setEdit(null)}>Cancel</button><button className="primary" form="prodform" disabled={busy || !f.name.trim() || f.price === ''}>{busy ? 'Saving…' : 'Save'}</button></>}>
      <form id="prodform" onSubmit={save}>
        <Field label="Product name"><input autoFocus required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <div className="row"><div style={{ flex: 1, minWidth: 180 }}><Field label="Price (₹)" hint="Before GST."><input required type="number" min="0" step="0.01" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} /></Field></div>
          <div style={{ flex: 1, minWidth: 140 }}><Field label="GST rate"><select value={f.gst} onChange={(e) => setF({ ...f, gst: e.target.value })}>{GST.map((g) => <option key={g} value={g}>{g}%</option>)}</select></Field></div></div>
        {edit === 'new' && <Field label="Product code (optional)" hint="We will make one for you if you leave this empty."><input value={f.sku} onChange={(e) => setF({ ...f, sku: e.target.value })} /></Field>}
        {err && <div className="err">{err}</div>}
      </form>
    </Modal>}
  </>);
}
