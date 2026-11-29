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
  priceMonthlyInr: number | null;       // per month, excluding GST. PLACEHOLDERS until the user decides (tasks.md); null = not for sale
  trialDays: number;
  setup: 'none' | 'connect';            // 'connect' = needs their own account/key before it does anything
  connectKind?: 'ai' | 'whatsapp' | 'payment';
  /** 'core': still served by the old routes inside core; 'container': its own container, reached through the gateway (/v1/apps/<slug>/*) */
  runtime: 'core' | 'container';
  /** Developer-only (sample apps): offered only when listed in DEV_APPS, never by DEFAULT_APPS=all. */
  devOnly?: boolean;
  /** Container apps (from their manifest): internal operations they serve, scopes they may call, events they emit / consume. */
  provides?: { name: string; scope: string; write?: boolean }[];
  permissions?: string[];
  emits?: string[];
  consumes?: string[];
  /** Container apps: the UI bundle the app serves (GET /v1/apps/<slug><bundle>) and its menu entries, shown in a sandboxed frame. */
  ui?: { bundle: string; nav: { label: string; path: string; icon: string }[] };
  /** Short setup guide shown in the App Store (filled from GUIDES below; the full guides come in P32). */
  guide: string[];
}

const LIST: Omit<AppInfo, 'guide'>[] = [
  { slug: 'customers', runtime: 'core', name: 'Customers', icon: '👥', tagline: 'Everyone you sell to, in one place.', setup: 'none', dependsOn: [], priceMonthlyInr: 199, trialDays: 14,
    description: 'Customer list with groups, contacts, addresses, notes and consent records.',
    adds: ['Customers page', 'Customer groups', 'Contacts and addresses'] },
  { slug: 'products', runtime: 'core', name: 'Products', icon: '🏷️', tagline: 'Your catalogue and your prices.', setup: 'none', dependsOn: [], priceMonthlyInr: 199, trialDays: 14,
    description: 'Products with tax rates, price lists and special prices per customer. Every order uses the right price automatically.',
    adds: ['Products page', 'Price lists', 'Customer-specific prices'] },
  { slug: 'inventory', runtime: 'core', permissions: ['core:customers_read', 'core:products_read', 'core:pricing_read', 'core:workspace_read'],
    emits: ['order.created', 'order.status_changed', 'invoice.created', 'payment.received'], consumes: ['product.created'],
    // same as apps/inventory/src/manifest.ts (operations for WhatsApp, AI, payments and core)
    provides: [{ name: 'create_order', scope: 'inventory:create_order', write: true }, { name: 'change_order_status', scope: 'inventory:update_order', write: true },
      { name: 'record_payment', scope: 'inventory:record_payment', write: true }, { name: 'outstanding', scope: 'inventory:read' }, { name: 'recent_orders', scope: 'inventory:read' },
      { name: 'customer_summary', scope: 'inventory:read' }, { name: 'list_invoices', scope: 'inventory:read' }, { name: 'get_invoice', scope: 'inventory:read' }, { name: 'counts', scope: 'inventory:read' }],
    name: 'Inventory', icon: '📦', tagline: 'Know what you have in stock.', setup: 'none', dependsOn: ['products'], priceMonthlyInr: 299, trialDays: 14,
    description: 'Tracks stock for every product. Orders reserve stock, and you are warned before you sell what you do not have.',
    adds: ['Inventory page to add and remove stock', 'Stock check on every order', 'Stock history for each product'] },
  { slug: 'orders', runtime: 'core', name: 'Orders', icon: '🧾', tagline: 'Take and track every order.', setup: 'none', dependsOn: ['customers', 'products'], priceMonthlyInr: 299, trialDays: 14,
    description: 'Create orders with the right prices, approve them, and follow each one from placed to delivered.',
    adds: ['Orders page', 'Order numbers and status history', 'Approval for orders over the credit limit'] },
  { slug: 'invoices', runtime: 'core', name: 'Invoices & ledger', icon: '💰', tagline: 'GST invoices, payments and balances.', setup: 'none', dependsOn: ['orders'], priceMonthlyInr: 399, trialDays: 14,
    description: 'Turn orders into GST invoices (PDF), record payments, and see what every customer owes.',
    adds: ['Invoices & payments page', 'GST invoice PDFs', 'Customer ledger and outstanding'] },
  { slug: 'payments', runtime: 'core', name: 'Online payments', icon: '💳', tagline: 'Send payment links. Get paid faster.', setup: 'connect', connectKind: 'payment', dependsOn: ['invoices'], priceMonthlyInr: 199, trialDays: 14,
    description: 'Connect your own Razorpay account. Send a payment link for any invoice; payments are recorded automatically once Razorpay confirms them.',
    adds: ['Payment link on invoices', 'Automatic payment recording'] },
  { slug: 'whatsapp', runtime: 'core', name: 'WhatsApp Business', icon: '💬', tagline: 'Take orders and chat on WhatsApp.', setup: 'connect', connectKind: 'whatsapp', dependsOn: ['orders'], priceMonthlyInr: 499, trialDays: 14,
    description: 'Customers message your business number; known customers can place orders by chat. Uses your own WhatsApp Business number.',
    adds: ['Chats page', 'Customers can order by sending a message', 'Reply to customers from here'] },
  { slug: 'ai', runtime: 'core', name: 'AI assistant', icon: '✨', tagline: 'Ask in plain words. Turn messages into orders.', setup: 'connect', connectKind: 'ai', dependsOn: [], priceMonthlyInr: 299, trialDays: 14,
    description: 'Bring your own AI (OpenAI, Claude, Gemini or Azure). Ask questions like "Sharma ka balance?", or paste a customer message and get an order draft to approve.',
    adds: ['Assistant page', 'Order drafts from customer messages', 'Customer summaries'] },
  { slug: 'webhooks', runtime: 'core', name: 'Connect other tools', icon: '🔌', tagline: 'Send events to Zapier, Make, n8n or your own server.', setup: 'none', dependsOn: [], priceMonthlyInr: 199, trialDays: 14,
    description: 'Sends a signed message to any web address whenever an order, invoice or payment happens. This is how you reach Zoho, Google Sheets and more today.',
    adds: ['Webhook endpoints and delivery log'] },
  { slug: 'hello', runtime: 'container', devOnly: true, name: 'Hello', icon: '👋', tagline: 'Sample app for developers.', setup: 'none', dependsOn: [], priceMonthlyInr: 0, trialDays: 0,
    description: 'The sample app from apps/hello: shows the gateway, the app SDK and events end to end.', adds: ['Greetings'],
    provides: [{ name: 'greet', scope: 'hello:greet', write: true }], emits: ['greeting.created'], consumes: ['greeting.created'],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Hello', path: '/', icon: '👋' }] } },
  // two small apps used by the tests of app-to-app calls, events and the saga (P8)
  { slug: 'demo-stock', runtime: 'container', devOnly: true, name: 'Demo stock', icon: '📦', tagline: 'Test app.', setup: 'none', dependsOn: [], priceMonthlyInr: 0, trialDays: 0,
    description: 'Reserves stock for demo orders.', adds: [],
    provides: [{ name: 'reserve', scope: 'demo-stock:reserve', write: true }, { name: 'release', scope: 'demo-stock:release', write: true }, { name: 'level', scope: 'demo-stock:read' }],
    emits: ['stock.reserved', 'stock.released'], consumes: ['order.cancelled', 'order.created'] },
  { slug: 'demo-orders', runtime: 'container', devOnly: true, name: 'Demo orders', icon: '🧾', tagline: 'Test app.', setup: 'none', dependsOn: ['demo-stock'], priceMonthlyInr: 0, trialDays: 0,
    description: 'Places demo orders with a stock reservation saga.', adds: [],
    permissions: ['demo-stock:reserve', 'demo-stock:release', 'demo-stock:read', 'core:customers_read', 'core:customers_write', 'core:products_read', 'core:pricing_read'], emits: ['order.cancelled'], consumes: ['stock.reserved', 'customer.created', 'customer.updated', 'product.updated'] }
];

const GUIDES: Record<string, string[]> = {
  customers: ['Add your customers one by one, or import a CSV from the Customers page.', 'Put them in groups (for example Retail, Wholesale) to give each group its own prices later.'],
  products: ['Add each product with its price and GST rate.', 'Optional: create price lists for groups of customers, or a special price for one customer.'],
  inventory: ['Enter the opening stock of each product on the Inventory page.', 'From then on every order reserves stock, and you are warned before overselling.'],
  orders: ['Make sure Customers and Products have at least one entry each.', 'Create an order: pick a customer and products; prices are worked out for you.'],
  invoices: ['Fill in your business details and GST number (Settings).', 'Open a confirmed order and create its invoice; record payments as they arrive.'],
  payments: ['Create a Razorpay account (or use your existing one) and get your API keys.', 'Paste the key id, key secret and a webhook secret here, then send payment links from any invoice.'],
  whatsapp: ['You need a WhatsApp Business number in Meta Business Manager.', 'Connect it here with the phone number id and access token; customers can then message you and order.'],
  ai: ['Get an API key from OpenAI, Anthropic, Google or Azure.', 'Paste it here. The provider bills you for AI use directly; we add nothing.'],
  webhooks: ['Add the web address of your Zapier, Make or n8n hook, or your own server.', 'Choose the events to send. Every message is signed so the receiver can check it came from us.'],
  hello: ['Nothing to set up. Open Hello from the menu and say hi.']
};
export const APPS: readonly AppInfo[] = LIST.map((a) => ({ ...a, guide: GUIDES[a.slug] ?? [] }));

export const APP_SLUGS = APPS.map((a) => a.slug);
export const appBySlug = (slug: string) => APPS.find((a) => a.slug === slug);
/** Apps that list `slug` among their dependencies. */
export const dependentsOf = (slug: string) => APPS.filter((a) => a.dependsOn.includes(slug)).map((a) => a.slug);

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** `DEFAULT_APPS` for new workspaces: '' (the product default: nothing), 'all', or a comma list. Tests use 'all'. Never developer apps. */
export const parseDefaultApps = (v: string | undefined): string[] => {
  const offered = APPS.filter((a) => !a.devOnly).map((a) => a.slug);
  return (v ?? '').trim() === 'all' ? offered : list(v).filter((s) => offered.includes(s));
};

/** `DEV_APPS`: developer-only apps this server offers (e.g. 'hello' in tests and local development). */
export const parseDevApps = (v: string | undefined): string[] => list(v).filter((s) => appBySlug(s)?.devOnly);

/** Is the app offered on this server? (all regular apps; developer apps only when enabled) */
export const isOffered = (slug: string, devApps: readonly string[]) => { const a = appBySlug(slug); return !!a && (!a.devOnly || devApps.includes(slug)); };

/** Keeps the `apps` table equal to the registry (names, dependencies, prices). Idempotent; run at boot. */
export async function syncAppCatalog(adminPool: Pool): Promise<void> {
  for (const a of APPS) {   // developer apps get a row too (subscriptions reference it); whether they are offered is decided per server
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
