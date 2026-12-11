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
  // back from Google (connecting the photo folder)
  useEffect(() => {
    const u = new URL(window.location.href); const st = u.searchParams.get('drive');
    if (!st) return;
    if (st === 'connected') toast('Google Drive connected. Open a product to add photos.');
    else toast(DRIVE_ERR[u.searchParams.get('reason') ?? ''] ?? 'Google Drive was not connected. Please try again.', true);
    u.searchParams.delete('drive'); u.searchParams.delete('reason'); window.history.replaceState(null, '', u.pathname + (u.search || ''));
  }, [toast]);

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

const DRIVE_ERR: Record<string, string> = {
  access_denied: 'Google Drive was not connected: access was not allowed in the Google window.',
  google_scope_missing: 'Google Drive was not connected: please allow One to create its photo folder.',
  google_no_refresh_token: 'Google Drive was not connected: please connect again and allow access.',
  oauth_state_invalid: 'That Google link expired. Press "Connect Google Drive" again.',
  google_drive_api_disabled: 'Google Drive is not switched on for One yet (the One team must enable the Google Drive API). Please try again later.',
  drive_full: 'Your Google Drive is full. Free some space and connect again.'
};

/** What happens when Google Drive is connected for photos: shown BEFORE the person goes to Google. */
const DRIVE_NOTE = [
  'Your product photos are kept in YOUR Google Drive, not on our server.',
  'One creates one folder in your Drive: “One – Product photos – your business name”, and puts every photo there.',
  'One can open only the files it puts in that folder. It cannot see anything else in your Drive (Google’s “drive.file” permission).',
  'The photos use your Google Drive storage space.',
  'Do not delete, move or rename that folder or its photos in Google Drive: a photo removed there disappears from your products and your WhatsApp catalog.',
  'Removing a photo in One moves it to your Google Drive trash, so you can still restore it there.',
  'Your photos stay private in your Drive (not shared publicly). One shows them to your team and to your WhatsApp catalog by reading them from your Drive each time.',
  'You can disconnect at any time: the photos stay in your Drive; One just stops showing them.'
];

/** A product's photos: shown in the WhatsApp catalog (JPEG or PNG, at least 500 x 500 pixels, up to 10; the first is the main one). */
function Photos({ productId, onChange }: { productId: string; onChange: () => void }) {
  const toast = useToast();
  const [rows, setRows] = useState<Photo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [store, setStore] = useState<{ available: boolean; connected: boolean; folderUrl: string | null; folderName: string | null; error: string | null } | null>(null);
  const [explain, setExplain] = useState(false);
  const load = useCallback(() => api(`/v1/products/${productId}/photos`).then((r) => setRows(r.data)).catch(() => setRows([])), [productId]);
  useEffect(() => { void load(); api('/v1/products/photo-storage').then(setStore).catch(() => setStore(null)); }, [load]);
  const connect = async () => { try { const r = await api('/v1/products/photo-storage/google', { body: {} }); window.location.href = r.url; } catch (x) { toast(errText(x), true); } };
  const disconnect = async () => {
    if (!confirm('Disconnect Google Drive?\n\n• One gives back its access to your Google Drive (Google removes it).\n• Your photos stay in your Drive: nothing is deleted.\n• But One can no longer show them: they disappear from your products and your WhatsApp catalog, and new photos cannot be added, until you connect again.')) return;
    try { await api('/v1/products/photo-storage', { method: 'DELETE' }); toast('Google Drive disconnected'); setStore(await api('/v1/products/photo-storage')); } catch (x) { toast(errText(x), true); }
  };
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
  // not connected yet: explain first, then go to Google
  if (store && !store.connected) return (<div style={{ marginTop: 16 }}>
    <b>Photos</b>
    {!store.available ? <p className="muted">Photos need Google Drive, which is not available on this server yet.</p> : <>
      <div className="notice" style={{ marginTop: 8 }}>
        {store.error ? <p className="err" style={{ marginTop: 0 }}>{store.error}</p> : null}
        <b>Photos are saved in your own Google Drive.</b>
        {explain ? <ul style={{ margin: '8px 0 0 18px', padding: 0 }}>{DRIVE_NOTE.map((t) => <li key={t} style={{ margin: '4px 0' }}>{t}</li>)}</ul>
          : <p className="muted" style={{ margin: '4px 0 0' }}>Connect your Google Drive once. Read what that means before you continue.</p>}
      </div>
      {can('product.write') && <p className="row" style={{ marginTop: 10 }}>
        {explain ? <><button type="button" className="primary" onClick={connect}>I understand – continue to Google</button><button type="button" className="ghost" onClick={() => setExplain(false)}>Cancel</button></>
          : <button type="button" className="primary" onClick={() => setExplain(true)}>{store.error ? 'Connect Google Drive again' : 'Connect Google Drive'}</button>}
      </p>}
    </>}
  </div>);
  return (<div style={{ marginTop: 16 }}>
    <b>Photos</b> <span className="muted" style={{ fontSize: '.85rem' }}>for your WhatsApp catalog · JPEG or PNG, at least 500 × 500</span>
    {can('product.write') && (rows?.length ?? 0) < 10 && <p style={{ margin: '10px 0 0' }}>
      <label className="primary" style={{ display: 'inline-block', padding: '10px 16px', borderRadius: 10, cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1 }}>
        {busy ? 'Uploading…' : '📷 Choose photos'}
        <input type="file" accept="image/jpeg,image/png" multiple hidden disabled={busy} onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
      </label>
      <span className="muted" style={{ fontSize: '.85rem', marginLeft: 8 }}>{rows?.length ?? 0} of 10 · from your phone or computer</span>
    </p>}
    <div className="row" style={{ gap: 10, marginTop: 8, alignItems: 'flex-start' }}>
      {(rows ?? []).map((p) => <div key={p.id} style={{ width: 96 }}>
        <img src={p.url} alt="" width={96} height={96} style={{ objectFit: 'cover', borderRadius: 10, border: p.main ? '2px solid var(--accent)' : '1px solid var(--line)' }} />
        {can('product.write') && <div className="row" style={{ gap: 4, marginTop: 4 }}>
          {p.main ? <span className="badge">Main</span> : <button type="button" className="ghost small" onClick={() => act(`/v1/products/${productId}/photos/${p.id}/main`, 'POST', 'Main photo set')}>Main</button>}
          <button type="button" className="ghost small" onClick={() => confirm('Remove this photo?') && act(`/v1/products/${productId}/photos/${p.id}`, 'DELETE', 'Photo removed')}>✕</button>
        </div>}
      </div>)}

    </div>
    {store?.connected && <div className="notice" style={{ marginTop: 10, fontSize: '.85rem' }}>
      Saved in your Google Drive, folder {store.folderUrl ? <a href={store.folderUrl} target="_blank" rel="noreferrer">{store.folderName ?? 'One – Product photos'}</a> : <b>{store.folderName}</b>}.
      {' '}Do not delete or move these photos in Drive: they would disappear from your products and WhatsApp catalog. Removing a photo here moves it to your Drive trash.
    </div>}
    {store?.connected && can('product.write') && <p style={{ margin: '8px 0 0' }}><button type="button" className="ghost small" onClick={disconnect}>Disconnect Google Drive</button></p>}
    {err && <div className="err">{err}</div>}
  </div>);
}
