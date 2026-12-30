import { defineManifest } from '@crm/app-sdk';

/**
 * Helpdesk (N10, owner 2026-12-16 / autopilot 2026-12-19): the business's OWN customers' complaints and questions as
 * tickets — from WhatsApp (a button in the chat, or a keyword the business chooses), email (a button on a mail thread,
 * or words in the subject / sender), the business's public web form, or by hand after a call. Assignment (category /
 * product → team, round-robin or least busy), SLA (first reply / solved, per category) with escalation up the reporting
 * line, replies on WhatsApp / email / phone from the ticket page, and feedback (CSAT) after a ticket is solved and after
 * an order is delivered; NPS every 3 months when switched on. Who sees which ticket: "Kya dikhe" → Helpdesk (N1b).
 * No customer portal yet (WhatsApp, email and the form are enough to start; owner-decisions.md).
 */
export const OPS = [
  { name: 'setup', scope: 'helpdesk:setup' },
  // core's public form (the business's web form) and the worker's tick (SLA, escalation, NPS)
  { name: 'form_page', scope: 'helpdesk:inbound', write: false },
  { name: 'form_submit', scope: 'helpdesk:inbound', write: true },
  { name: 'tick', scope: 'helpdesk:tick', write: true },
  // other apps: "make a ticket" from a WhatsApp chat / a mail thread (for the person who presses it), the Email app's rules
  { name: 'from_whatsapp', scope: 'helpdesk:create', write: true },
  { name: 'from_email', scope: 'helpdesk:create', write: true },
  { name: 'wf_ticket', scope: 'helpdesk:create', write: true },
  { name: 'mail_rules', scope: 'helpdesk:mail', write: false },
  { name: 'mail_in', scope: 'helpdesk:mail', write: true },
  { name: 'count', scope: 'helpdesk:read', write: false }
];

export const manifest = defineManifest({
  slug: 'helpdesk',
  name: 'Helpdesk',
  tagline: 'Complaints and questions from your customers, solved on time.',
  icon: '🎫',
  version: '0.1.0',
  priceMonthlyInr: 199,
  trialDays: 14,
  dependsOn: ['customers'],
  tablePrefix: 'hd_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // the customer behind a ticket; their orders / invoices (Inventory); the team for routing and escalation; the bell;
  // replies on WhatsApp / email through those apps; AI help with the business's own AI key
  permissions: ['core:customers_read', 'core:workspace_read', 'core:team_read', 'core:notify', 'inventory:read', 'whatsapp:ticket', 'email:ticket', 'ai:helpdesk_assist'],
  userPermissions: [
    { key: 'helpdesk.read', label: 'See tickets (whose: "Kya dikhe" → Helpdesk)', roles: ['admin', 'sales_manager', 'salesperson', 'support', 'accounts', 'read_only'] },
    { key: 'helpdesk.write', label: 'Open, answer and solve tickets', roles: ['admin', 'sales_manager', 'salesperson', 'support', 'accounts'] },
    { key: 'helpdesk.assign', label: 'Give tickets to people (within their team)', roles: ['admin', 'sales_manager'] },
    { key: 'helpdesk.manage', label: 'Categories, SLA, assignment rules, feedback and the web form', roles: ['admin'] }
  ],
  provides: OPS,
  events: { emits: ['ticket.created', 'ticket.updated', 'ticket.solved'], consumes: ['whatsapp.message_in', 'channel.message_in', 'order.status_changed'] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Helpdesk', path: '/', icon: '🎫' }, { label: 'Helpdesk dashboard', path: '/dashboard', icon: '📊' }] },
  guide: { setupSteps: [
    'Helpdesk → Settings: your categories (delivery, quality, billing, return…) with their SLA (first reply and solved within how many hours) and the team that handles each.',
    'Where tickets come from: a "Make ticket" button in WhatsApp chats and on mail threads; optionally a keyword (like "complaint") in WhatsApp messages or words in mail subjects; your public web form; or by hand after a call.',
    'Feedback: after a ticket is solved and after an order is delivered One asks the customer for a rating on WhatsApp (an approved template you choose). A bad rating opens a ticket by itself.',
    'Who sees which ticket: Settings → Roles → "Kya dikhe" → Helpdesk (own, team, everyone below them, all).'
  ] }
});
