'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { api, can, errText } from '../../../lib/api';
import { Empty, Field, Modal, PageHead, money, useToast, useWorkspace } from '../../ui';
import { isNativeApp, placeCall } from '../../../lib/native';

type Cust = { id: string; code: string; business_name: string; whatsapp_number: string | null; email: string | null; gstin: string | null; credit_limit: string | null; payment_terms_days: number | null };
const blank = { businessName: '', whatsappNumber: '', email: '', gstin: '', creditLimit: '', paymentTermsDays: '' };

export default function Customers() {
  const toast = useToast(); const { refresh, has } = useWorkspace();
  // "Send template" (WhatsApp templates, P40): opens the WhatsApp app's send dialog for this customer
  const sendTpl = (c: Cust) => has('whatsapp') && can('comms.send') && c.whatsapp_number
    ? <Link href={`/app/x/whatsapp/send/${c.id}`} className="ghost small" style={{ marginLeft: 8, textDecoration: 'none', padding: '2px 8px', borderRadius: 8, border: '1px solid var(--line)' }} title="Send a WhatsApp template" onClick={(e) => e.stopPropagation()}>📝 Template</Link> : null;
  // Email (N7): this customer's mail in the Email app (only what the person may see there)
  const mailLink = (c: Cust) => has('email') && can('email.read')
    ? <Link href={`/app/x/email/customer/${c.id}`} className="ghost small" style={{ marginLeft: 8, textDecoration: 'none', padding: '2px 8px', borderRadius: 8, border: '1px solid var(--line)' }} title="This customer's email" onClick={(e) => e.stopPropagation()}>✉️ Mail</Link> : null;
  // N12: call the customer: in the One Team app the phone dials directly (the call comes on the timeline by itself when
  // call tracking is on); in a browser the tel: link opens the phone's dialer
  const callBtn = (c: Cust) => c.whatsapp_number
    ? <a href={`tel:${c.whatsapp_number}`} className="ghost small" style={{ marginLeft: 8, textDecoration: 'none', padding: '2px 8px', borderRadius: 8, border: '1px solid var(--line)' }} title="Call"
        onClick={(e) => { e.stopPropagation(); if (isNativeApp()) { e.preventDefault(); placeCall(c.whatsapp_number!).catch((x) => toast(errText(x), true)); } }}>📞 Call</a> : null;
  const [rows, setRows] = useState<Cust[] | null>(null);
  const [q, setQ] = useState('');
  const [edit, setEdit] = useState<Cust | 'new' | null>(null);
  const [f, setF] = useState(blank);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const load = useCallback(() => api(`/v1/customers?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}`).then((r) => setRows(r.data)).catch((e) => { setRows([]); toast(errText(e), true); }), [q, toast]);
  useEffect(() => { const t = setTimeout(load, q ? 250 : 0); return () => clearTimeout(t); }, [load, q]);

  const open = (c: Cust | 'new') => {
    setErr(''); setEdit(c);
    setF(c === 'new' ? blank : { businessName: c.business_name, whatsappNumber: c.whatsapp_number ?? '', email: c.email ?? '', gstin: c.gstin ?? '', creditLimit: c.credit_limit ?? '', paymentTermsDays: c.payment_terms_days?.toString() ?? '' });
  };
  async function save(e: FormEvent) {
    e.preventDefault(); setErr(''); setBusy(true);
    const body: Record<string, unknown> = { businessName: f.businessName.trim() };
    if (f.whatsappNumber.trim()) body.whatsappNumber = f.whatsappNumber.trim().startsWith('+') ? f.whatsappNumber.trim() : `+91${f.whatsappNumber.trim().replace(/\D/g, '')}`;
    if (f.email.trim()) body.email = f.email.trim();
    if (f.gstin.trim()) body.gstin = f.gstin.trim().toUpperCase();
    if (f.creditLimit !== '') body.creditLimit = Number(f.creditLimit);
    if (f.paymentTermsDays !== '') body.paymentTermsDays = Number(f.paymentTermsDays);
    try {
      if (edit === 'new') await api('/v1/customers', { body }); else await api(`/v1/customers/${(edit as Cust).id}`, { method: 'PATCH', body });
      toast(edit === 'new' ? 'Customer added' : 'Saved'); setEdit(null); void load(); void refresh();
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  }
  const add = can('customer.write') ? <button className="primary" onClick={() => open('new')}>+ Add customer</button> : null;

  return (<>
    <PageHead title="Customers" sub="The businesses you sell to." actions={add} />
    {rows === null ? <p className="muted">Loading…</p> : rows.length === 0 && !q ? (
      <div className="card"><Empty icon="👥" title="No customers yet" text="Add the businesses you sell to. You can start with just a name; add their WhatsApp number to let them order on WhatsApp. Everything else can wait." action={add} /></div>
    ) : (<>
      <p><input className="search" placeholder="Search by name" value={q} onChange={(e) => setQ(e.target.value)} /></p>
      <div className="card tablewrap" style={{ padding: 0 }}><table>
        <thead><tr><th>Business</th><th>Phone</th><th className="num">Credit limit</th><th>Pays in</th></tr></thead>
        <tbody>{rows.map((c) => <tr key={c.id} className={can('customer.write') ? 'click' : ''} onClick={() => can('customer.write') && open(c)}>
          <td><b>{c.business_name}</b><div className="muted" style={{ fontSize: '.85rem' }}>{c.code}</div></td><td>{c.whatsapp_number ?? '—'}{callBtn(c)}{sendTpl(c)}{mailLink(c)}</td>
          <td className="num">{c.credit_limit ? money(c.credit_limit) : '—'}</td><td>{c.payment_terms_days ? `${c.payment_terms_days} days` : '—'}</td></tr>)}</tbody></table>
        {rows.length === 0 && <p className="muted" style={{ padding: 18 }}>No customer matches “{q}”.</p>}</div>
    </>)}
    {edit && <Modal title={edit === 'new' ? 'Add a customer' : 'Edit customer'} onClose={() => setEdit(null)}
      footer={<>{edit && edit !== 'new' && callBtn(edit)}{edit && edit !== 'new' && sendTpl(edit)}{edit && edit !== 'new' && mailLink(edit)}<button className="ghost" onClick={() => setEdit(null)}>Cancel</button><button className="primary" form="custform" disabled={busy || !f.businessName.trim()}>{busy ? 'Saving…' : 'Save'}</button></>}>
      <form id="custform" onSubmit={save}>
        <Field label="Business name"><input autoFocus required value={f.businessName} onChange={(e) => setF({ ...f, businessName: e.target.value })} /></Field>
        <Field label="Phone / WhatsApp number" hint="Add the number to let them order on WhatsApp later. +91 is added if you leave it out."><input inputMode="tel" value={f.whatsappNumber} onChange={(e) => setF({ ...f, whatsappNumber: e.target.value })} /></Field>
        <div className="row"><div style={{ flex: 1, minWidth: 200 }}><Field label="Email (optional)"><input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field></div>
          <div style={{ flex: 1, minWidth: 200 }}><Field label="GST number (optional)"><input value={f.gstin} onChange={(e) => setF({ ...f, gstin: e.target.value })} /></Field></div></div>
        <div className="row"><div style={{ flex: 1, minWidth: 200 }}><Field label="Credit limit (₹)" hint="The most they can owe you. Leave empty for no limit."><input type="number" min="0" value={f.creditLimit} onChange={(e) => setF({ ...f, creditLimit: e.target.value })} /></Field></div>
          <div style={{ flex: 1, minWidth: 200 }}><Field label="Pays within (days)"><input type="number" min="0" value={f.paymentTermsDays} onChange={(e) => setF({ ...f, paymentTermsDays: e.target.value })} /></Field></div></div>
        {err && <div className="err">{err}</div>}
      </form>
    </Modal>}
  </>);
}
