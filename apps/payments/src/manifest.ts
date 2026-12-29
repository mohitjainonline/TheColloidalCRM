import { defineManifest } from '@crm/app-sdk';

/** Online payments: free UPI collection to the workspace's own UPI ID (UTR checked by the merchant), and Razorpay payment links; payments are recorded by the Inventory app. */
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
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // the Razorpay keys come from core's vault; invoices and payments are the Inventory app's
  permissions: ['core:customers_read', 'core:workspace_read', 'core:payment_connections_read', 'core:pay_links', 'core:notify', 'inventory:read', 'inventory:record_payment', 'whatsapp:send'],
  // core forwards Razorpay's webhook (it keeps the public address) to this operation
  // …and the public UPI payment page (core checks the signed link, then asks for this workspace's request)
  provides: [{ name: 'webhook', scope: 'payments:webhook', write: true }, { name: 'checkout', scope: 'payments:checkout', write: false }, { name: 'submit_utr', scope: 'payments:submit_utr', write: true }, { name: 'chat_utr', scope: 'payments:chat_utr', write: true }, { name: 'pay_link', scope: 'payments:pay_link', write: true }, { name: 'setup', scope: 'payments:setup' }],
  events: { emits: [], consumes: [] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Payments', path: '/', icon: '💳' }, { label: 'UPI settings', path: '/upi/settings', icon: '⚙️' }] },
  needsConnection: 'razorpay',
  guide: { setupSteps: [
    'Free UPI: open Online payments → UPI settings and add your merchant UPI ID (money goes straight to you, no fee).',
    'On an unpaid invoice (Invoices & payments) press "UPI request" and send the link or QR to the customer (WhatsApp button included).',
    'When the customer sends the UTR, check your bank statement and press "Approve" on the Payments page; only then is the invoice paid.',
    'Optional, automatic: connect Razorpay (Finish setup: key id, key secret, webhook secret; add the webhook in Razorpay) and use "Payment link".'
  ] }
});
