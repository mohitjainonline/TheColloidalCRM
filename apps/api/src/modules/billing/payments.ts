import type { PoolClient } from 'pg';
import { AppError, badRequest } from '@crm/shared';
import { audit } from '../common/helpers.js';
import { formatScaled, parseScaled } from '../pricing/money.js';

export interface RecordPaymentInput {
  customerId: string;
  invoiceId?: string | null;
  amount: bigint;                       // paise
  method: 'gateway' | 'manual' | 'bank_transfer' | 'cash' | 'cheque';
  currency: string;
  providerRef?: string | null;          // gateway payment id (dedupe key)
  connectionId?: string | null;
  recordedBy?: string | null;
  paidAt?: string | null;
  /** manual entry: refuse a fully-paid/void target. gateway: money really arrived, so keep it as unallocated credit instead. */
  strict: boolean;
  actor: { tenantId: string; userId: string | null };
}
export interface RecordPaymentResult {
  duplicate: boolean;
  paymentId?: string;
  allocations: { invoiceId: string; invoiceNo: string; amount: string }[];
  unallocated: string;
}

/**
 * The ONLY place that turns money into allocations + ledger entries. Used by manual receipts and by verified
 * gateway events. Callers must already have established that the money is real (permission+audit, or a verified webhook).
 * Safe under retries/concurrency: unique provider_ref, row locks on invoices, unique (payment, invoice) allocation,
 * CHECK amount_paid <= total, and a ledger row that is unique per payment.
 */
export async function recordPayment(c: PoolClient, p: RecordPaymentInput): Promise<RecordPaymentResult> {
  if (p.amount <= 0n) throw badRequest('Amount must be greater than zero');
  const t = p.actor.tenantId;

  // 1) LOCK the target invoice(s) FIRST. (Inserting the payment first takes a FK share-lock on the invoice; two concurrent
  //    payments would then both wait for each other's lock upgrade => deadlock. Lock order: invoices, then payment rows.)
  type Inv = { id: string; invoice_no: string; order_id: string | null; total: string; amount_paid: string; status: string };
  let targets: Inv[];
  if (p.invoiceId) {
    const r = await c.query<Inv>(
      `SELECT id, invoice_no, order_id, total::text, amount_paid::text, status FROM invoices WHERE id=$1 AND customer_id=$2 AND type='invoice' FOR UPDATE`,
      [p.invoiceId, p.customerId]);
    if (!r.rowCount) throw badRequest('Invoice not found for this customer');
    const inv = r.rows[0]!;
    const payable = inv.status === 'issued' || inv.status === 'partially_paid';
    if (!payable && p.strict) throw new AppError(409, 'invoice_not_payable', `Invoice ${inv.invoice_no} is ${inv.status}`);
    targets = payable ? [inv] : [];
  } else {
    targets = (await c.query<Inv>(
      `SELECT id, invoice_no, order_id, total::text, amount_paid::text, status FROM invoices
        WHERE customer_id=$1 AND type='invoice' AND status IN ('issued','partially_paid')
        ORDER BY due_date NULLS LAST, issue_date, invoice_no, id FOR UPDATE`, [p.customerId])).rows;
  }

  // 2) record the payment (unique provider_ref => a re-delivered gateway payment becomes a no-op)
  const ins = await c.query<{ id: string }>(
    `INSERT INTO payments (tenant_id, customer_id, invoice_id, connection_id, method, amount, currency, status, provider_ref, verified_at, recorded_by, paid_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'captured',$8, now(), $9, COALESCE($10::timestamptz, now()))
     ON CONFLICT (tenant_id, connection_id, provider_ref) WHERE provider_ref IS NOT NULL DO NOTHING RETURNING id`,
    [t, p.customerId, p.invoiceId ?? null, p.connectionId ?? null, p.method, formatScaled(p.amount, 2), p.currency, p.providerRef ?? null, p.recordedBy ?? null, p.paidAt ?? null]);
  if (!ins.rowCount) return { duplicate: true, allocations: [], unallocated: '0.00' };
  const paymentId = ins.rows[0]!.id;

  let remaining = p.amount;
  const allocations: RecordPaymentResult['allocations'] = [];
  for (const inv of targets) {
    if (remaining <= 0n) break;
    const total = parseScaled(inv.total, 2), paid = parseScaled(inv.amount_paid, 2);
    const due = total - paid;
    if (due <= 0n) continue;
    const take = remaining < due ? remaining : due;
    const newPaid = paid + take;
    await c.query('INSERT INTO payment_allocations (tenant_id, payment_id, invoice_id, amount) VALUES ($1,$2,$3,$4)', [t, paymentId, inv.id, formatScaled(take, 2)]);
    await c.query('UPDATE invoices SET amount_paid=$2, status=$3 WHERE id=$1', [inv.id, formatScaled(newPaid, 2), newPaid === total ? 'paid' : 'partially_paid']);
    if (inv.order_id) {
      await c.query(`UPDATE orders SET payment_status=$2 WHERE id=$1`, [inv.order_id, newPaid === total ? 'paid' : 'partial']);
    }
    allocations.push({ invoiceId: inv.id, invoiceNo: inv.invoice_no, amount: formatScaled(take, 2) });
    remaining -= take;
  }

  // ledger: the whole receipt reduces what the customer owes (unallocated part = advance/credit)
  await c.query(
    `INSERT INTO ledger_entries (tenant_id, customer_id, entry_type, credit, ref_type, ref_id, entry_date, narration)
     VALUES ($1,$2,'payment',$3,'payment',$4,(COALESCE($5::timestamptz, now()) AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$1))::date,$6)`,
    [t, p.customerId, formatScaled(p.amount, 2), paymentId, p.paidAt ?? null, `Payment (${p.method})${p.providerRef ? ' ' + p.providerRef : ''}`]);

  if (p.actor.userId) await audit(c, t, p.actor.userId, 'payment.record', 'payment', paymentId, { amount: formatScaled(p.amount, 2), method: p.method });
  await c.query(`INSERT INTO outbox_events (tenant_id, event_type, entity_id, payload) VALUES ($1,'payment.received',$2,$3)`,
    [t, paymentId, JSON.stringify({ customerId: p.customerId, amount: formatScaled(p.amount, 2), allocations: allocations.length })]);

  return { duplicate: false, paymentId, allocations, unallocated: formatScaled(remaining, 2) };
}
