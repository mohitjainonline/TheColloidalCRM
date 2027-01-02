import { defineManifest } from '@crm/app-sdk';

/**
 * Leads (N4, owner 2026-12-14 / 16): new enquiries from every source in one place, the business's own pipeline,
 * assignment rules (product / source / city / own field → team, round-robin or least-loaded), follow-ups with
 * escalation up the reporting line, dynamic forms (the business's own fields + a public web form), and the Lead
 * Sources page (webhook, CSV, public form, WhatsApp unknown numbers, email, IndiaMART, Facebook / Instagram lead ads).
 * Won → a customer in the Customers app. Who sees which lead: "Kya dikhe" → Leads (own / team / chain / all, N1b).
 */
export const OPS = [{ name: 'setup', scope: 'leads:setup' }, 
  // core's public endpoints hand these over (webhook URL, public form, Meta lead ads); the worker ticks every minute
  { name: 'hook', scope: 'leads:inbound', write: true },
  { name: 'form_page', scope: 'leads:inbound', write: false },
  { name: 'form_submit', scope: 'leads:inbound', write: true },
  { name: 'facebook_lead', scope: 'leads:inbound', write: true },
  { name: 'tick', scope: 'leads:tick', write: true },
  // the call provider's status callback for a call started from the lead's page (core's public URL)
  { name: 'call_status', scope: 'leads:inbound', write: true },
  // other apps: a lead from a mail thread (Email app), counts for the home page
  { name: 'from_email', scope: 'leads:create', write: true },
  // the Workflow app (N21): read a lead, make one, change its stage / owner (the workflow maker's rights)
  { name: 'wf_lead', scope: 'leads:create', write: true },
  { name: 'count', scope: 'leads:read', write: false },
  // the Email app: which mails count (the business's rules) and each matching lead email
  { name: 'mail_rules', scope: 'leads:mail', write: false },
  { name: 'mail_in', scope: 'leads:mail', write: true },
  // the Marketing app (N5): leads for segments / results, "campaign sent" on the timeline
  { name: 'mkt_leads', scope: 'leads:marketing', write: false },
  { name: 'mkt_activity', scope: 'leads:marketing', write: true },
  // N12 One Team app: calls from the person's phone on the timeline of the leads they see; a recording link added later
  { name: 'phone_call', scope: 'leads:calls', write: true }
];

export const manifest = defineManifest({
  slug: 'leads',
  name: 'Leads',
  tagline: 'Every enquiry, from every source, followed up.',
  icon: '🎯',
  version: '0.1.0',
  priceMonthlyInr: 299,
  trialDays: 14,
  dependsOn: ['customers'],
  tablePrefix: 'ld_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // sealed secrets (webhook / IndiaMART keys); Won → customer; products asked about; the team for routing and escalation;
  // the bell; AI help with the person's own AI key
  permissions: ['core:vault', 'core:customers_read', 'core:customers_write', 'core:products_read', 'core:workspace_read', 'core:team_read', 'core:facebook_pages', 'core:notify', 'ai:lead_assist', 'whatsapp:lead', 'email:lead'],
  userPermissions: [
    { key: 'leads.read', label: 'See leads (whose: "Kya dikhe" → Leads)', roles: ['admin', 'sales_manager', 'salesperson', 'support', 'read_only'] },
    { key: 'leads.write', label: 'Add and update leads, log calls and follow-ups', roles: ['admin', 'sales_manager', 'salesperson', 'support'] },
    { key: 'leads.assign', label: 'Give leads to people (within their team)', roles: ['admin', 'sales_manager'] },
    { key: 'leads.manage', label: 'Lead sources, assignment rules, stages and forms', roles: ['admin'] },
    { key: 'leads.export', label: 'Download leads (CSV)', roles: ['admin'] }
  ],
  provides: OPS,
  events: { emits: ['lead.created', 'lead.updated', 'lead.won'], consumes: ['whatsapp.unknown_contact'] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'Leads', path: '/', icon: '🎯' }, { label: 'Lead sources', path: '/sources', icon: '🔌' }] },
  guide: { setupSteps: [
    'Open Leads → Lead sources and connect where your enquiries come from: a webhook link (website, Pabbly, Zapier, Make), a CSV file, your own public form, WhatsApp messages from new numbers, IndiaMART (your Pull API key), Facebook / Instagram lead ads.',
    'Leads → Settings: your stages, your own fields (form builder), and the assignment rules (which team gets which product / source, round-robin or least-loaded).',
    'Who sees which lead: Settings → Roles → "Kya dikhe" → Leads (own, team, everyone below them, all).',
    'When a lead buys: press Won → it becomes a customer, ready for orders.'
  ] }
});
