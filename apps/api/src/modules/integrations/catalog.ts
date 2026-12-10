import type { FastifyInstance } from 'fastify';
import { withTenant, type Pool } from '@crm/db';
import { requirePerm } from '../identity/guards.js';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';

interface Item { id: string; category: string; name: string; description: string; status: 'available' | 'planned'; connected: number; note?: string; webhookPath?: string }

const PLANNED: Omit<Item, 'status' | 'connected'>[] = [
  { id: 'zoho_crm', category: 'CRM & Accounting', name: 'Zoho CRM', description: 'Two-way sync of customers and orders.' },
  { id: 'zoho_books', category: 'CRM & Accounting', name: 'Zoho Books', description: 'Push invoices and payments to Zoho Books.' },
  { id: 'tally', category: 'CRM & Accounting', name: 'Tally', description: 'Export vouchers to Tally.' },
  { id: 'google_sheets', category: 'Google', name: 'Google Sheets', description: 'Append orders and payments to a sheet.' },
  { id: 'google_calendar', category: 'Google', name: 'Google Calendar', description: 'Follow-up reminders on your calendar.' },
  { id: 'gmail', category: 'Google', name: 'Gmail', description: 'Send invoices and statements from your own mailbox.' },
  { id: 'shiprocket', category: 'Logistics', name: 'Shiprocket', description: 'Create shipments and track deliveries.' },
  { id: 'sms', category: 'Messaging', name: 'SMS', description: 'Transactional SMS through your own provider.' },
  { id: 'email_smtp', category: 'Messaging', name: 'Email (SMTP)', description: 'Send email through your own SMTP server.' }
];

/** One place that lists every integration, its state for this tenant, and where to set it up. */
export async function catalogRoutes(app: FastifyInstance, d: AppOpDeps & { pool: Pool }): Promise<void> {
  const { pool } = d;
  app.get('/v1/integrations/catalog', { preHandler: requirePerm('integration.manage') }, async (req) => {
    const counts = await withTenant(pool, req.user.tid, async (c) => {
      const conn = (await c.query<{ kind: string; provider: string; n: number }>(
        `SELECT kind, provider, count(*)::int AS n FROM connections WHERE status <> 'disconnected' GROUP BY kind, provider`)).rows;
      const stores = Number((await c.query(`SELECT count(*) FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected'`)).rows[0].count);
      return { conn, stores };
    });
    const n = (kind: string, provider?: string) => counts.conn.filter((r) => r.kind === kind && (!provider || r.provider === provider)).reduce((a, r) => a + r.n, 0);
    const n0 = counts.stores;
    // active webhook endpoints: the Webhooks app's (0 when the workspace does not have it, or it does not answer)
    const hooks = (await d.gate.has(req.user.tid, 'webhooks')) ? await callAppOp<{ endpoints: number }>(d, 'webhooks', 'counts', req.user.tid, {}).then((r) => r.endpoints, () => 0) : 0;
    const items: Item[] = [
      { id: 'database', category: 'Data', name: 'Your database (Postgres)', description: 'Keep your business data (customers, orders, stock, invoices, payments) in your own PostgreSQL database.', status: 'available', connected: n0 },
      { id: 'ai', category: 'AI', name: 'Your AI (OpenAI, Claude, Gemini, Azure)', description: 'Bring your own key. Powers the assistant and order drafting.', status: 'available', connected: n('ai') },
      { id: 'whatsapp', category: 'Messaging', name: 'WhatsApp Business (Meta Cloud API)', description: 'Receive orders and send replies on your own number.', status: 'available', connected: n('whatsapp'), webhookPath: '/api/webhooks/whatsapp' },
      { id: 'razorpay', category: 'Payments', name: 'Razorpay', description: 'Payment links and automatic payment recording.', status: 'available', connected: n('payment', 'razorpay'), webhookPath: '/api/webhooks/payments/{connectionId}' },
      { id: 'cashfree', category: 'Payments', name: 'Cashfree', description: 'Payment links and automatic payment recording.', status: 'available', connected: n('payment', 'cashfree'), webhookPath: '/api/webhooks/payments/{connectionId}' },
      { id: 'payu', category: 'Payments', name: 'PayU', description: 'Payment links and automatic payment recording.', status: 'available', connected: n('payment', 'payu'), webhookPath: '/api/webhooks/payments/{connectionId}' },
      { id: 'webhooks', category: 'Automation', name: 'Webhooks (Zapier, Make, n8n, your own server)', description: 'Send signed events (orders, invoices, payments) to any URL.', status: 'available', connected: hooks },
      ...PLANNED.map((p): Item => ({ ...p, status: 'planned', connected: 0, note: 'Direct connector planned. Today you can reach it through Webhooks with Zapier, Make or n8n.' }))
    ];
    return { data: items };
  });
}
