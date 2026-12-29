import { defineManifest } from '@crm/app-sdk';

/**
 * Marketing (N5 + N6 marketing agent, owner 2026-12-14 / 16 / 17): segments of the business's customers (with what
 * they bought, from Inventory) or leads (Leads app), WhatsApp campaigns with approved templates (WhatsApp's rules kept
 * by the WhatsApp app: STOP, offers only to those who wrote) and email campaigns from the business mailbox (Email app,
 * with a one-click unsubscribe and a suppression list), sent at a set pace, big ones approved by the owner / admin,
 * results in orders and won leads. AI drafts with the business's own AI key; India's festival calendar.
 * Who can be reached: only the customers / leads the person sees ("Kya dikhe", N1b).
 */
export const OPS = [
  { name: 'tick', scope: 'marketing:tick', write: true },                 // core's worker, every minute
  { name: 'unsub_page', scope: 'marketing:inbound', write: false },       // core's public unsubscribe page
  { name: 'unsubscribe', scope: 'marketing:inbound', write: true }
];

export const manifest = defineManifest({
  slug: 'marketing',
  name: 'Marketing',
  tagline: 'Campaigns on WhatsApp and email, to the right customers and leads.',
  icon: '📣',
  version: '0.1.0',
  priceMonthlyInr: 299,
  trialDays: 14,
  dependsOn: ['customers'],
  tablePrefix: 'mk_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // customers + groups, products / categories, the team (people and teams for segments), the bell; what customers
  // bought (Inventory), leads (Leads), sending (WhatsApp / Email), AI drafts (the person's own AI key)
  permissions: ['core:customers_read', 'core:products_read', 'core:workspace_read', 'core:team_read', 'core:notify', 'customers:read',
    'inventory:read', 'leads:marketing', 'whatsapp:marketing', 'email:marketing', 'ai:marketing_assist'],
  userPermissions: [
    { key: 'marketing.read', label: 'See segments and campaigns (only customers / leads they see)', roles: ['admin', 'sales_manager'] },
    { key: 'marketing.send', label: 'Make segments and campaigns, and send them', roles: ['admin', 'sales_manager'] },
    { key: 'marketing.manage', label: 'Approve big campaigns, marketing settings', roles: ['admin'] }
  ],
  provides: OPS,
  events: { emits: [], consumes: [] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Marketing', path: '/', icon: '📣' }, { label: 'Festival calendar', path: '/calendar', icon: '🗓️' }] },
  guide: { setupSteps: [
    'Connect where campaigns go out: WhatsApp Business (approved templates) and / or the Email app (your business mailbox).',
    'Marketing → Segments: choose customers or leads and the rules ("no order for 60 days", "bought paint", "stage Interested"); the count shows live.',
    'Marketing → New campaign: segment → WhatsApp template or email → text (write it or ask the AI) → check each person\'s preview → send now or later.',
    'Big campaigns wait for the owner / admin (Marketing → Settings). Results: delivered, read, replies, orders and won leads after the campaign.'
  ] }
});
