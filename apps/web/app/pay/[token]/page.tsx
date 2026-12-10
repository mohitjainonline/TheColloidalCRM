'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';

/**
 * The customer's UPI payment page (free UPI collection). No login: the signed link in the address is the only key, and it
 * opens exactly one payment request. The amount and UPI ID come from the server. "Pay using UPI" opens the installed UPI
 * app; nothing here marks the invoice paid: the customer can send the UTR, and the merchant confirms it.
 */
interface Page {
  businessName: string | null; merchantName: string | null; upiId: string | null; instructions: string | null;
  invoiceNo: string; amount: string; currency: string; reference: string; customerName: string; customerMobile: string | null;
  status: 'pending' | 'utr_submitted' | 'approving' | 'paid' | 'rejected' | 'expired' | 'failed' | 'unavailable';
  expiresAt: string | null; upiUri: string | null; qrSvg: string | null;
}
const inr = (v: string) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(v));
const CSS = `
.pay{min-height:100vh;background:#f4f6f9;color:#14181f;font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:16px}
.pay .box{max-width:440px;margin:0 auto;background:#fff;border-radius:16px;box-shadow:0 1px 3px rgba(0,0,0,.08);padding:20px}
.pay h1{font-size:1.15rem;margin:0}.pay .muted{color:#5b6472;font-size:.92rem}.pay .amt{font-size:2rem;font-weight:700;margin:14px 0 2px}
.pay .row{display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-top:1px solid #eef0f3;font-size:.95rem}.pay .row>span{white-space:nowrap}.pay .row b{text-align:right;word-break:break-word}.pay .nw{white-space:nowrap}
.pay .btn{display:block;width:100%;text-align:center;border:0;border-radius:12px;padding:14px;font-size:1.05rem;font-weight:600;cursor:pointer;text-decoration:none;margin:14px 0 6px}
.pay .primary{background:#2457d6;color:#fff}.pay .ghost{background:#eef2fb;color:#2457d6;padding:8px 12px;font-size:.9rem;margin:0;width:auto;display:inline-block}
.pay .qr{background:#fff;padding:10px;border:1px solid #eef0f3;border-radius:12px;width:220px;margin:12px auto}.pay .qr svg{display:block;width:100%;height:auto}
.pay input{width:100%;box-sizing:border-box;font-size:1.05rem;padding:12px;border:1px solid #cfd5de;border-radius:10px;letter-spacing:1px}
.pay .ok{background:#e7f6ec;color:#17673a;border-radius:10px;padding:12px;margin:12px 0}.pay .warn{background:#fff4e0;color:#8a5300;border-radius:10px;padding:12px;margin:12px 0}
.pay .err{color:#b42318;font-size:.92rem;margin-top:6px}.pay .apps{display:flex;gap:6px;justify-content:center;flex-wrap:wrap;margin:4px 0 0}.pay .apps span{background:#f4f6f9;border-radius:99px;padding:3px 10px;font-size:.8rem;color:#5b6472}
.pay .foot{max-width:440px;margin:12px auto 0;text-align:center;font-size:.8rem;color:#8a93a1}
`;

export default function PayPage({ params }: { params: { token: string } }) {
  const [p, setP] = useState<Page | null>(null);
  const [err, setErr] = useState('');
  const [utr, setUtr] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [mobile, setMobile] = useState(true);
  const load = useCallback(async () => {
    const r = await fetch(`/api/v1/pay/${encodeURIComponent(params.token)}`, { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setErr(j?.error?.message ?? 'This payment link is not valid.'); return; }
    setP(j);
  }, [params.token]);
  useEffect(() => { load(); setMobile(/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)); }, [load]);

  const copy = async (v: string, what: string) => { try { await navigator.clipboard.writeText(v); setNote(`${what} copied`); } catch { setNote(`${what}: ${v}`); } setTimeout(() => setNote(''), 2500); };
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr('');
    const r = await fetch(`/api/v1/pay/${encodeURIComponent(params.token)}/utr`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ utr: utr.replace(/\s/g, '') }) });
    const j = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) { setErr(j?.error?.message ?? 'Could not send. Try again.'); return; }
    setUtr(''); load();
  };

  return (<div className="pay"><style>{CSS}</style>
    <div className="box">
      {!p && !err && <p className="muted">Loading…</p>}
      {!p && err && <><h1>Payment link</h1><div className="warn">{err}</div></>}
      {p && <>
        <h1>{p.businessName ?? 'Payment'}</h1>
        <div className="muted">Invoice {p.invoiceNo}</div>
        <div className="amt">{inr(p.amount)}</div>
        <div className="muted">Amount payable</div>

        {p.status === 'paid' && <div className="ok"><b>Payment received.</b> Thank you! {p.businessName} has confirmed it.</div>}
        {(p.status === 'utr_submitted' || p.status === 'approving') && <div className="ok">Thank you. Your transaction ID was sent; {p.businessName} will confirm the payment after checking their bank account.</div>}
        {p.status === 'expired' && <div className="warn">This payment link has expired or the invoice is already settled. Please ask {p.businessName} for a new link.</div>}
        {p.status === 'unavailable' && <div className="warn">UPI payments are not available for this merchant right now. Please contact them.</div>}
        {p.status === 'rejected' && <div className="warn">{p.businessName} could not find the transaction ID you sent. Please check it in your UPI app and send it again below.</div>}

        {(p.status === 'pending' || p.status === 'rejected') && p.upiUri && <>
          {p.status === 'pending' && <>
            <a className="btn primary" href={p.upiUri}>Pay {inr(p.amount)} using UPI</a>
            <div className="apps"><span>Google Pay</span><span>PhonePe</span><span>Paytm</span><span>BHIM</span><span>any UPI app</span></div>
            {!mobile && <p className="muted" style={{ textAlign: 'center' }}>On a computer? Scan the QR code with your phone's UPI app.</p>}
            {p.qrSvg && <div className="qr" aria-label="UPI QR code" dangerouslySetInnerHTML={{ __html: p.qrSvg }} />}
            {mobile && <p className="muted" style={{ textAlign: 'center', marginTop: 0 }}>Or scan this QR from another phone.</p>}
          </>}
          <div className="row"><span className="muted">UPI ID</span><b>{p.upiId} <button className="btn ghost" onClick={() => copy(p.upiId!, 'UPI ID')}>Copy</button></b></div>
          <div className="row"><span className="muted">Reference</span><b>{p.reference} <button className="btn ghost" onClick={() => copy(p.reference, 'Reference')}>Copy</button></b></div>
        </>}
        <div className="row"><span className="muted">Paying to</span><b>{p.merchantName}</b></div>
        <div className="row"><span className="muted">Customer</span><b>{p.customerName}{p.customerMobile ? <span className="nw"> · {p.customerMobile}</span> : null}</b></div>
        {p.expiresAt && (p.status === 'pending') && <div className="row"><span className="muted">Valid till</span><b>{new Date(p.expiresAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</b></div>}
        {p.instructions && <p className="muted" style={{ whiteSpace: 'pre-wrap' }}>{p.instructions}</p>}
        {note && <div className="ok">{note}</div>}

        {(p.status === 'pending' || p.status === 'rejected') && p.upiUri && <form onSubmit={submit} style={{ marginTop: 16 }}>
          <b>Already paid?</b>
          <p className="muted" style={{ margin: '4px 0 8px' }}>Enter the 12-digit UPI transaction ID (UTR / UPI Ref No.) from your UPI app so {p.businessName} can confirm it.</p>
          <input inputMode="numeric" autoComplete="off" maxLength={14} placeholder="e.g. 412345678901" value={utr} onChange={(e) => setUtr(e.target.value)} required />
          {err && <div className="err">{err}</div>}
          <button className="btn primary" disabled={busy || utr.replace(/\D/g, '').length !== 12}>{busy ? 'Sending…' : 'Send transaction ID'}</button>
        </form>}
      </>}
    </div>
    <div className="foot">The money goes directly to the merchant's UPI account. One by The Colloidal never holds it.</div>
  </div>);
}
