import { defineManifest } from '@crm/app-sdk';

/** Online payments: payment links at the workspace's own Razorpay account; verified payments are recorded by the Inventory app. */
export const manifest = defineManifest({
  slug: 'payments',
  name: 'Online payments',
  tagline: 'Send payment links. Get paid faster.',
  icon: '💳',
  version: '0.1.0',
  priceMonthlyInr: 199,
  trialDays: 14,
  dependsOn: ['inventory'],
  tablePrefix: 'pay_',
  engines: ['postgres', 'mysql', 'sheets'],
  // the Razorpay keys come from core's vault; invoices and payments are the Inventory app's
  permissions: ['core:customers_read', 'core:workspace_read', 'core:payment_connections_read', 'inventory:read', 'inventory:record_payment'],
  // core forwards Razorpay's webhook (it keeps the public address) to this operation
  provides: [{ name: 'webhook', scope: 'payments:webhook', write: true }],
  events: { emits: [], consumes: [] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Payment links', path: '/', icon: '💳' }] },
  needsConnection: 'razorpay',
  guide: { setupSteps: [
    'Create a Razorpay account (or use yours) and make API keys in Razorpay Dashboard → Account & Settings → API Keys.',
    'In One: App Store → Online payments → Finish setup, paste the key id, the key secret and a webhook secret you choose. Copy the webhook address shown there.',
    'In Razorpay: Account & Settings → Webhooks → Add: paste the address, the same secret, and tick payment_link.paid, payment_link.partially_paid, payment_link.expired, payment_link.cancelled and payment.failed.',
    'Open an unpaid invoice (Invoices & payments) and press "Payment link". The payment is recorded by itself once Razorpay confirms it.'
  ] }
});
