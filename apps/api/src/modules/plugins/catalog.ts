import type { PoolClient } from 'pg';

/** Built-in apps. Core (always on, not listed here): customers, products, orders, invoices and payments. */
export interface PluginInfo {
  slug: string; name: string; tagline: string; description: string; icon: string;
  adds: string[];                 // what the person will see after adding it
  setup: 'none' | 'connect';      // 'connect' = needs their own account/key before it does anything
  connectKind?: 'ai' | 'whatsapp' | 'payment';
}

export const PLUGINS: PluginInfo[] = [
  { slug: 'inventory', name: 'Inventory', icon: '📦', tagline: 'Know what you have in stock.', setup: 'none',
    description: 'Tracks stock for every product. Orders reserve stock, and you are warned before you sell what you do not have.',
    adds: ['Inventory page to add and remove stock', 'Stock check on every order', 'Stock history for each product'] },
  { slug: 'whatsapp', name: 'WhatsApp Business', icon: '💬', tagline: 'Take orders and chat on WhatsApp.', setup: 'connect', connectKind: 'whatsapp',
    description: 'Customers message your business number; known customers can place orders by chat. Uses your own WhatsApp Business number.',
    adds: ['Chats page', 'Customers can order by sending a message', 'Reply to customers from here'] },
  { slug: 'ai', name: 'AI assistant', icon: '✨', tagline: 'Ask in plain words. Turn messages into orders.', setup: 'connect', connectKind: 'ai',
    description: 'Bring your own AI (OpenAI, Claude, Gemini or Azure). Ask questions like "Sharma ka balance?", or paste a customer message and get an order draft to approve.',
    adds: ['Assistant page', 'Order drafts from customer messages', 'Customer summaries'] },
  { slug: 'payments', name: 'Online payments', icon: '💳', tagline: 'Send payment links. Get paid faster.', setup: 'connect', connectKind: 'payment',
    description: 'Connect your own Razorpay account. Send a payment link for any invoice; payments are recorded automatically once Razorpay confirms them.',
    adds: ['Payment link on invoices', 'Automatic payment recording'] },
  { slug: 'webhooks', name: 'Connect other tools', icon: '🔌', tagline: 'Send events to Zapier, Make, n8n or your own server.', setup: 'none',
    description: 'Sends a signed message to any web address whenever an order, invoice or payment happens. This is how you reach Zoho, Google Sheets and more today.',
    adds: ['Webhook endpoints and delivery log'] }
];
export const PLUGIN_SLUGS = PLUGINS.map((p) => p.slug);
export const pluginBySlug = (slug: string) => PLUGINS.find((p) => p.slug === slug);

/**
 * Which apps are on for a workspace. `settings.plugins` is the list. A workspace that predates apps has no list at all and keeps
 * everything on (nothing it uses switches off); new workspaces start with an explicit (usually empty) list.
 */
export function enabledPlugins(settings: unknown): Set<string> {
  const list = (settings as { plugins?: unknown } | null)?.plugins;
  if (!Array.isArray(list)) return new Set(PLUGIN_SLUGS);
  return new Set(list.filter((x): x is string => typeof x === 'string' && PLUGIN_SLUGS.includes(x)));
}
export const parseDefaultPlugins = (v: string | undefined): string[] => {
  const t = (v ?? '').trim();
  if (t === 'all') return [...PLUGIN_SLUGS];
  return t.split(',').map((s) => s.trim()).filter((s) => PLUGIN_SLUGS.includes(s));
};

/** For business rules inside a data transaction: is this app on? (reads the profile mirror in the same database as the data) */
export async function pluginOn(c: PoolClient, tenantId: string, slug: string): Promise<boolean> {
  const r = await c.query<{ settings: unknown }>('SELECT settings FROM tenants WHERE id=$1', [tenantId]);
  return enabledPlugins(r.rows[0]?.settings).has(slug);
}
