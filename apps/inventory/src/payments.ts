import { HttpError, type Db, type Tx } from '@crm/app-sdk';
import { badRequest, businessDay, id, now } from './common.js';
import { formatScaled, parseScaled } from './money.js';

export interface RecordPaymentInput {
  customerId: string;
  invoiceId?: string | null;
  amount: bigint;                    // paise
  method: 'gateway' | 'manual' | 'bank_transfer' | 'cash' | 'cheque';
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
export async function recordPayment(t: Tx, p: RecordPaymentInput): Promise<RecordPaymentResult> {
  const db = t.db;
  if (p.amount <= 0n) throw badRequest('Amount must be greater than zero');

  // 1) lock the target invoice(s) first (lock order: invoices, then payment rows)
  type Inv = { id: string; invoice_no: string; order_id: string | null; total: string; amount_paid: string; status: string };
  let targets: Inv[];
  if (p.invoiceId) {
    const inv = (await db.query<Inv>(`SELECT id, invoice_no, order_id, total::text, amount_paid::text, status FROM inv_invoices WHERE id = $1 AND customer_id = $2 AND type = 'invoice' FOR UPDATE`,
      [p.invoiceId, p.customerId]))[0];
    if (!inv) throw badRequest('Invoice not found for this customer');
    const payable = inv.status === 'issued' || inv.status === 'partially_paid';
    if (!payable && p.strict) throw new HttpError(409, 'invoice_not_payable', `Invoice ${inv.invoice_no} is ${inv.status}`);
    targets = payable ? [inv] : [];
  } else {
    targets = await db.query<Inv>(
      `SELECT id, invoice_no, order_id, total::text, amount_paid::text, status FROM inv_invoices
        WHERE customer_id = $1 AND type = 'invoice' AND status IN ('issued', 'partially_paid')
        ORDER BY due_date, issue_date, invoice_no, id FOR UPDATE`, [p.customerId]);
  }

  // 2) a gateway payment seen before is a no-op
  if (p.providerRef && (await db.query('SELECT 1 AS x FROM inv_payments WHERE provider = $1 AND provider_ref = $2', [p.provider ?? null, p.providerRef])).length)
    return { duplicate: true, allocations: [], unallocated: '0.00' };
  const paymentId = id(); const paidAt = p.paidAt ?? now();
  await db.execute(
    `INSERT INTO inv_payments (id, customer_id, invoice_id, method, amount, currency, status, provider, provider_ref, recorded_by, paid_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,'captured',$7,$8,$9,$10,$11)`,
    [paymentId, p.customerId, p.invoiceId ?? null, p.method, formatScaled(p.amount, 2), p.currency, p.provider ?? null, p.providerRef ?? null, p.recordedBy ?? null, paidAt, now()]);

  let remaining = p.amount;
  const allocations: RecordPaymentResult['allocations'] = [];
  for (const inv of targets) {
    if (remaining <= 0n) break;
    const total = parseScaled(inv.total, 2), paid = parseScaled(inv.amount_paid, 2);
    const due = total - paid;
    if (due <= 0n) continue;
    const take = remaining < due ? remaining : due;
    const newPaid = paid + take;
    await db.execute('INSERT INTO inv_payment_allocations (id, payment_id, invoice_id, amount, created_at) VALUES ($1,$2,$3,$4,$5)', [id(), paymentId, inv.id, formatScaled(take, 2), now()]);
    await db.execute('UPDATE inv_invoices SET amount_paid = $2, status = $3 WHERE id = $1', [inv.id, formatScaled(newPaid, 2), newPaid === total ? 'paid' : 'partially_paid']);
    if (inv.order_id) await db.execute('UPDATE inv_orders SET payment_status = $2 WHERE id = $1', [inv.order_id, newPaid === total ? 'paid' : 'partial']);
    allocations.push({ invoiceId: inv.id, invoiceNo: inv.invoice_no, amount: formatScaled(take, 2) });
    remaining -= take;
  }
  // ledger: the whole receipt reduces what the customer owes (an unallocated part is an advance)
  await db.execute(
    `INSERT INTO inv_ledger_entries (id, customer_id, entry_type, debit, credit, ref_type, ref_id, entry_date, narration, created_at)
     VALUES ($1,$2,'payment',0,$3,'payment',$4,$5,$6,$7)`,
    [id(), p.customerId, formatScaled(p.amount, 2), paymentId, businessDay(p.timezone, paidAt), `Payment (${p.method})${p.providerRef ? ' ' + p.providerRef : ''}`, now()]);
  await t.publish('payment.received', { paymentId, customerId: p.customerId, amount: formatScaled(p.amount, 2), allocations: allocations.length });
  return { duplicate: false, paymentId, allocations, unallocated: formatScaled(remaining, 2) };
}

export async function ledger(db: Db, customerId: string, limit = 200) {
  return db.query(`SELECT id, entry_type, debit, credit, ref_type, ref_id, entry_date, narration FROM inv_ledger_entries WHERE customer_id = $1
     ORDER BY entry_date, created_at, id LIMIT ${Math.min(1000, Math.max(1, limit))}`, [customerId]);
}

export async function listPayments(db: Db, q: { customerId?: string; limit: number; offset: number }) {
  const vals: unknown[] = []; let where = '';
  if (q.customerId) { vals.push(q.customerId); where = 'WHERE customer_id = $1'; }
  return db.query(`SELECT id, customer_id, invoice_id, method, amount, currency, provider_ref, paid_at FROM inv_payments ${where} ORDER BY paid_at DESC, id DESC LIMIT ${q.limit} OFFSET ${q.offset}`, vals);
}
