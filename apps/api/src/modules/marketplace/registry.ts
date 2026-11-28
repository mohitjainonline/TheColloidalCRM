import type { PoolClient } from 'pg';
import type { Pool } from '@crm/db';

/**
 * The app catalogue as core knows it. Each entry will move into its app's own manifest (packages/app-sdk) when the app
 * is extracted into a container (P11-P19); until then core holds it here. The `apps` table is upserted from this list at boot.
 */
export interface AppInfo {
  slug: string; name: string; tagline: string; description: string; icon: string;
  adds: string[];                       // what the person sees after adding it
  dependsOn: string[];                  // must be subscribed first (enforced on subscribe and cancel)
  priceMonthlyInr: number | null;       // null = not decided yet (user decision, tasks.md)
  trialDays: number;
  setup: 'none' | 'connect';            // 'connect' = needs their own account/key before it does anything
  connectKind?: 'ai' | 'whatsapp' | 'payment';
}

export const APPS: readonly AppInfo[] = [
  { slug: 'customers', name: 'Customers', icon: '👥', tagline: 'Everyone you sell to, in one place.', setup: 'none', dependsOn: [], priceMonthlyInr: null, trialDays: 14,
    description: 'Customer list with groups, contacts, addresses, notes and consent records.',
    adds: ['Customers page', 'Customer groups', 'Contacts and addresses'] },
  { slug: 'products', name: 'Products', icon: '🏷️', tagline: 'Your catalogue and your prices.', setup: 'none', dependsOn: [], priceMonthlyInr: null, trialDays: 14,
    description: 'Products with tax rates, price lists and special prices per customer. Every order uses the right price automatically.',
    adds: ['Products page', 'Price lists', 'Customer-specific prices'] },
  { slug: 'inventory', name: 'Inventory', icon: '📦', tagline: 'Know what you have in stock.', setup: 'none', dependsOn: ['products'], priceMonthlyInr: null, trialDays: 14,
    description: 'Tracks stock for every product. Orders reserve stock, and you are warned before you sell what you do not have.',
    adds: ['Inventory page to add and remove stock', 'Stock check on every order', 'Stock history for each product'] },
  { slug: 'orders', name: 'Orders', icon: '🧾', tagline: 'Take and track every order.', setup: 'none', dependsOn: ['customers', 'products'], priceMonthlyInr: null, trialDays: 14,
    description: 'Create orders with the right prices, approve them, and follow each one from placed to delivered.',
    adds: ['Orders page', 'Order numbers and status history', 'Approval for orders over the credit limit'] },
  { slug: 'invoices', name: 'Invoices & ledger', icon: '💰', tagline: 'GST invoices, payments and balances.', setup: 'none', dependsOn: ['orders'], priceMonthlyInr: null, trialDays: 14,
    description: 'Turn orders into GST invoices (PDF), record payments, and see what every customer owes.',
    adds: ['Invoices & payments page', 'GST invoice PDFs', 'Customer ledger and outstanding'] },
  { slug: 'payments', name: 'Online payments', icon: '💳', tagline: 'Send payment links. Get paid faster.', setup: 'connect', connectKind: 'payment', dependsOn: ['invoices'], priceMonthlyInr: null, trialDays: 14,
    description: 'Connect your own Razorpay account. Send a payment link for any invoice; payments are recorded automatically once Razorpay confirms them.',
    adds: ['Payment link on invoices', 'Automatic payment recording'] },
  { slug: 'whatsapp', name: 'WhatsApp Business', icon: '💬', tagline: 'Take orders and chat on WhatsApp.', setup: 'connect', connectKind: 'whatsapp', dependsOn: ['orders'], priceMonthlyInr: null, trialDays: 14,
    description: 'Customers message your business number; known customers can place orders by chat. Uses your own WhatsApp Business number.',
    adds: ['Chats page', 'Customers can order by sending a message', 'Reply to customers from here'] },
  { slug: 'ai', name: 'AI assistant', icon: '✨', tagline: 'Ask in plain words. Turn messages into orders.', setup: 'connect', connectKind: 'ai', dependsOn: [], priceMonthlyInr: null, trialDays: 14,
    description: 'Bring your own AI (OpenAI, Claude, Gemini or Azure). Ask questions like "Sharma ka balance?", or paste a customer message and get an order draft to approve.',
    adds: ['Assistant page', 'Order drafts from customer messages', 'Customer summaries'] },
  { slug: 'webhooks', name: 'Connect other tools', icon: '🔌', tagline: 'Send events to Zapier, Make, n8n or your own server.', setup: 'none', dependsOn: [], priceMonthlyInr: null, trialDays: 14,
    description: 'Sends a signed message to any web address whenever an order, invoice or payment happens. This is how you reach Zoho, Google Sheets and more today.',
    adds: ['Webhook endpoints and delivery log'] }
];

export const APP_SLUGS = APPS.map((a) => a.slug);
export const appBySlug = (slug: string) => APPS.find((a) => a.slug === slug);
/** Apps that list `slug` among their dependencies. */
export const dependentsOf = (slug: string) => APPS.filter((a) => a.dependsOn.includes(slug)).map((a) => a.slug);

/** `DEFAULT_APPS` for new workspaces: '' (the product default: nothing), 'all', or a comma list. Tests use 'all'. */
export const parseDefaultApps = (v: string | undefined): string[] => {
  const t = (v ?? '').trim();
  if (t === 'all') return [...APP_SLUGS];
  return t.split(',').map((s) => s.trim()).filter((s) => APP_SLUGS.includes(s));
};

/** Keeps the `apps` table equal to the registry (names, dependencies, prices). Idempotent; run at boot. */
export async function syncAppCatalog(adminPool: Pool): Promise<void> {
  for (const a of APPS) {
    await adminPool.query(
      `INSERT INTO apps (slug, name, depends_on, price_monthly_inr, trial_days, is_active) VALUES ($1,$2,$3,$4,$5,true)
       ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, depends_on=EXCLUDED.depends_on, price_monthly_inr=EXCLUDED.price_monthly_inr,
         trial_days=EXCLUDED.trial_days, is_active=true, updated_at=now()
       WHERE (apps.name, apps.depends_on, apps.price_monthly_inr, apps.trial_days, apps.is_active) IS DISTINCT FROM
             (EXCLUDED.name, EXCLUDED.depends_on, EXCLUDED.price_monthly_inr, EXCLUDED.trial_days, true)`,
      [a.slug, a.name, a.dependsOn, a.priceMonthlyInr, a.trialDays]);
  }
}

/**
 * For business rules inside a data transaction (e.g. orders reserve stock only with Inventory): is this app on?
 * Reads the profile mirror in the same database as the data, so it works for tenants on their own database too.
 * A workspace whose mirror has no list predates apps and keeps everything on.
 */
export async function appOn(c: PoolClient, tenantId: string, slug: string): Promise<boolean> {
  const r = await c.query<{ settings: unknown }>('SELECT settings FROM tenants WHERE id=$1', [tenantId]);
  const list = (r.rows[0]?.settings as { plugins?: unknown } | null)?.plugins;
  return !Array.isArray(list) || list.includes(slug);
}
