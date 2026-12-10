import { defineManifest } from '@crm/app-sdk';

/** Online payments: payment links at the workspace's own Razorpay, Cashfree or PayU account; verified payments are recorded by the Inventory app. */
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
  // the gateway keys come from core's vault; invoices and payments are the Inventory app's
  permissions: ['core:customers_read', 'core:workspace_read', 'core:payment_connections_read', 'inventory:read', 'inventory:record_payment'],
  // core forwards the gateway's webhook (it keeps the public address) to this operation
  provides: [{ name: 'webhook', scope: 'payments:webhook', write: true }],
  events: { emits: [], consumes: [] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Payment links', path: '/', icon: '💳' }] },
  needsConnection: 'razorpay',                 // = a payment gateway connection (Razorpay, Cashfree or PayU)
  guide: { setupSteps: [
    'Have an account at Razorpay, Cashfree or PayU (Test / sandbox mode is fine to try). Make API keys there.',
    'In One: App Store → Online payments → Finish setup. Choose the gateway, paste its keys and save. Copy the webhook address shown there.',
    'In your gateway\'s dashboard, add a webhook with that address (the setup screen says which events). Cashfree needs each customer\'s mobile number.',
    'Open an unpaid invoice (Invoices & payments) and press "Payment link". The payment is recorded by itself once the gateway confirms it.'
  ] }
});
