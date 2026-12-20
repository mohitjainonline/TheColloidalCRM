'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, errText } from '../../../lib/api';
import { Empty, PageHead, day, money, openProtected, useToast, useWorkspace } from '../../ui';

type AppBill = { slug: string; name: string; icon: string; status: string | null; access: 'full' | 'read_only' | null; trialEndsAt: string | null; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; paid: boolean; priceMonthlyInr: number | null; priceWithGstInr: string | null };
type Invoice = { id: string; number: string; app_slug: string; amount: string; issued_at: string; period_start: string | null; period_end: string | null };
type Coupon = { code: string; percent: number; apps: string[] | null; endsAt: string | null };
type Summary = { enabled: boolean; keyId: string | null; seller: string; apps: AppBill[]; invoices: Invoice[]; coupon: Coupon | null };

declare global { interface Window { Razorpay?: new (o: Record<string, unknown>) => { open(): void } } }
const loadCheckout = () => new Promise<boolean>((ok) => {
  if (window.Razorpay) return ok(true);
  const s = document.createElement('script'); s.src = 'https://checkout.razorpay.com/v1/checkout.js'; s.onload = () => ok(true); s.onerror = () => ok(false); document.body.appendChild(s);
});

function state(a: AppBill): [string, string] {
  if (a.access === 'read_only') return ['Read-only: renew to edit', 'warn'];
  if (a.cancelAtPeriodEnd) return [`Ends ${day(a.currentPeriodEnd)}`, 'warn'];
  if (a.status === 'trial') return [`Free trial until ${day(a.trialEndsAt)}${a.paid ? ' (card added)' : ''}`, 'info'];
  if (a.status === 'grace') return ['Payment failed: we are retrying', 'warn'];
  if (a.status === 'active') return [a.paid ? `Paid, renews ${day(a.currentPeriodEnd)}` : 'On', 'ok'];
  return ['Off', ''];
}

export default function Billing() {
  const toast = useToast(); const { refresh: refreshWs } = useWorkspace();
  const [s, setS] = useState<Summary | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const load = useCallback(async () => { try { setS(await api('/v1/billing')); } catch (x) { toast(errText(x), true); } }, [toast]);
  useEffect(() => { void load(); }, [load]);

  async function pay(a: AppBill) {
    setBusy(a.slug);
    try {
      const c = await api<{ subscriptionId: string; keyId: string; shortUrl: string | null }>(`/v1/billing/apps/${a.slug}/checkout`, { body: {} });
      if (await loadCheckout()) {
        new window.Razorpay!({ key: c.keyId, subscription_id: c.subscriptionId, name: s?.seller, description: `${a.name} app, monthly`,
          handler: () => { toast('Payment received. It may take a minute to show here.'); setTimeout(() => { void load(); void refreshWs(); }, 4000); } }).open();
      } else if (c.shortUrl) window.location.href = c.shortUrl;
      else toast('Could not open the payment window. Check your connection and try again.', true);
    } catch (x) { toast(errText(x), true); } finally { setBusy(null); }
  }

  async function applyCoupon() {
    setBusy('coupon');
    try { const r = await api<Coupon>('/v1/billing/coupon', { body: { code } }); setCode('');
      toast(r.percent === 100 ? `Coupon applied: free${r.endsAt ? ` until ${day(r.endsAt)}` : ''}.` : `Coupon applied: ${r.percent}% off${r.endsAt ? ` until ${day(r.endsAt)}` : ''}.`);
      await load(); void refreshWs();
    } catch (x) { toast(errText(x), true); } finally { setBusy(null); }
  }

  if (!s) return <p className="muted">Loading…</p>;
  const payable = (a: AppBill) => s.enabled && !!a.priceMonthlyInr && !a.cancelAtPeriodEnd && (!a.paid || a.access === 'read_only' || a.status === 'cancelled');
  return (<>
    <PageHead title="Billing" sub="Each app is billed monthly. Prices include 18% GST. Your data stays safe even if a payment fails." />
    {!s.enabled && <div className="notice">Payments are not switched on yet. Your apps are free for now.</div>}
    {s.coupon ? <div className="notice">🎟️ Coupon <b>{s.coupon.code}</b>: {s.coupon.percent === 100 ? 'free' : `${s.coupon.percent}% off`}
      {s.coupon.apps ? ` on ${s.coupon.apps.map((x) => s.apps.find((a) => a.slug === x)?.name ?? x).join(', ')}` : ' on all apps'}
      {s.coupon.endsAt ? ` until ${day(s.coupon.endsAt)}` : ''}. <span className="muted">Coupon laga hai.</span></div>
    : <div className="card" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
      <span>🎟️ Have a coupon code? <span className="muted">(Coupon code hai?)</span></span>
      <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="CODE" maxLength={32} style={{ width: 160, textTransform: 'uppercase' }} />
      <button className="primary small" disabled={code.trim().length < 3 || busy === 'coupon'} onClick={applyCoupon}>{busy === 'coupon' ? 'Applying…' : 'Apply'}</button></div>}
    {s.apps.length === 0 ? <Empty icon="🧾" title="No apps yet" text="Add apps from the Apps page; they appear here with their price." /> :
      <div className="card"><table className="table"><thead><tr><th>App</th><th>Status</th><th className="num">Per month</th><th /></tr></thead><tbody>
        {s.apps.map((a) => { const [label, tone] = state(a); return <tr key={a.slug}>
          <td>{a.icon} {a.name}</td><td><span className={`badge ${tone}`}>{label}</span></td>
          <td className="num">{a.priceWithGstInr ? money(a.priceWithGstInr) : '—'}</td>
          <td className="num">{payable(a) && <button className="primary small" disabled={busy === a.slug} onClick={() => pay(a)}>{busy === a.slug ? 'Opening…' : a.status === 'trial' ? 'Add payment' : 'Pay'}</button>}</td>
        </tr>; })}
      </tbody></table></div>}
    <h2 style={{ marginTop: 24 }}>Invoices</h2>
    {s.invoices.length === 0 ? <p className="muted">No invoices yet. You get a GST invoice for every payment.</p> :
      <div className="card"><table className="table"><thead><tr><th>Number</th><th>App</th><th>Period</th><th className="num">Amount</th><th /></tr></thead><tbody>
        {s.invoices.map((i) => <tr key={i.id}><td>{i.number}</td><td>{s.apps.find((a) => a.slug === i.app_slug)?.name ?? i.app_slug}</td>
          <td>{day(i.period_start)} – {day(i.period_end)}</td><td className="num">{money(i.amount)}</td>
          <td className="num"><button className="ghost small" onClick={() => openProtected(`/v1/billing/invoices/${i.id}/pdf`).catch((x) => toast(errText(x), true))}>PDF</button></td></tr>)}
      </tbody></table></div>}
  </>);
}
