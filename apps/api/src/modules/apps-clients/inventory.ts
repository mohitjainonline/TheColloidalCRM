import { callAppOp, type AppOpDeps } from './app-op.js';

/**
 * How core's own modules (WhatsApp bot, AI assistant, payment links and the Razorpay webhook, workspace counts) use the
 * Inventory app once orders, invoices and payments live there (stage 13d switches them over). Each call is signed by core
 * for ONE workspace with exactly the scope of the operation, and goes only to a workspace that has the Inventory app.
 */
export interface OrderLineInput { productId: string; qty: number }
export interface OrderRow { id: string; order_no: string; customer_id: string; customer_name: string; status: string; total: string; created_at: string }
/** What core's modules use (tests may pass a fake). */
export type Inventory = Pick<InventoryClient, 'createOrder' | 'changeOrderStatus' | 'recordPayment' | 'outstanding' | 'recentOrders' | 'customerSummary' | 'listInvoices' | 'getInvoice' | 'counts'>;
export class InventoryClient {
  constructor(private d: AppOpDeps) {}

  private op<T>(tenantId: string, name: string, _scope: string, body: unknown, userId?: string): Promise<T> {
    return callAppOp<T>(this.d, 'inventory', name, tenantId, body, userId);
  }

  /** A channel order (WhatsApp, API): one per (source, externalRef), priced and checked by the app. */
  createOrder(tenantId: string, i: { customerId: string; lines: OrderLineInput[]; source: 'whatsapp' | 'api' | 'crm_sales'; externalRef: string; notes?: string }, userId?: string) {
    return this.op<{ order: Record<string, unknown> & { id: string; order_no: string; status: string; total: string }; replayed: boolean }>(tenantId, 'create_order', 'inventory:create_order', i, userId);
  }
  changeOrderStatus(tenantId: string, i: { orderId: string; to: string; reason?: string }, userId?: string) {
    return this.op<Record<string, unknown>>(tenantId, 'change_order_status', 'inventory:update_order', i, userId);
  }
  /** A verified gateway payment: recorded once per (provider, providerRef), never refused. */
  recordPayment(tenantId: string, i: { customerId: string; invoiceId?: string | null; amount: string; currency?: string; provider: string; providerRef: string; paidAt?: string }) {
    return this.op<{ duplicate: boolean; paymentId?: string; allocations: { invoiceId: string; invoiceNo: string; amount: string }[]; unallocated: string }>(tenantId, 'record_payment', 'inventory:record_payment', i);
  }
  outstanding(tenantId: string, customerId: string) { return this.op<{ customerId: string; outstanding: string }>(tenantId, 'outstanding', 'inventory:read', { customerId }); }
  recentOrders(tenantId: string, q: { customerId?: string; orderNo?: string; limit?: number }) {
    return this.op<{ data: OrderRow[] }>(tenantId, 'recent_orders', 'inventory:read', q).then((r) => r.data);
  }
  customerSummary(tenantId: string, customerId: string) {
    return this.op<{ customerId: string; outstanding: string; overdue: string; recentOrders: unknown[]; topProducts90d: { product: string; qty: string }[] }>(tenantId, 'customer_summary', 'inventory:read', { customerId });
  }
  listInvoices(tenantId: string, q: { customerId?: string; status?: 'issued' | 'partially_paid' | 'paid' | 'void' | 'unpaid' | 'overdue'; limit?: number }) {
    return this.op<{ data: { id: string; invoice_no: string; customer_id: string; status: string; due_date: string; total: string; amount_paid: string; due: string }[] }>(tenantId, 'list_invoices', 'inventory:read', q).then((r) => r.data);
  }
  getInvoice(tenantId: string, invoiceId: string) {
    return this.op<{ invoiceId: string; invoiceNo: string; customerId: string; status: string; total: string; amountPaid: string; due: string; currency: string }>(tenantId, 'get_invoice', 'inventory:read', { invoiceId });
  }
  counts(tenantId: string) { return this.op<{ orders: number; invoices: number }>(tenantId, 'counts', 'inventory:read', {}); }
}
