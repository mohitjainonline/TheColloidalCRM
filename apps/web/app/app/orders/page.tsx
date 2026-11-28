'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { api, can, errText, uuid } from '../../../lib/api';
import { Empty, Field, Modal, ORDER_STATUS, PageHead, Status, day, money, useToast, useWorkspace } from '../../ui';

type OrderRow = { id: string; order_no: string; business_name: string; status: string; total: string; order_date: string };
type Line = { productId: string; qty: string };
const NEXT: Record<string, [string, string]> = { confirmed: ['processing', 'Start packing'], processing: ['dispatched', 'Mark as sent'], dispatched: ['delivered', 'Mark as delivered'], delivered: ['completed', 'Complete'] };

export default function Orders() {
  const toast = useToast(); const { refresh, has, ws } = useWorkspace();
  const [rows, setRows] = useState<OrderRow[] | null>(null);
  const [customers, setCustomers] = useState<{ id: string; business_name: string }[]>([]);
  const [products, setProducts] = useState<{ id: string; name: string; sku: string; base_price: string; available: string; track_stock: boolean }[]>([]);
  const [creating, setCreating] = useState(false);
  const [customerId, setCustomerId] = useState('');
  const [lines, setLines] = useState<Line[]>([{ productId: '', qty: '1' }]);
  const [view, setView] = useState<any | null>(null);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const load = useCallback(() => api('/v1/orders?limit=50').then((r) => setRows(r.data)).catch((e) => { setRows([]); toast(errText(e), true); }), [toast]);
  useEffect(() => { void load(); }, [load]);

  async function openNew() {
    setErr(''); setCustomerId(''); setLines([{ productId: '', qty: '1' }]); setCreating(true);
    const [c, p] = await Promise.all([api('/v1/customers?limit=100').catch(() => ({ data: [] })), api('/v1/products?limit=100&active=true').catch(() => ({ data: [] }))]);
    setCustomers(c.data); setProducts(p.data);
  }
  async function create(e: FormEvent) {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      // prices and tax are never sent: the server works them out (customer prices, GST, stock, credit)
      const o = await api('/v1/orders', { body: { customerId, lines: lines.filter((l) => l.productId).map((l) => ({ productId: l.productId, qty: Number(l.qty) })) }, headers: { 'Idempotency-Key': uuid() } });
      toast(`Order ${o.order_no} created: ${money(o.total)}`); setCreating(false); void load(); void refresh();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  const setLine = (i: number, k: keyof Line, v: string) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const show = async (id: string) => { try { setView(await api(`/v1/orders/${id}`)); } catch (x) { toast(errText(x), true); } };
  async function act(label: string, fn: () => Promise<unknown>) {
    try { await fn(); toast(label); setView(null); void load(); void refresh(); } catch (x) { toast(errText(x), true); }
  }
  const newBtn = can('order.create') ? <button className="primary" onClick={openNew}>+ New order</button> : null;

  return (<>
    <PageHead title="Orders" sub="Orders from your customers. Prices and GST are worked out for you." actions={newBtn} />
    {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 ? (
      <div className="card"><Empty icon="🧾" title="No orders yet" text={ws && (ws.counts?.products ?? 0) === 0 ? 'Add a product and a customer first, then create your first order.' : 'Create an order by choosing a customer and what they want.'} action={(ws?.counts?.products ?? 0) === 0 ? <Link href="/app/products" className="primary" style={{ textDecoration: 'none', padding: '10px 18px', borderRadius: 9 }}>Add a product</Link> : newBtn} /></div>
    ) : (
      <div className="card tablewrap" style={{ padding: 0 }}><table>
        <thead><tr><th>Order</th><th>Customer</th><th>Status</th><th className="num">Total</th><th>Date</th></tr></thead>
        <tbody>{rows.map((o) => <tr key={o.id} className="click" onClick={() => show(o.id)}>
          <td><b>{o.order_no}</b></td><td>{o.business_name}</td><td><Status map={ORDER_STATUS} value={o.status} /></td><td className="num">{money(o.total)}</td><td>{day(o.order_date)}</td></tr>)}</tbody></table></div>
    )}

    {creating && <Modal title="New order" wide onClose={() => setCreating(false)}
      footer={<><button className="ghost" onClick={() => setCreating(false)}>Cancel</button><button className="primary" form="orderform" disabled={busy || !customerId || !lines.some((l) => l.productId)}>{busy ? 'Creating…' : 'Create order'}</button></>}>
      <form id="orderform" onSubmit={create}>
        {customers.length === 0 ? <div className="notice">You have no customers yet. <Link href="/app/customers">Add a customer</Link> first.</div> :
          <Field label="Customer"><select required value={customerId} onChange={(e) => setCustomerId(e.target.value)}><option value="">Choose a customer…</option>{customers.map((c) => <option key={c.id} value={c.id}>{c.business_name}</option>)}</select></Field>}
        <div className="field"><span>Items</span>
          {lines.map((l, i) => { const p = products.find((x) => x.id === l.productId); return (
            <div className="row" key={i} style={{ marginBottom: 8 }}>
              <select style={{ flex: 1, minWidth: 200 }} value={l.productId} onChange={(e) => setLine(i, 'productId', e.target.value)}>
                <option value="">Choose a product…</option>{products.map((x) => <option key={x.id} value={x.id}>{x.name} · {money(x.base_price)}{has('inventory') && x.track_stock ? ` · ${Number(x.available)} in stock` : ''}</option>)}</select>
              <input type="number" min="0.001" step="any" aria-label="Quantity" style={{ width: 100 }} value={l.qty} onChange={(e) => setLine(i, 'qty', e.target.value)} />
              {lines.length > 1 && <button type="button" className="ghost small" onClick={() => setLines(lines.filter((_, j) => j !== i))} aria-label="Remove item">✕</button>}
              {p && has('inventory') && p.track_stock && Number(l.qty) > Number(p.available) && <span className="badge warn">Only {Number(p.available)} in stock</span>}
            </div>); })}
          <button type="button" className="ghost small" onClick={() => setLines([...lines, { productId: '', qty: '1' }])}>+ Add another item</button>
          {products.length === 0 && <div className="notice" style={{ marginTop: 10 }}>You have no products yet. <Link href="/app/products">Add a product</Link> first.</div>}
        </div>
        <p className="muted">The total, discounts and GST are calculated when you create the order.</p>
        {err && <div className="err">{err}</div>}
      </form>
    </Modal>}

    {view && <Modal title={`Order ${view.order_no}`} wide onClose={() => setView(null)}
      footer={<>
        {can('order.cancel') && !['cancelled', 'completed', 'delivered', 'dispatched'].includes(view.status) && <button className="danger" onClick={() => { const reason = prompt('Why is this order being cancelled?'); if (reason && reason.trim().length >= 3) void act('Order cancelled', () => api(`/v1/orders/${view.id}/cancel`, { body: { reason: reason.trim() } })); }}>Cancel order</button>}
        {can('order.approve') && view.status === 'pending_approval' && <button className="primary" onClick={() => act('Order approved', () => api(`/v1/orders/${view.id}/approve`, { method: 'POST', body: {} }))}>Approve</button>}
        {can('order.update') && NEXT[view.status] && <button className="ghost" onClick={() => act(NEXT[view.status]![1], () => api(`/v1/orders/${view.id}/status`, { body: { status: NEXT[view.status]![0] } }))}>{NEXT[view.status]![1]}</button>}
        {can('invoice.write') && !['cancelled', 'pending_approval'].includes(view.status) && <button className="primary" onClick={() => act('Invoice created', () => api(`/v1/orders/${view.id}/invoice`, { body: {} }))}>Create invoice</button>}
      </>}>
      <p><Status map={ORDER_STATUS} value={view.status} /> <span className="muted">· {day(view.order_date)}</span></p>
      <div className="tablewrap"><table><thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Price</th><th className="num">GST</th><th className="num">Amount</th></tr></thead>
        <tbody>{view.lines.map((l: any) => <tr key={l.id}><td>{l.name_snapshot}</td><td className="num">{Number(l.qty)}</td><td className="num">{money(l.unit_price)}</td><td className="num">{Number(l.tax_rate)}%</td><td className="num">{money(l.line_total)}</td></tr>)}</tbody></table></div>
      <p style={{ textAlign: 'right', fontSize: '1.15rem' }}><b>Total {money(view.total)}</b> <span className="muted">(GST included)</span></p>
      {view.status === 'pending_approval' && <div className="notice warn">This order is above your approval limit. Someone with approval rights needs to approve it.</div>}
    </Modal>}
  </>);
}
