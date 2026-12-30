import { defineManifest } from '@crm/app-sdk';

/** Events that start workflows (other apps' own events; nothing is duplicated here). */
export const CONSUMES = ['whatsapp.message_in', 'channel.message_in', 'lead.created', 'lead.updated', 'lead.won', 'order.created', 'order.status_changed',
  'invoice.created', 'payment.received', 'ticket.created', 'ticket.solved'] as const;

export const OPS = [
  // core's worker every minute: queued runs, waits that are over, schedules, invoices coming due
  { name: 'tick', scope: 'workflow:tick', write: true },
  { name: 'count', scope: 'workflow:read', write: false }
];

/** Workflows / automation (N21): trigger → conditions → steps, using the other apps' own operations and rules. */
export const manifest = defineManifest({
  slug: 'workflow',
  name: 'Workflows',
  tagline: 'When something happens, do the next step by itself.',
  icon: '⚡',
  version: '0.1.0',
  priceMonthlyInr: 199,                                   // placeholder price
  trialDays: 14,
  dependsOn: ['customers'],
  tablePrefix: 'wf_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // every step goes through the app that owns it (WhatsApp 24h rule / STOP / consent, email mailbox, AI key, lead and
  // ticket rules), with the rights of the person who made the workflow
  permissions: ['core:customers_read', 'core:workspace_read', 'core:notify', 'core:vault', 'inventory:read', 'payments:pay_link',
    'whatsapp:send', 'whatsapp:marketing', 'whatsapp:lead', 'email:ticket', 'email:lead', 'ai:workflow_assist', 'leads:create', 'helpdesk:create', 'core:channel_send'],
  userPermissions: [
    { key: 'workflow.manage', label: 'Make, change and switch workflows on / off; see their runs', roles: ['admin'] }
  ],
  provides: OPS,
  events: { emits: [], consumes: [...CONSUMES] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Workflows', path: '/', icon: '⚡' }, { label: 'Recipes', path: '/recipes', icon: '📋' }, { label: 'Runs', path: '/runs', icon: '📜' }] },
  guide: { setupSteps: [
    'Open Workflows → Recipes and add a ready one (e.g. "invoice due in 3 days → payment reminder"), or press "New workflow".',
    'Choose the trigger, add conditions (words, customer group, lead stage, amount, time) and the steps (WhatsApp, email, AI reply, lead / ticket, bell, webhook, wait).',
    'Press "Try (dry run)" to see what would happen without sending anything; then switch it on. Every run shows in Runs.'
  ] }
});
