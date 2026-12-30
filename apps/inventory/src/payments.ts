import { HttpError, type Records, type RecordsTx } from '@crm/app-sdk';
import { badRequest, businessDay, id, now, pick } from './common.js';
import { formatScaled, parseScaled } from './money.js';

export interface RecordPaymentInput {
  customerId: string;
  invoiceId?: string | null;
  amount: bigint;                    // paise
  method: 'gateway' | 'manual' | 'upi' | 'bank_transfer' | 'cash' | 'cheque';
  currency: string;
  provider?: string | null;          // e.g. the Razorpay connection id; with providerRef a gateway payment is recorded once
  providerRef?: string | null;
  recordedBy?: string | null;
  paidAt?: Date | null;
  /** manual entry: refuse a fully paid or void target. gateway: the money really arrived, so keep it as unallocated credit. */
  strict: boolean;
  timezone: string;
}
export interface RecordPaymentResult { duplicate: boolean; paymentId?: string; allocations: { invoiceId: string; invoiceNo: string; amount: string }[]; unallocated: string }

/**
 * The only place that turns money into allocations and ledger entries (manual receipts and verified gateway events).
 * Safe under retries and concurrency: invoices are locked first, a provider payment is recorded once (unique provider_ref),
 * one allocation per (payment, invoice), amount_paid can never exceed the total, one ledger row per payment.
 */
export async function recordPayment(t: RecordsTx, p: RecordPaymentInput): Promise<RecordPaymentResult> {
  const db = t.rec;
  if (p.amount <= 0n) throw badRequest('Amount must be greater than zero');

  // 1) lock the target invoice(s) first (lock order: invoices, then payment rows)
  type Inv = { id: string; invoice_no: string; order_id: string | null; total: string; amount_paid: string; credited?: string | null; status: string };
  let targets: Inv[];
  if (p.invoiceId) {
    const inv = (await db.find('invoices', { id: p.invoiceId, customer_id: p.customerId, type: 'invoice' }, { forUpdate: true }))[0] as Inv | undefined;
    if (!inv) throw badRequest('Invoice not found for this customer');
    const payable = inv.status === 'issued' || inv.status === 'partially_paid';
    if (!payable && p.strict) throw new HttpError(409, 'invoice_not_payable', `Invoice ${inv.invoice_no} is ${inv.status}`);
    targets = payable ? [inv] : [];
  } else {
    targets = await db.find('invoices', { customer_id: p.customerId, type: 'invoice', status: { in: ['issued', 'partially_paid'] } },
      { orderBy: [['due_date', 'asc'], ['issue_date', 'asc'], ['invoice_no', 'asc'], ['id', 'asc']], forUpdate: true }) as unknown as Inv[];
  }

  // 2) a gateway payment seen before is a no-op
  if (p.providerRef && (await db.count('payments', { provider: p.provider ?? null, provider_ref: p.providerRef })))
    return { duplicate: true, allocations: [], unallocated: '0.00' };
  const paymentId = id(); const paidAt = p.paidAt ?? now();
  await db.insert('payments', { id: paymentId, customer_id: p.customerId, invoice_id: p.invoiceId ?? null, method: p.method, amount: formatScaled(p.amount, 2), currency: p.currency,
    status: 'captured', provider: p.provider ?? null, provider_ref: p.providerRef ?? null, recorded_by: p.recordedBy ?? null, paid_at: paidAt, created_at: now() });

  let remaining = p.amount;
  const allocations: RecordPaymentResult['allocations'] = [];
  for (const inv of targets) {
    if (remaining <= 0n) break;
    // a credit note (N16) lowers what is due on its invoice
    const total = parseScaled(inv.total, 2) - parseScaled(inv.credited ?? '0', 2), paid = parseScaled(inv.amount_paid, 2);
    const due = total - paid;
    if (due <= 0n) continue;
    const take = remaining < due ? remaining : due;
    const newPaid = paid + take;
    await db.insert('payment_allocations', { id: id(), payment_id: paymentId, invoice_id: inv.id, amount: formatScaled(take, 2), created_at: now() });
    await db.update('invoices', { id: inv.id }, { amount_paid: formatScaled(newPaid, 2), status: newPaid === total ? 'paid' : 'partially_paid' });   // never above the total (take <= due)
    if (inv.order_id) await db.update('orders', { id: inv.order_id }, { payment_status: newPaid === total ? 'paid' : 'partial' });
    allocations.push({ invoiceId: inv.id, invoiceNo: inv.invoice_no, amount: formatScaled(take, 2) });
    remaining -= take;
  }
  // ledger: the whole receipt reduces what the customer owes (an unallocated part is an advance)
  await db.insert('ledger_entries', { id: id(), customer_id: p.customerId, entry_type: 'payment', debit: '0.00', credit: formatScaled(p.amount, 2), ref_type: 'payment', ref_id: paymentId,
    entry_date: businessDay(p.timezone, paidAt), narration: `Payment (${p.method})${p.providerRef ? ' ' + p.providerRef : ''}`, created_at: now() });
  await t.publish('payment.received', { paymentId, customerId: p.customerId, amount: formatScaled(p.amount, 2), allocations: allocations.length });
  return { duplicate: false, paymentId, allocations, unallocated: formatScaled(remaining, 2) };
}

export async function ledger(rec: Records, customerId: string, limit = 200) {
  return (await rec.find('ledger_entries', { customer_id: customerId }, { orderBy: [['entry_date', 'asc'], ['created_at', 'asc'], ['id', 'asc']], limit: Math.min(1000, Math.max(1, limit)) }))
    .map((r) => pick(r, ['id', 'entry_type', 'debit', 'credit', 'ref_type', 'ref_id', 'entry_date', 'narration']));
}

export async function listPayments(rec: Records, q: { customerId?: string; limit: number; offset: number }) {
  return (await rec.find('payments', q.customerId ? { customer_id: q.customerId } : {}, { orderBy: [['paid_at', 'desc'], ['id', 'desc']], limit: q.limit, offset: q.offset }))
    .map((r) => pick(r, ['id', 'customer_id', 'invoice_id', 'method', 'amount', 'currency', 'provider_ref', 'paid_at']));
}
