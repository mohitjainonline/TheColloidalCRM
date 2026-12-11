'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, apiUpload, can, errText } from '../../../lib/api';
import { Empty, Field, Modal, PageHead, money, useToast, useWorkspace } from '../../ui';

type Prod = { id: string; sku: string; name: string; base_price: string; tax_rate: string; is_active: boolean; available: string; track_stock: boolean; photos?: string[] };
type Photo = { id: string; url: string; main: boolean };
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

  return (<>
    <PageHead title="Products" sub="What you sell, with its price and GST rate." actions={add} />
    {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 && !q ? (
      <div className="card"><Empty icon="🏷️" title="No products yet" text="Add what you sell. You only need a name and a price to start." action={add} /></div>
    ) : (<>
      <p><input className="search" placeholder="Search by name or code" value={q} onChange={(e) => setQ(e.target.value)} /></p>
      <div className="card tablewrap" style={{ padding: 0 }}><table>
        <thead><tr><th>Product</th><th className="num">Price</th><th className="num">GST</th></tr></thead>
        <tbody>{rows.map((p) => <tr key={p.id} className={can('product.write') ? 'click' : ''} onClick={() => can('product.write') && open(p)}>
          <td><div className="row" style={{ gap: 10, flexWrap: 'nowrap' }}>
            {p.photos?.[0] ? <img src={p.photos[0]} alt="" width={40} height={40} style={{ objectFit: 'cover', borderRadius: 8, flex: 'none' }} /> : <div style={{ width: 40, height: 40, borderRadius: 8, background: 'var(--line)', flex: 'none' }} />}
            <div><b>{p.name}</b><div className="muted" style={{ fontSize: '.85rem' }}>{p.sku}</div></div></div></td>
          <td className="num">{money(p.base_price)}</td><td className="num">{Number(p.tax_rate)}%</td></tr>)}</tbody></table>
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
      {edit !== 'new' && <Photos productId={edit.id} onChange={load} />}
    </Modal>}
  </>);
}

/** A product's photos: shown in the WhatsApp catalog (JPEG or PNG, at least 500 x 500 pixels, up to 10; the first is the main one). */
function Photos({ productId, onChange }: { productId: string; onChange: () => void }) {
  const toast = useToast();
  const [rows, setRows] = useState<Photo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const load = useCallback(() => api(`/v1/products/${productId}/photos`).then((r) => setRows(r.data)).catch(() => setRows([])), [productId]);
  useEffect(() => { void load(); }, [load]);
  const changed = () => { void load(); onChange(); };
  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setErr(''); setBusy(true);
    for (const file of Array.from(files)) {
      try { await apiUpload(`/v1/products/${productId}/photos`, file); } catch (x) { setErr(`${file.name}: ${errText(x)}`); break; }
    }
    setBusy(false); changed();
  }
  const act = (path: string, method: 'POST' | 'DELETE', done: string) => api(path, { method }).then(() => { toast(done); changed(); }, (x) => toast(errText(x), true));
  return (<div style={{ marginTop: 16 }}>
    <b>Photos</b> <span className="muted" style={{ fontSize: '.85rem' }}>for your WhatsApp catalog · JPEG or PNG, at least 500 × 500</span>
    <div className="row" style={{ gap: 10, marginTop: 8, alignItems: 'flex-start' }}>
      {(rows ?? []).map((p) => <div key={p.id} style={{ width: 96 }}>
        <img src={p.url} alt="" width={96} height={96} style={{ objectFit: 'cover', borderRadius: 10, border: p.main ? '2px solid var(--accent)' : '1px solid var(--line)' }} />
        {can('product.write') && <div className="row" style={{ gap: 4, marginTop: 4 }}>
          {p.main ? <span className="badge">Main</span> : <button type="button" className="ghost small" onClick={() => act(`/v1/products/${productId}/photos/${p.id}/main`, 'POST', 'Main photo set')}>Main</button>}
          <button type="button" className="ghost small" onClick={() => confirm('Remove this photo?') && act(`/v1/products/${productId}/photos/${p.id}`, 'DELETE', 'Photo removed')}>✕</button>
        </div>}
      </div>)}
      {can('product.write') && (rows?.length ?? 0) < 10 && <label className="ghost" style={{ width: 96, height: 96, border: '1px dashed var(--line)', borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', textAlign: 'center', fontSize: '.85rem' }}>
        {busy ? 'Uploading…' : '+ Add photo'}
        <input type="file" accept="image/jpeg,image/png" multiple hidden disabled={busy} onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
      </label>}
    </div>
    {err && <div className="err">{err}</div>}
  </div>);
}
