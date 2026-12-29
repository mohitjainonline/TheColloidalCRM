import { defineManifest } from '@crm/app-sdk';

/** WhatsApp Business: customers order by chat with their own prices; the team answers from the Chats inbox. */
export const manifest = defineManifest({
  slug: 'whatsapp',
  name: 'WhatsApp Business',
  tagline: 'Take orders and chat on WhatsApp.',
  icon: '💬',
  version: '0.1.0',
  priceMonthlyInr: 499,
  trialDays: 14,
  dependsOn: ['inventory'],
  tablePrefix: 'wa_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // customers, products and prices are core's; the access token comes from core's vault; orders are the Inventory app's
  permissions: ['core:customers_read', 'core:products_read', 'core:pricing_read', 'core:workspace_read', 'core:whatsapp_connections_read', 'core:notify', 'inventory:create_order', 'inventory:read', 'payments:chat_utr', 'payments:pay_link', 'helpdesk:create'],
  // core receives Meta's webhook (one address for the platform) and forwards each workspace's part; its worker asks for retries
  provides: [{ name: 'inbound', scope: 'whatsapp:inbound', write: true }, { name: 'flush', scope: 'whatsapp:flush', write: true }, { name: 'send_text', scope: 'whatsapp:send', write: true }, { name: 'catalog_sync', scope: 'whatsapp:catalog_sync', write: true }, { name: 'lead_thread', scope: 'whatsapp:lead', write: true }, { name: 'lead_send', scope: 'whatsapp:lead', write: true }, { name: 'ticket_thread', scope: 'whatsapp:ticket', write: true }, { name: 'ticket_send', scope: 'whatsapp:ticket', write: true }, { name: 'ticket_templates', scope: 'whatsapp:ticket' },
    // the Marketing app (N5): templates, campaign messages, statuses / replies, AI-drafted templates
    { name: 'mkt_templates', scope: 'whatsapp:marketing' }, { name: 'mkt_send', scope: 'whatsapp:marketing', write: true }, { name: 'mkt_status', scope: 'whatsapp:marketing' }, { name: 'mkt_template_create', scope: 'whatsapp:marketing', write: true }],
  // product changes go to the WhatsApp catalog (when one is set up)
  events: { emits: ['whatsapp.unknown_contact', 'whatsapp.message_in'], consumes: ['product.created', 'product.updated', 'product.deleted'] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'WhatsApp chats', path: '/', icon: '💬' }, { label: 'WhatsApp templates', path: '/templates', icon: '📝' }, { label: 'WhatsApp catalog', path: '/catalog', icon: '🛍️' }] },
  needsConnection: 'whatsapp',
  guide: { setupSteps: [
    'You need a WhatsApp Business number in Meta Business Manager (WhatsApp Manager).',
    'In One: App Store → WhatsApp Business → Finish setup: paste the phone number id, the WhatsApp Business Account id and a permanent (system user) access token.',
    'Save each customer\'s WhatsApp number on the customer (Customers). Only known numbers can order; others get a polite reply and your team is told.',
    'Customers write "menu" to start. Replies from your team go out from the Chats page within the 24-hour window WhatsApp allows.',
    'WhatsApp templates: send the ready-made English + Hindi templates to Meta in one click; once approved, send them to any customer at any time.'
  ] }
});
