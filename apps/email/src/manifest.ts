import { defineManifest } from '@crm/app-sdk';

/** Email (N7): the business's own mailbox in One — read and send over IMAP / SMTP, AI replies, templates with variables. */
export const manifest = defineManifest({
  slug: 'email',
  name: 'Email',
  tagline: 'Your business mailbox in One, with AI replies.',
  icon: '✉️',
  version: '0.1.0',
  priceMonthlyInr: 199,
  trialDays: 14,
  dependsOn: ['customers'],
  tablePrefix: 'em_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // the mailbox password is sealed by core's vault; customers to link mail to; orders / invoices / pay links for
  // template variables; the AI app writes drafts with the person's own AI key; the bell for new mail
  permissions: ['core:vault', 'core:customers_read', 'core:workspace_read', 'core:notify', 'inventory:read', 'payments:pay_link', 'ai:email_assist', 'leads:create', 'leads:mail', 'helpdesk:create', 'helpdesk:mail'],
  userPermissions: [
    { key: 'email.read', label: 'Read email (whose mail: "Kya dikhe" → Email)', roles: ['admin', 'sales_manager', 'salesperson', 'accounts', 'support', 'read_only'] },
    { key: 'email.send', label: 'Send email and use templates', roles: ['admin', 'sales_manager', 'salesperson', 'accounts', 'support'] },
    { key: 'email.manage', label: 'Connect the mailbox, give mail to people, link mail to customers', roles: ['admin'] }
  ],
  // core's worker asks for new mail and due scheduled mail regularly
  provides: [{ name: 'setup', scope: 'email:setup' }, { name: 'sync', scope: 'email:sync', write: true }, { name: 'lead_threads', scope: 'email:lead', write: true }, { name: 'lead_fill', scope: 'email:lead' }, { name: 'lead_send', scope: 'email:lead', write: true }, { name: 'ticket_threads', scope: 'email:ticket' }, { name: 'ticket_send', scope: 'email:ticket', write: true },
    { name: 'mkt_send', scope: 'email:marketing', write: true }, { name: 'mkt_status', scope: 'email:marketing' }],
  events: { emits: [], consumes: [] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Email', path: '/', icon: '✉️' }, { label: 'Email templates', path: '/templates', icon: '🧩' }] },
  guide: { setupSteps: [
    'Use a business mailbox (sales@yourdomain.com or a separate business Gmail), not a personal one: your team sees the mail of their customers.',
    'Gmail / Google Workspace: turn on 2-Step Verification and make an App password (myaccount.google.com/apppasswords). Other providers: your mailbox password or an app password.',
    'In One: Email → Connect your mailbox: choose the provider, enter the address and the (app) password. One tests reading (IMAP) and sending (SMTP).',
    'Who sees what: Settings → Roles → "Kya dikhe" → Email. The owner sees the whole mailbox; others see the mail of their customers.'
  ] }
});
