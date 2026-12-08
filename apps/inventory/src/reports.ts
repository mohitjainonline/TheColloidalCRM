import type { Records } from '@crm/app-sdk';
import { addDays, pick } from './common.js';
import { outstanding } from './orders.js';
import { formatScaled, parseScaled } from './money.js';

const unpaid = { type: 'invoice', status: { in: ['issued', 'partially_paid'] } };

/** One customer at a glance (the same facts core's AI summary used): balance, overdue, recent orders, top products of 90 days. */
export async function customerSummary(rec: Records, customerId: string, openingBalance: string, today: string) {
  const owed = await outstanding(rec, customerId, openingBalance);
  const late = { ...unpaid, customer_id: customerId, due_date: { lt: today } };
  const [total, paid] = await Promise.all([rec.sum('invoices', 'total', late), rec.sum('invoices', 'amount_paid', late)]);
  const overdue = parseScaled(total, 2) - parseScaled(paid, 2);
  const recentOrders = (await rec.find('orders', { customer_id: customerId }, { orderBy: [['created_at', 'desc'], ['id', 'desc']], limit: 10 }))
    .map((o) => pick(o, ['id', 'order_no', 'status', 'total', 'created_at']));
  // top products of the last 90 days (orders that were not cancelled), by quantity
  const recent = await rec.find('orders', { customer_id: customerId, status: { ne: 'cancelled' }, created_at: { gte: new Date(`${addDays(today, -90)}T00:00:00Z`) } });
  const byName = new Map<string, bigint>();
  if (recent.length) for (const l of await rec.find('order_lines', { order_id: { in: recent.map((o) => o.id) } }))
    byName.set(l.name_snapshot as string, (byName.get(l.name_snapshot as string) ?? 0n) + parseScaled(String(l.qty), 3));
  const topProducts90d = [...byName].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0].localeCompare(b[0]))).slice(0, 5)
    .map(([product, q]) => ({ product, qty: formatScaled(q, 3) }));
  return { outstanding: formatScaled(owed, 2), overdue: formatScaled(overdue, 2), recentOrders, topProducts90d };
}

/** Invoices with what is still due; 'unpaid' = issued or partly paid; 'overdue' = unpaid and past due (oldest first). */
export async function invoicesFor(rec: Records, q: { customerId?: string; status?: string; limit: number; today?: string }) {
  const where: Record<string, unknown> = { type: 'invoice', ...(q.customerId ? { customer_id: q.customerId } : {}) };
  if (q.status === 'unpaid' || q.status === 'overdue') where.status = { in: ['issued', 'partially_paid'] };
  else if (q.status) where.status = q.status;
  if (q.status === 'overdue') where.due_date = { lt: q.today ?? '9999-12-31' };
  const order: [string, 'asc' | 'desc'][] = q.status === 'overdue' ? [['due_date', 'asc'], ['invoice_no', 'asc']] : [['issue_date', 'desc'], ['invoice_no', 'desc']];
  return (await rec.find('invoices', where as never, { orderBy: order, limit: q.limit })).map((r) => ({
    ...pick(r, ['id', 'invoice_no', 'order_id', 'customer_id', 'status', 'issue_date', 'due_date', 'total', 'amount_paid']),
    due: formatScaled(parseScaled(String(r.total), 2) - parseScaled(String(r.amount_paid), 2), 2)
  }));
}
