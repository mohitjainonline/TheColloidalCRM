import type { Db } from '@crm/app-sdk';
import { addDays } from './common.js';
import { outstanding } from './orders.js';
import { formatScaled, parseScaled } from './money.js';

/** One customer at a glance (the same facts core's AI summary used): balance, overdue, recent orders, top products of 90 days. */
export async function customerSummary(db: Db, customerId: string, openingBalance: string, today: string) {
  const owed = await outstanding(db, customerId, openingBalance);
  const overdue = (await db.query<{ due: string | null }>(
    `SELECT SUM(total - amount_paid)::text AS due FROM inv_invoices
      WHERE customer_id = $1 AND type = 'invoice' AND status IN ('issued', 'partially_paid') AND due_date < $2`, [customerId, today]))[0]?.due ?? '0';
  const recentOrders = await db.query(
    'SELECT id, order_no, status, total, created_at FROM inv_orders WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 10', [customerId]);
  const topProducts90d = await db.query(
    `SELECT l.name_snapshot AS product, SUM(l.qty)::text AS qty FROM inv_order_lines l JOIN inv_orders o ON o.id = l.order_id
      WHERE o.customer_id = $1 AND o.status <> 'cancelled' AND o.created_at >= $2
      GROUP BY l.name_snapshot ORDER BY SUM(l.qty) DESC LIMIT 5`, [customerId, `${addDays(today, -90)}T00:00:00Z`]);
  return { outstanding: formatScaled(owed, 2), overdue: formatScaled(parseScaled(overdue, 2), 2), recentOrders, topProducts90d };
}

/** Invoices with what is still due; 'unpaid' = issued or partly paid; 'overdue' = unpaid and past due (oldest first). */
export async function invoicesFor(db: Db, q: { customerId?: string; status?: string; limit: number; today?: string }) {
  const vals: unknown[] = []; const where = [`type = 'invoice'`];
  if (q.customerId) { vals.push(q.customerId); where.push(`customer_id = $${vals.length}`); }
  if (q.status === 'unpaid' || q.status === 'overdue') where.push(`status IN ('issued', 'partially_paid')`);
  else if (q.status) { vals.push(q.status); where.push(`status = $${vals.length}`); }
  if (q.status === 'overdue') { vals.push(q.today); where.push(`due_date < $${vals.length}`); }
  return db.query(
    `SELECT id, invoice_no, order_id, customer_id, status, issue_date, due_date, total, amount_paid, (total - amount_paid) AS due
       FROM inv_invoices WHERE ${where.join(' AND ')}
      ORDER BY ${q.status === 'overdue' ? 'due_date, invoice_no' : 'issue_date DESC, invoice_no DESC'} LIMIT ${q.limit}`, vals);
}
