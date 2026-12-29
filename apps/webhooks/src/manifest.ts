import { defineManifest } from '@crm/app-sdk';

/** The events a workspace can send to other tools (the same list everywhere: endpoints, the catalogue, the guide). */
export const EVENT_TYPES = ['order.created', 'order.status_changed', 'invoice.created', 'payment.received', 'whatsapp.unknown_contact',
  'customer.created', 'customer.updated', 'customer.deleted', 'product.created', 'product.updated', 'product.deleted'] as const;

/** Connect other tools: signed webhooks to Zapier, Make, n8n or the workspace's own server. */
export const manifest = defineManifest({
  slug: 'webhooks',
  name: 'Connect other tools',
  tagline: 'Send events to Zapier, Make, n8n or your own server.',
  icon: '🔌',
  version: '0.1.0',
  priceMonthlyInr: 199,
  trialDays: 14,
  dependsOn: [],
  tablePrefix: 'wh_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  permissions: ['core:vault'],                    // endpoint signing secrets are sealed by core's vault
  // core's worker asks for due deliveries regularly; core's catalogue asks how many endpoints are on
  provides: [{ name: 'deliver', scope: 'webhooks:deliver', write: true }, { name: 'counts', scope: 'webhooks:read' }],
  events: { emits: [], consumes: [...EVENT_TYPES] },
  guide: { setupSteps: [
    'In Zapier, Make or n8n, create a scenario that starts with a webhook ("Catch hook" / "Custom webhook" / "Webhook" node) and copy its URL.',
    'In One: Connected tools → Add endpoint: paste the URL and choose the events. Copy the signing secret shown once.',
    'Press "Send test" and check that the tool received it; then build the rest of your scenario.'
  ] }
});
