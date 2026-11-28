'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { api, can, errText } from '../../../lib/api';
import { Empty, Field, INVOICE_STATUS, Modal, PageHead, Status, day, money, openProtected, useToast, useWorkspace } from '../../ui';

type Inv = { id: string; invoice_no: string; customer_id: string; business_name: string; status: string; issue_date: string; due_date: string | null; total: string; amount_paid: string; balance: string };
const METHODS: [string, string][] = [['cash', 'Cash'], ['bank_transfer', 'Bank transfer / UPI'], ['cheque', 'Cheque']];

export default function Invoices() {
  const toast = useToast(); const { refresh, has } = useWorkspace();
  const [rows, setRows] = useState<Inv[] | null>(null);
  const [filter, setFilter] = useState<'all' | 'unpaid' | 'paid'>('all');
  const [pay, setPay] = useState<Inv | null>(null);
  const [amount, setAmount] = useState(''); const [method, setMethod] = useState('bank_transfer');
  const [link, setLink] = useState<{ url: string; no: string } | null>(null);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const load = useCallback(() => api('/v1/invoices?limit=100').then((r) => setRows(r.data)).catch((e) => { setRows([]); toast(errText(e), true); }), [toast]);
  useEffect(() => { void load(); }, [load]);

  const shown = (rows ?? []).filter((i) => filter === 'all' ? true : filter === 'paid' ? i.status === 'paid' : ['issued', 'partially_paid'].includes(i.status));
  const overdue = (i: Inv) => !!i.due_date && ['issued', 'partially_paid'].includes(i.status) && new Date(i.due_date) < new Date(new Date().toDateString());
  const unpaidTotal = (rows ?? []).filter((i) => ['issued', 'partially_paid'].includes(i.status)).reduce((s, i) => s + Number(i.balance), 0);

  async function record(e: FormEvent) {
    e.preventDefault(); if (!pay) return; setErr(''); setBusy(true);
    try {
      await api('/v1/payments/manual', { body: { customerId: pay.customer_id, invoiceId: pay.id, amount: Number(amount), method } });
      toast(`Payment of ${money(amount)} recorded`); setPay(null); void load(); void refresh();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  async function makeLink(i: Inv) {
    try { const r = await api(`/v1/invoices/${i.id}/payment-link`, { body: {} }); setLink({ url: r.short_url, no: i.invoice_no }); }
    catch (x) { toast(errText(x), true); }
  }

  return (<>
    <PageHead title="Invoices & payments" sub="Invoices are made from orders. Record payments here as they arrive." />
    {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 ? (
      <div className="card"><Empty icon="💰" title="No invoices yet" text="Open an order and choose “Create invoice”. It becomes a GST invoice you can download and share." action={<Link href="/app/orders" className="primary" style={{ textDecoration: 'none', padding: '10px 18px', borderRadius: 9 }}>Go to orders</Link>} /></div>
    ) : (<>
      <div className="row" style={{ marginBottom: 14 }}>
        {(['all', 'unpaid', 'paid'] as const).map((k) => <button key={k} className={filter === k ? 'primary small' : 'ghost small'} onClick={() => setFilter(k)}>{k === 'all' ? 'All' : k === 'unpaid' ? 'Waiting for payment' : 'Paid'}</button>)}
        <span className="right muted">To collect: <b>{money(unpaidTotal)}</b></span>
      </div>
      <div className="card tablewrap" style={{ padding: 0 }}><table>
        <thead><tr><th>Invoice</th><th>Customer</th><th>Status</th><th className="num">Total</th><th className="num">To pay</th><th>Due</th><th></th></tr></thead>
        <tbody>{shown.map((i) => <tr key={i.id}>
          <td><b>{i.invoice_no}</b><div className="muted" style={{ fontSize: '.85rem' }}>{day(i.issue_date)}</div></td><td>{i.business_name}</td>
          <td><Status map={INVOICE_STATUS} value={i.status} /></td><td className="num">{money(i.total)}</td>
          <td className="num">{['issued', 'partially_paid'].includes(i.status) ? <b>{money(i.balance)}</b> : '—'}</td>
          <td>{overdue(i) ? <span className="badge bad">Overdue · {day(i.due_date)}</span> : day(i.due_date)}</td>
          <td><div className="row" style={{ justifyContent: 'flex-end' }}>
            {can('payment.record') && ['issued', 'partially_paid'].includes(i.status) && <button className="primary small" onClick={() => { setPay(i); setAmount(Number(i.balance).toString()); setMethod('bank_transfer'); setErr(''); }}>Record payment</button>}
            {has('payments') && can('payment.record') && ['issued', 'partially_paid'].includes(i.status) && <button className="ghost small" onClick={() => makeLink(i)}>Payment link</button>}
            <button className="ghost small" onClick={() => openProtected(`/v1/invoices/${i.id}/pdf`).catch((x) => toast(errText(x), true))}>PDF</button></div></td></tr>)}</tbody></table>
        {shown.length === 0 && <p className="muted" style={{ padding: 18 }}>Nothing here.</p>}</div>
    </>)}

    {pay && <Modal title={`Record payment · ${pay.invoice_no}`} onClose={() => setPay(null)}
      footer={<><button className="ghost" onClick={() => setPay(null)}>Cancel</button><button className="primary" form="payform" disabled={busy || !Number(amount)}>{busy ? 'Saving…' : 'Save payment'}</button></>}>
      <form id="payform" onSubmit={record}>
        <p className="muted" style={{ marginTop: 0 }}>{pay.business_name} still owes <b>{money(pay.balance)}</b> on this invoice.</p>
        <Field label="Amount received (₹)" hint="Change it if they paid only part."><input autoFocus required type="number" min="0.01" max={Number(pay.balance)} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field label="How did they pay?"><select value={method} onChange={(e) => setMethod(e.target.value)}>{METHODS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        {err && <div className="err">{err}</div>}
      </form>
    </Modal>}
    {link && <Modal title={`Payment link · ${link.no}`} onClose={() => setLink(null)} footer={<><button className="ghost" onClick={() => { try { void navigator.clipboard.writeText(link.url); toast('Link copied'); } catch { toast('Select the link and copy it', true); } }}>Copy link</button><button className="primary" onClick={() => setLink(null)}>Done</button></>}>
      <p>Send this link to your customer. The payment is recorded here automatically once they pay.</p><p><code style={{ wordBreak: 'break-all' }}>{link.url}</code></p>
    </Modal>}
  </>);
}
