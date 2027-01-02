import type { PoolClient } from 'pg';
import type { Pool } from '@crm/db';

/**
 * The app catalogue as core knows it. Each entry will move into its app's own manifest (packages/app-sdk) when the app
 * is extracted into a container (P11-P19); until then core holds it here. The `apps` table is upserted from this list at boot.
 */
export interface AppInfo {
  slug: string; name: string; tagline: string; description: string; icon: string;
  adds: string[];                       // what the person sees after adding it
  dependsOn: string[];                  // must be subscribed first (enforced on subscribe and cancel)
  priceMonthlyInr: number | null;       // per month, excluding GST. PLACEHOLDERS until the user decides (tasks.md); null = not for sale
  trialDays: number;
  setup: 'none' | 'connect';            // 'connect' = needs their own account/key before it does anything
  connectKind?: 'ai' | 'whatsapp' | 'payment';
  /** 'core': still served by the old routes inside core; 'container': its own container, reached through the gateway (/v1/apps/<slug>/*) */
  runtime: 'core' | 'container';
  /** Store engines the app supports (its manifest's `engines`); default postgres. Google Sheets is offered only where listed. */
  engines?: ('postgres' | 'mysql' | 'sheets' | 'mssql' | 'mongodb')[];
  /** Developer-only (sample apps): offered only when listed in DEV_APPS, never by DEFAULT_APPS=all. */
  devOnly?: boolean;
  /** Container apps (from their manifest): internal operations they serve, scopes they may call, events they emit / consume. */
  provides?: { name: string; scope: string; write?: boolean }[];
  permissions?: string[];
  /** N1: the app's own permissions for people (Settings → Roles shows them under the app's name, for installed apps).
   *  `roles`: system roles that get it by default (custom roles tick it themselves). Same as the app's manifest. */
  userPermissions?: { key: string; label: string; roles?: string[] }[];
  /** N1b: modules whose records follow a person (whose records one sees: own / team / chain / all, per role), with any
   *  module-bound switches. Settings → Roles shows them for installed apps. Later Leads ('leads') and Email ('email'). */
  visibility?: { key: string; label: string; switches?: { key: string; label: string }[] }[];
  emits?: string[];
  consumes?: string[];
  /** Container apps: the UI bundle the app serves (GET /v1/apps/<slug><bundle>) and its menu entries, shown in a sandboxed frame. */
  ui?: { bundle: string; nav: { label: string; path: string; icon: string }[] };
  /** Short setup guide shown in the App Store (filled from GUIDES below; the full guides come in P32). */
  guide: string[];
}

const LIST: Omit<AppInfo, 'guide'>[] = [
  // its own container since N2 step 3 (apps/customers): a workspace with settings.customersIn = 'app' (always together with
  // productsIn = 'app') keeps customers and groups there; the others stay in core's database until moved (step 4).
  // Core keeps the public addresses (/v1/customers, /v1/customer-groups, /internal/core/customers) and forwards.
  { slug: 'customers', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'], permissions: [],
    visibility: [{ key: 'customers', label: 'Customers, and their orders, invoices, payments and chats' }],
    emits: ['customer.created', 'customer.updated', 'customer.deleted'],
    // same as apps/customers/src/manifest.ts OPS (core calls them; people and other apps keep core's addresses)
    provides: [
      ...['list', 'get', 'match', 'count', 'groups'].map((name) => ({ name, scope: 'customers:read' })),
      ...['create', 'update', 'delete', 'group_create', 'group_update'].map((name) => ({ name, scope: 'customers:write', write: true })),
      // N2 step 4: core moves a workspace's customers here (no app holds this scope)
      { name: 'move_fingerprint', scope: 'customers:move' }, { name: 'move_import', scope: 'customers:move', write: true }],
    name: 'Customers', icon: '👥', tagline: 'Everyone you sell to, in one place.', setup: 'none', dependsOn: [], priceMonthlyInr: 199, trialDays: 14,
    description: 'Customer list with groups, contacts, addresses, notes and consent records.',
    adds: ['Customers page', 'Customer groups', 'Contacts and addresses'] },
  // its own container since N2 step 2 (apps/products): a workspace with settings.productsIn = 'app' keeps products there;
  // the others stay in core's database until they are moved (step 4). Core keeps the public addresses and forwards.
  { slug: 'products', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'], permissions: ['core:customers_read', 'core:workspace_read'],
    emits: ['product.created', 'product.updated', 'product.deleted'],
    // same as apps/products/src/manifest.ts OPS (core calls them; people and other apps keep core's addresses)
    provides: [
      ...['list', 'get', 'match', 'count', 'photos', 'photo_file', 'photo_check', 'price_lists', 'price_list_items', 'customer_prices'].map((name) => ({ name, scope: 'products:read' })),
      { name: 'quote', scope: 'products:pricing' },
      ...['create', 'update', 'delete', 'photo_add', 'photo_remove', 'photo_main', 'price_list_create', 'price_list_item_add', 'customer_price_add', 'assign_list'].map((name) => ({ name, scope: 'products:write', write: true })),
      // N2 step 4: core moves a workspace's products here (no app holds this scope)
      { name: 'move_fingerprint', scope: 'products:move' }, { name: 'move_import', scope: 'products:move', write: true }],
    name: 'Products', icon: '🏷️', tagline: 'Your catalogue and your prices.', setup: 'none', dependsOn: [], priceMonthlyInr: 199, trialDays: 14,
    description: 'Products with tax rates, price lists and special prices per customer. Every order uses the right price automatically.',
    adds: ['Products page', 'Price lists', 'Customer-specific prices'] },
  // Orders, GST invoices, payments, ledger and stock: one app in its own container (apps/inventory, stage 13). Replaces the
  // former Orders and Invoices & ledger apps (their subscriptions moved here in migration 015).
  { slug: 'inventory', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'], permissions: ['core:customers_read', 'core:products_read', 'core:pricing_read', 'core:workspace_read'],
    emits: ['order.created', 'order.status_changed', 'invoice.created', 'invoice.credit_note_created', 'invoice.irn_cancelled', 'payment.received'], consumes: ['product.created'],
    userPermissions: [{ key: 'inventory.opening_stock', label: 'Enter opening stock', roles: ['admin', 'inventory_manager'] }],
    // same as apps/inventory/src/manifest.ts (operations for WhatsApp, AI, payments and core)
    provides: [{ name: 'create_order', scope: 'inventory:create_order', write: true }, { name: 'change_order_status', scope: 'inventory:update_order', write: true },
      { name: 'record_payment', scope: 'inventory:record_payment', write: true }, { name: 'outstanding', scope: 'inventory:read' }, { name: 'recent_orders', scope: 'inventory:read' },
      { name: 'customer_summary', scope: 'inventory:read' }, { name: 'list_invoices', scope: 'inventory:read' }, { name: 'get_invoice', scope: 'inventory:read' }, { name: 'counts', scope: 'inventory:read' }, { name: 'customer_stats', scope: 'inventory:read' },
      { name: 'accounts_docs', scope: 'inventory:read' }, { name: 'accounts_totals', scope: 'inventory:read' }],
    name: 'Inventory', icon: '📦', tagline: 'Orders, stock, GST invoices and payments.', setup: 'none', dependsOn: ['customers', 'products'], priceMonthlyInr: 299, trialDays: 14,
    description: 'Take orders with the right prices, turn them into GST invoices (PDF), record payments and see what every customer owes. Optionally track stock, so orders reserve it and you never oversell.',
    adds: ['Orders page with approvals and status', 'Invoices & payments page with GST PDFs', 'Customer ledger and outstanding', 'Stock page (optional stock check on orders)', 'Credit notes; GST e-invoice JSON for the free portal, IRN + QR on the PDF'],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Orders', path: '/orders', icon: '🧾' }, { label: 'Invoices & payments', path: '/invoices', icon: '💰' }, { label: 'Stock', path: '/stock', icon: '📦' }, { label: 'E-invoice', path: '/einvoice', icon: '🧾' }, { label: 'Tally', path: '/tally', icon: '📒' }] } },
  // its own container (apps/payments, P16); the Razorpay keys stay in core's vault and are read through the internal API
  { slug: 'payments', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'], permissions: ['core:customers_read', 'core:workspace_read', 'core:payment_connections_read', 'core:pay_links', 'core:notify', 'inventory:read', 'inventory:record_payment', 'whatsapp:send'],
    provides: [{ name: 'webhook', scope: 'payments:webhook', write: true }, { name: 'checkout', scope: 'payments:checkout', write: false }, { name: 'submit_utr', scope: 'payments:submit_utr', write: true }, { name: 'chat_utr', scope: 'payments:chat_utr', write: true }, { name: 'pay_link', scope: 'payments:pay_link', write: true }, { name: 'setup', scope: 'payments:setup' }],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Payments', path: '/', icon: '💳' }, { label: 'UPI settings', path: '/upi/settings', icon: '⚙️' }] },
    name: 'Online payments', icon: '💳', tagline: 'Send payment links. Get paid faster.', setup: 'connect', connectKind: 'payment', dependsOn: ['inventory'], priceMonthlyInr: 199, trialDays: 14,
    description: 'Collect invoice payments by UPI straight into your own UPI ID (free; you confirm each payment by its UTR), or through your own Razorpay account (recorded automatically).',
    adds: ['UPI request on invoices: pay page, QR, WhatsApp message', 'UTR check with approve / reject and history', 'Payments dashboard', 'Razorpay payment links (optional)'] },
  // its own container (apps/whatsapp, P17); core keeps Meta's one webhook address and the number registry
  { slug: 'whatsapp', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
    permissions: ['core:customers_read', 'core:products_read', 'core:pricing_read', 'core:workspace_read', 'core:whatsapp_connections_read', 'core:notify', 'inventory:create_order', 'inventory:read', 'payments:chat_utr', 'payments:pay_link', 'helpdesk:create'],
    provides: [{ name: 'inbound', scope: 'whatsapp:inbound', write: true }, { name: 'flush', scope: 'whatsapp:flush', write: true }, { name: 'send_text', scope: 'whatsapp:send', write: true }, { name: 'catalog_sync', scope: 'whatsapp:catalog_sync', write: true }, { name: 'lead_thread', scope: 'whatsapp:lead', write: true }, { name: 'lead_send', scope: 'whatsapp:lead', write: true },
      { name: 'ticket_thread', scope: 'whatsapp:ticket', write: true }, { name: 'ticket_send', scope: 'whatsapp:ticket', write: true }, { name: 'ticket_templates', scope: 'whatsapp:ticket' },
      { name: 'mkt_templates', scope: 'whatsapp:marketing' }, { name: 'mkt_send', scope: 'whatsapp:marketing', write: true }, { name: 'mkt_status', scope: 'whatsapp:marketing' }, { name: 'mkt_template_create', scope: 'whatsapp:marketing', write: true }], emits: ['whatsapp.unknown_contact', 'whatsapp.message_in'], consumes: ['product.created', 'product.updated', 'product.deleted'],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'WhatsApp chats', path: '/', icon: '💬' }, { label: 'WhatsApp templates', path: '/templates', icon: '📝' }, { label: 'WhatsApp catalog', path: '/catalog', icon: '🛍️' }] },
    name: 'WhatsApp Business', icon: '💬', tagline: 'Take orders and chat on WhatsApp.', setup: 'connect', connectKind: 'whatsapp', dependsOn: ['inventory'], priceMonthlyInr: 499, trialDays: 14,
    description: 'Customers message your business number; known customers can place orders by chat. Uses your own WhatsApp Business number.',
    adds: ['Chats page', 'Customers can order by sending a message', 'Reply to customers from here', 'Message templates (English + Hindi ready-made): approved by Meta, sent any time'] },
  // its own container (apps/ai, P18); the AI connections (keys) stay in core's vault
  { slug: 'ai', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'], permissions: ['core:customers_read', 'core:products_read', 'core:workspace_read', 'core:ai_connections', 'inventory:read', 'inventory:create_order', 'inventory:update_order'],
    provides: [{ name: 'email_assist', scope: 'ai:email_assist', write: true }, { name: 'lead_assist', scope: 'ai:lead_assist', write: true }, { name: 'marketing_assist', scope: 'ai:marketing_assist', write: true }, { name: 'helpdesk_assist', scope: 'ai:helpdesk_assist', write: true }, { name: 'setup_assist', scope: 'ai:setup_assist', write: true }, { name: 'workflow_assist', scope: 'ai:workflow_assist', write: true }, { name: 'operator_plan', scope: 'ai:operator_plan', write: true }],   // N7 / N4 / N5 / N10: the Email and Leads apps' AI help, for the person who asks
    name: 'AI assistant', icon: '✨', tagline: 'Ask in plain words. Turn messages into orders.', setup: 'connect', connectKind: 'ai', dependsOn: [], priceMonthlyInr: 299, trialDays: 14,
    description: 'Your own AI account: one "Connect with OpenRouter" button (Claude, Gemini, OpenAI), or your own OpenAI / Claude / Gemini / Azure key. Ask questions like "Sharma ka balance?", or paste a customer message and get an order draft to approve.',
    adds: ['Assistant page', 'Order drafts from customer messages', 'Customer summaries'] },
  // its own container (apps/email, N7): the business's own mailbox (IMAP / SMTP; password sealed by core's vault); only an
  // index is kept in the business's store, full mail is read from the mail server when opened
  { slug: 'email', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'], permissions: ['core:vault', 'core:customers_read', 'core:workspace_read', 'core:notify', 'inventory:read', 'payments:pay_link', 'ai:email_assist', 'leads:create', 'leads:mail', 'helpdesk:create', 'helpdesk:mail'],
    provides: [{ name: 'setup', scope: 'email:setup' }, { name: 'sync', scope: 'email:sync', write: true }, { name: 'lead_threads', scope: 'email:lead', write: true }, { name: 'lead_fill', scope: 'email:lead' }, { name: 'lead_send', scope: 'email:lead', write: true }, { name: 'ticket_threads', scope: 'email:ticket' }, { name: 'ticket_send', scope: 'email:ticket', write: true },
      { name: 'mkt_send', scope: 'email:marketing', write: true }, { name: 'mkt_status', scope: 'email:marketing' }],
    userPermissions: [
      { key: 'email.read', label: 'Read email (whose mail: "Kya dikhe" → Email)', roles: ['admin', 'sales_manager', 'salesperson', 'accounts', 'support', 'read_only'] },
      { key: 'email.send', label: 'Send email and use templates', roles: ['admin', 'sales_manager', 'salesperson', 'accounts', 'support'] },
      { key: 'email.manage', label: 'Connect the mailbox, give mail to people, link mail to customers', roles: ['admin'] }],
    visibility: [{ key: 'email', label: 'Email (mail of their customers, and mail given to them)', switches: [
      { key: 'email_unknown', label: 'See mail from unknown senders (not a customer)' }, { key: 'email_private', label: 'See mail marked private' }] }],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Email', path: '/', icon: '✉️' }, { label: 'Email templates', path: '/templates', icon: '🧩' }] },
    name: 'Email', icon: '✉️', tagline: 'Your business mailbox in One, with AI replies.', setup: 'none', dependsOn: ['customers'], priceMonthlyInr: 199, trialDays: 14,
    description: 'Connect your business mailbox (Gmail, Zoho, Outlook, Hostinger, GoDaddy or any IMAP/SMTP) and read, reply and send from One. Mail is linked to your customers; each salesperson sees their customers\' mail, the owner the whole mailbox. AI drafts replies and templates with your own AI key; templates fill in names, invoices and UPI payment links.',
    adds: ['Email inbox: folders, threads, search, attachments', 'Reply, forward, send later, signature', 'Templates with variables ({{customer.name}}, {{pay_link}} …)', 'AI reply drafts, summaries and templates (with the AI assistant)', 'Mail on each customer'] },
  // its own container (apps/leads, N4): leads from every source, pipeline, assignment rules, follow-ups, dynamic forms
  { slug: 'leads', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
    permissions: ['core:vault', 'core:customers_read', 'core:customers_write', 'core:products_read', 'core:workspace_read', 'core:team_read', 'core:facebook_pages', 'core:notify', 'ai:lead_assist', 'whatsapp:lead', 'email:lead'],
    provides: [{ name: 'setup', scope: 'leads:setup' }, { name: 'hook', scope: 'leads:inbound', write: true }, { name: 'form_page', scope: 'leads:inbound' }, { name: 'form_submit', scope: 'leads:inbound', write: true },
      { name: 'facebook_lead', scope: 'leads:inbound', write: true }, { name: 'tick', scope: 'leads:tick', write: true }, { name: 'call_status', scope: 'leads:inbound', write: true }, { name: 'from_email', scope: 'leads:create', write: true }, { name: 'wf_lead', scope: 'leads:create', write: true }, { name: 'count', scope: 'leads:read' },
      { name: 'mail_rules', scope: 'leads:mail' }, { name: 'mail_in', scope: 'leads:mail', write: true }, { name: 'mkt_leads', scope: 'leads:marketing' }, { name: 'mkt_activity', scope: 'leads:marketing', write: true },
      { name: 'phone_call', scope: 'leads:calls', write: true }],   // N12: calls from the One Team app on a lead's timeline (as the person; their scope)
    emits: ['lead.created', 'lead.updated', 'lead.won'], consumes: ['whatsapp.unknown_contact'],
    userPermissions: [
      { key: 'leads.read', label: 'See leads (whose: "Kya dikhe" → Leads)', roles: ['admin', 'sales_manager', 'salesperson', 'support', 'read_only'] },
      { key: 'leads.write', label: 'Add and update leads, log calls and follow-ups', roles: ['admin', 'sales_manager', 'salesperson', 'support'] },
      { key: 'leads.assign', label: 'Give leads to people (within their team)', roles: ['admin', 'sales_manager'] },
      { key: 'leads.manage', label: 'Lead sources, assignment rules, stages and forms', roles: ['admin'] },
      { key: 'leads.export', label: 'Download leads (CSV)', roles: ['admin'] }],
    visibility: [{ key: 'leads', label: 'Leads (their own, their team\'s, everyone below them, or all)', switches: [{ key: 'leads_unassigned', label: 'See leads nobody has yet' }] }],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Leads', path: '/', icon: '🎯' }, { label: 'Lead sources', path: '/sources', icon: '🔌' }] },
    name: 'Leads', icon: '🎯', tagline: 'Every enquiry, from every source, followed up.', setup: 'none', dependsOn: ['customers'], priceMonthlyInr: 299, trialDays: 14,
    description: 'All your enquiries in one place: IndiaMART, Facebook / Instagram lead ads, your website or any tool (webhook link, Pabbly, Zapier), your own web form, CSV files and new WhatsApp numbers. Your own stages and fields, leads given to the right team automatically (round-robin or least busy), follow-up reminders and escalation, and one click from Won to customer. AI summaries, follow-up drafts and scores with your own AI key.',
    adds: ['Leads list and pipeline (kanban)', 'Lead Sources: webhook, CSV, web form, WhatsApp, email, IndiaMART, Facebook / Instagram lead ads', 'Assignment rules by product, source or city', 'Follow-ups, reminders and escalation', 'Your own fields and public forms', 'Won → customer'] },
  // its own container (apps/helpdesk, N10): the business's own customers' tickets (WhatsApp, email, web form, by hand),
  // assignment + SLA with escalation, replies on WhatsApp / email, feedback (CSAT after a ticket / delivery, NPS)
  { slug: 'helpdesk', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
    permissions: ['core:customers_read', 'core:workspace_read', 'core:team_read', 'core:notify', 'inventory:read', 'whatsapp:ticket', 'email:ticket', 'ai:helpdesk_assist'],
    provides: [{ name: 'setup', scope: 'helpdesk:setup' }, { name: 'form_page', scope: 'helpdesk:inbound' }, { name: 'form_submit', scope: 'helpdesk:inbound', write: true }, { name: 'tick', scope: 'helpdesk:tick', write: true },
      { name: 'from_whatsapp', scope: 'helpdesk:create', write: true }, { name: 'from_email', scope: 'helpdesk:create', write: true }, { name: 'wf_ticket', scope: 'helpdesk:create', write: true }, { name: 'mail_rules', scope: 'helpdesk:mail' }, { name: 'mail_in', scope: 'helpdesk:mail', write: true }, { name: 'count', scope: 'helpdesk:read' }],
    emits: ['ticket.created', 'ticket.updated', 'ticket.solved'], consumes: ['whatsapp.message_in', 'channel.message_in', 'order.status_changed'],
    userPermissions: [
      { key: 'helpdesk.read', label: 'See tickets (whose: "Kya dikhe" → Helpdesk)', roles: ['admin', 'sales_manager', 'salesperson', 'support', 'accounts', 'read_only'] },
      { key: 'helpdesk.write', label: 'Open, answer and solve tickets', roles: ['admin', 'sales_manager', 'salesperson', 'support', 'accounts'] },
      { key: 'helpdesk.assign', label: 'Give tickets to people (within their team)', roles: ['admin', 'sales_manager'] },
      { key: 'helpdesk.manage', label: 'Categories, SLA, assignment rules, feedback and the web form', roles: ['admin'] }],
    visibility: [{ key: 'helpdesk', label: 'Helpdesk tickets (their own, their team\'s, everyone below them, or all)', switches: [{ key: 'helpdesk_unassigned', label: 'See tickets nobody has yet' }] }],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Helpdesk', path: '/', icon: '🎫' }, { label: 'Helpdesk dashboard', path: '/dashboard', icon: '📊' }] },
    name: 'Helpdesk', icon: '🎫', tagline: 'Complaints and questions from your customers, solved on time.', setup: 'none', dependsOn: ['customers'], priceMonthlyInr: 199, trialDays: 14,
    description: 'Every complaint or question from your customers as a ticket: from a WhatsApp chat (a button, or a keyword you choose), a mail, your own web form, or by hand after a call. Each category has its time to reply and to solve; late tickets go up to the manager. Reply on WhatsApp or email from the ticket, with AI drafts. After a ticket is solved and after an order is delivered, One asks the customer for a rating on WhatsApp; a bad rating opens a ticket by itself.',
    adds: ['Tickets from WhatsApp, email, your web form or by hand', 'Categories with their own reply / solve time (SLA) and team', 'Assignment rules, escalation to the manager', 'Reply on WhatsApp / email from the ticket, AI drafts', 'Ratings after a ticket and after delivery; NPS', 'Dashboard: open, late, by category / person, ratings'] },
  // its own container (apps/workflow, N21): trigger -> conditions -> steps over the other apps' own events and operations
  { slug: 'workflow', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
    permissions: ['core:customers_read', 'core:workspace_read', 'core:notify', 'core:vault', 'inventory:read', 'payments:pay_link',
      'whatsapp:send', 'whatsapp:marketing', 'whatsapp:lead', 'email:ticket', 'email:lead', 'ai:workflow_assist', 'leads:create', 'helpdesk:create', 'core:channel_send'],
    provides: [{ name: 'tick', scope: 'workflow:tick', write: true }, { name: 'count', scope: 'workflow:read' }],
    emits: [], consumes: ['whatsapp.message_in', 'channel.message_in', 'lead.created', 'lead.updated', 'lead.won', 'order.created', 'order.status_changed', 'invoice.created', 'payment.received', 'ticket.created', 'ticket.solved'],
    userPermissions: [{ key: 'workflow.manage', label: 'Make, change and switch workflows on / off; see their runs', roles: ['admin'] }],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Workflows', path: '/', icon: '⚡' }, { label: 'Recipes', path: '/recipes', icon: '📋' }, { label: 'Runs', path: '/runs', icon: '📜' }] },
    name: 'Workflows', icon: '⚡', tagline: 'When something happens, do the next step by itself.', setup: 'none', dependsOn: ['customers'], priceMonthlyInr: 199, trialDays: 14,
    description: 'Simple automation without code: when a WhatsApp message comes, a lead arrives or changes stage, an order or invoice is made, an invoice comes due, a ticket opens or closes, a payment comes, or at a set time, check your conditions and do the steps: WhatsApp text or template, email, an AI reply, make or move a lead, open a ticket, ring the bell, call a webhook, or wait. Ready recipes in one click; a dry run shows what would happen first.',
    adds: ['Triggers from WhatsApp, Leads, Inventory, Payments, Helpdesk, or a time', 'Conditions: words, customer group, lead stage / source / field, amount, time', 'Steps: WhatsApp, email, AI reply, lead, ticket, bell, webhook, wait', 'Ready recipes: rating after delivery, payment reminder, lead welcome, price list reply', 'Dry run, run log, loop guard, hourly limits, once per customer'] },
  // its own container (apps/fieldsales, N18): distributors' salesmen — beats, attendance, shop check-in with location, orders
  // (Inventory create_order, the customer's own prices) and payments (Inventory record_payment) at the visit, targets, manager view
  { slug: 'fieldsales', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
    permissions: ['core:customers_read', 'core:customers_write', 'core:products_read', 'core:pricing_read', 'core:workspace_read', 'core:team_read', 'core:notify', 'inventory:create_order', 'inventory:record_payment', 'inventory:read'],
    provides: [{ name: 'summary', scope: 'fieldsales:read' }],
    emits: ['visit.checked_in', 'visit.completed'], consumes: [],
    userPermissions: [
      { key: 'fieldsales.use', label: 'Field work: start / end the day, check in at shops, take orders and payments', roles: ['admin', 'sales_manager', 'salesperson'] },
      { key: 'fieldsales.plan', label: 'Plan beats and set targets (for the people they see)', roles: ['admin', 'sales_manager'] },
      { key: 'fieldsales.report', label: 'Manager view: live check-ins, missed visits, attendance, leaderboard, CSV', roles: ['admin', 'sales_manager'] },
      { key: 'fieldsales.manage', label: 'Field sales settings (distance limit, no-order reasons)', roles: ['admin'] }],
    visibility: [{ key: 'fieldsales', label: 'Field sales: visits, beats, attendance and targets (their own, their team\'s, everyone below them, or all)' }],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'My day', path: '/', icon: '🛵' }, { label: 'Beats', path: '/beats', icon: '🗺️' }, { label: 'Field team', path: '/team', icon: '📍' }] },
    name: 'Field sales', icon: '🛵', tagline: 'Beats, shop visits, orders and collections by your salesmen.', setup: 'none', dependsOn: ['customers', 'inventory'], priceMonthlyInr: 299, trialDays: 14,
    description: 'For distributors whose salesmen visit shops. Plan each salesman\'s beats (the shops for each day, in order). On the phone the salesman starts the day, checks in at each shop with the phone\'s location (a check-in far from the shop is flagged), takes the order with that shop\'s own prices, collects cash, UPI or cheque, and checks out with the outcome. Managers see today\'s check-ins with map links, shops not visited yet, attendance, monthly targets and a leaderboard, and download CSV. No paid maps, no app to install.',
    adds: ['Beats: shops per day of the week for each salesman, in order', 'Start / end day with location (attendance)', 'Shop check-in / check-out with distance from the shop', 'Order at the visit with the customer\'s prices; cash / UPI / cheque collection', 'Targets, today\'s achievement, leaderboard', 'Manager view: live check-ins (OpenStreetMap links), missed visits, attendance, CSV'] },
  // its own container (apps/accounts, N3): the books — Indian chart of accounts, auto journals from Inventory's invoices /
  // credit notes / IRN cancels / payments (read only, Inventory's accounts_docs), bills with GST ITC, vendor payments,
  // trial balance / P&L / balance sheet, GSTR-1 / 3B, Tally export, checks. Business-wide (no "Kya dikhe" module).
  { slug: 'accounts', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
    permissions: ['core:workspace_read', 'core:notify', 'inventory:read'],
    provides: [{ name: 'summary', scope: 'accounts:read' }],
    emits: [], consumes: ['invoice.created', 'invoice.credit_note_created', 'invoice.irn_cancelled', 'payment.received'],
    userPermissions: [
      { key: 'accounts.read', label: 'See the books: vouchers, ledgers, reports, GST returns', roles: ['admin', 'accounts'] },
      { key: 'accounts.post', label: 'Post vouchers, bills and expenses; reverse them', roles: ['admin', 'accounts'] },
      { key: 'accounts.pay', label: 'Record payments to vendors', roles: ['admin', 'accounts'] },
      { key: 'accounts.settings', label: 'Chart, opening balances, books start, closing stock, period lock', roles: ['admin'] },
      { key: 'accounts.export', label: 'Download GSTR-1 / 3B, Tally and Excel files (CA: this + See the books)', roles: ['admin', 'accounts'] }],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Accounts', path: '/', icon: '📚' }, { label: 'Bills & expenses', path: '/bills', icon: '🧾' }, { label: 'Reports', path: '/reports', icon: '📊' }, { label: 'GST returns', path: '/gst', icon: '🏛️' }] },
    name: 'Accounts', icon: '📚', tagline: 'Books, GST returns and Tally export — posted from your invoices by themselves.', setup: 'none', dependsOn: [], priceMonthlyInr: 399, trialDays: 14,
    description: 'Your books without typing your sales twice. Every invoice, credit note and payment in Inventory is posted by itself (old ones too, from the date your books start). Enter vendor bills and expenses with GST input credit (eligible, blocked or reverse charge), pay vendors, keep cash and bank books, and pass journals. See the trial balance, profit and loss and balance sheet any day; download GSTR-1 for the free GST offline tool, the GSTR-3B summary and a Tally file for your CA. A Checks screen shows if the books agree with Inventory. Lock a month once it is filed.',
    adds: ['Indian chart of accounts with GST ledgers, opening balances, April–March year', 'Auto journals from Inventory invoices, credit notes, IRN cancels and payments', 'Vendor bills and expenses with GST input credit; vendor payments and ageing', 'Cash book, bank books, journals, reversal-only corrections, period lock', 'Trial balance, P&L, balance sheet, GSTR-1 (JSON + Excel), GSTR-3B summary', 'Tally export, Checks screen, CA access (read + download)'] },
  // its own container (apps/marketing, N5 + N6 marketing agent): segments of customers / leads, WhatsApp and email
  // campaigns (consent kept by the WhatsApp app, unsubscribe here), approval, pace, results; AI with the person's key
  { slug: 'marketing', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
    permissions: ['core:customers_read', 'core:products_read', 'core:workspace_read', 'core:team_read', 'core:notify', 'customers:read', 'inventory:read', 'leads:marketing', 'whatsapp:marketing', 'email:marketing', 'ai:marketing_assist'],
    provides: [{ name: 'tick', scope: 'marketing:tick', write: true }, { name: 'unsub_page', scope: 'marketing:inbound' }, { name: 'unsubscribe', scope: 'marketing:inbound', write: true }],
    userPermissions: [
      { key: 'marketing.read', label: 'See segments and campaigns (only customers / leads they see)', roles: ['admin', 'sales_manager'] },
      { key: 'marketing.send', label: 'Make segments and campaigns, and send them', roles: ['admin', 'sales_manager'] },
      { key: 'marketing.manage', label: 'Approve big campaigns, marketing settings', roles: ['admin'] }],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Marketing', path: '/', icon: '📣' }, { label: 'Festival calendar', path: '/calendar', icon: '🗓️' }] },
    name: 'Marketing', icon: '📣', tagline: 'Campaigns on WhatsApp and email, to the right customers and leads.', setup: 'none', dependsOn: ['customers'], priceMonthlyInr: 299, trialDays: 14,
    description: 'Pick the right people (customers who have not ordered for 60 days, who bought paint, leads that are interested…) and send them a WhatsApp template or an email, now or later. WhatsApp\'s rules and unsubscribes are kept for you; big campaigns wait for the owner\'s OK. See who got it, read it and replied, and the orders and won leads that followed. The AI writes the text in Hindi, English or Hinglish and suggests ideas for coming festivals, with your own AI key.',
    adds: ['Segments of customers (with what they bought) and leads', 'WhatsApp and email campaigns, scheduled and paced', 'Approval for big campaigns, unsubscribe list', 'Results: delivered, read, replies, orders, won leads; A/B', 'AI campaign text, segments from plain words, festival calendar'] },
  // its own container (apps/webhooks, P19): consumes every public event from the bus; secrets sealed by core's vault
  { slug: 'webhooks', runtime: 'container', engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'], permissions: ['core:vault'],
    provides: [{ name: 'deliver', scope: 'webhooks:deliver', write: true }, { name: 'counts', scope: 'webhooks:read' }],
    consumes: ['order.created', 'order.status_changed', 'invoice.created', 'payment.received', 'whatsapp.unknown_contact',
      'customer.created', 'customer.updated', 'customer.deleted', 'product.created', 'product.updated', 'product.deleted'],
    name: 'Connect other tools', icon: '🔌', tagline: 'Send events to Zapier, Make, n8n or your own server.', setup: 'none', dependsOn: [], priceMonthlyInr: 199, trialDays: 14,
    description: 'Sends a signed message to any web address whenever an order, invoice or payment happens. This is how you reach Zoho, Google Sheets and more today.',
    adds: ['Webhook endpoints and delivery log'] },
  { slug: 'hello', runtime: 'container', devOnly: true, engines: ['postgres', 'sheets'], name: 'Hello', icon: '👋', tagline: 'Sample app for developers.', setup: 'none', dependsOn: [], priceMonthlyInr: 0, trialDays: 0,
    description: 'The sample app from apps/hello: shows the gateway, the app SDK and events end to end.', adds: ['Greetings'],
    provides: [{ name: 'greet', scope: 'hello:greet', write: true }], emits: ['greeting.created'], consumes: ['greeting.created'],
    ui: { bundle: '/ui/app.js', nav: [{ label: 'Hello', path: '/', icon: '👋' }] } },
  // two small apps used by the tests of app-to-app calls, events and the saga (P8)
  { slug: 'demo-stock', runtime: 'container', devOnly: true, name: 'Demo stock', icon: '📦', tagline: 'Test app.', setup: 'none', dependsOn: [], priceMonthlyInr: 0, trialDays: 0,
    description: 'Reserves stock for demo orders.', adds: [],
    provides: [{ name: 'reserve', scope: 'demo-stock:reserve', write: true }, { name: 'release', scope: 'demo-stock:release', write: true }, { name: 'level', scope: 'demo-stock:read' }],
    emits: ['stock.reserved', 'stock.released'], consumes: ['order.cancelled', 'order.created'] },
  { slug: 'demo-orders', runtime: 'container', devOnly: true, name: 'Demo orders', icon: '🧾', tagline: 'Test app.', setup: 'none', dependsOn: ['demo-stock'], priceMonthlyInr: 0, trialDays: 0,
    description: 'Places demo orders with a stock reservation saga.', adds: [],
    permissions: ['demo-stock:reserve', 'demo-stock:release', 'demo-stock:read', 'core:customers_read', 'core:customers_write', 'core:products_read', 'core:pricing_read'], emits: ['order.cancelled'], consumes: ['stock.reserved', 'customer.created', 'customer.updated', 'product.updated'] }
];

const GUIDES: Record<string, string[]> = {
  customers: ['Add your customers one by one, or import a CSV from the Customers page.', 'Put them in groups (for example Retail, Wholesale) to give each group its own prices later.'],
  products: ['Add each product with its price and GST rate.', 'Optional: create price lists for groups of customers, or a special price for one customer.'],
  inventory: ['Make sure Customers and Products have at least one entry each, and fill in your business details and GST number (Settings).',
    'Create an order: pick a customer and products; prices and GST are worked out for you. Open it to create the GST invoice, and record payments as they arrive.',
    'Optional: enter the opening stock on the Stock page and turn on "Check stock on orders".'],
  payments: ['Free UPI: open Online payments → UPI settings and add your merchant UPI ID (money goes straight to you, no fee).',
    'On an unpaid invoice (Invoices & payments) press "UPI request" and send the link or QR to the customer (WhatsApp button included).',
    'When the customer sends the UTR, check your bank statement and press "Approve" on the Payments page; only then is the invoice paid.',
    'Optional, automatic: connect Razorpay (Finish setup: key id, key secret, webhook secret; add the webhook in Razorpay) and use "Payment link".'],
  whatsapp: ['You need a WhatsApp Business number in Meta Business Manager (WhatsApp Manager).',
    'In One: App Store → WhatsApp Business → Finish setup: paste the phone number id, the WhatsApp Business Account id and a permanent (system user) access token.',
    'Save each customer\'s WhatsApp number on the customer. Only known numbers can order; others get a polite reply and your team is told.',
    'Customers write "menu" to start. Your team replies from WhatsApp chats within the 24 hours WhatsApp allows after the customer\'s last message.'],
  ai: ['In One: App Store → AI assistant → Finish setup → "Connect with OpenRouter": sign in at OpenRouter and press Allow. Nothing to copy or type.',
    'Add a little credit at openrouter.ai → Credits. OpenRouter bills you directly; we add nothing. (Already have an OpenAI, Claude, Gemini or Azure key? Use "Advanced" instead.)',
    'Optional: add a second provider as "fallback"; it is used only when the first one fails.',
    'Open the Assistant page: ask a question or paste a customer message to get an order draft. Nothing happens until you confirm.'],
  email: ['Use a business mailbox (sales@yourdomain.com or a separate business Gmail), not a personal one: your team sees the mail of their customers.',
    'Gmail / Google Workspace: turn on 2-Step Verification and make an App password (myaccount.google.com/apppasswords). Other providers: the mailbox password or an app password.',
    'In One: Email → Connect your mailbox: choose the provider, enter the address and the (app) password. One tests reading (IMAP) and sending (SMTP), then reads the last 90 days.',
    'Who sees what: Settings → Roles → "Kya dikhe" → Email. The owner sees the whole mailbox; others see the mail of their customers.'],
  fieldsales: ['Field sales → Beats: make a beat for each route, pick the day, the salesman and the shops in visiting order.',
    'Field team → Targets: each salesman\'s order value, visits and new shops for the month.',
    'On the phone the salesman presses Start day (allow location), then Check in at each shop, takes the order or payment, and Checks out.',
    'Who sees whose visits: Settings → Roles → "Kya dikhe" → Field sales.'],
  accounts: ['Accounts → Set up: choose the books start date; invoices, credit notes and payments in Inventory from that day are posted by themselves (old ones too).',
    'Opening balances: each ledger\'s balance on the start date; debit must equal credit (any difference shows as "Opening Difference").',
    'Add vendors and enter their bills or expenses with GST (eligible, blocked 17(5), reverse charge). Pay vendors from cash or bank.',
    'Every month: type the closing stock, look at Checks, download GSTR-1 / GSTR-3B (verify with your CA) and lock the month.'],
  webhooks: ['Add the web address of your Zapier, Make or n8n hook, or your own server.', 'Choose the events to send. Every message is signed so the receiver can check it came from us.'],
  hello: ['Nothing to set up. Open Hello from the menu and say hi.']
};
export const APPS: readonly AppInfo[] = LIST.map((a) => ({ ...a, guide: GUIDES[a.slug] ?? [] }));

export const APP_SLUGS = APPS.map((a) => a.slug);
/** Apps' own permissions a system role gets by default (added to the token at sign-in / refresh). */
export const appRolePermissions = (role: string): string[] => APPS.flatMap((a) => (a.userPermissions ?? []).filter((p) => p.roles?.includes(role)).map((p) => p.key));
export const appBySlug = (slug: string) => APPS.find((a) => a.slug === slug);
/** Apps that list `slug` among their dependencies. */
export const dependentsOf = (slug: string) => APPS.filter((a) => a.dependsOn.includes(slug)).map((a) => a.slug);

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** `DEFAULT_APPS` for new workspaces: '' (the product default: nothing), 'all', or a comma list. Tests use 'all'. Never developer apps. */
export const parseDefaultApps = (v: string | undefined): string[] => {
  const offered = APPS.filter((a) => !a.devOnly).map((a) => a.slug);
  return (v ?? '').trim() === 'all' ? offered : list(v).filter((s) => offered.includes(s));
};

/** `DEV_APPS`: developer-only apps this server offers (e.g. 'hello' in tests and local development). */
export const parseDevApps = (v: string | undefined): string[] => list(v).filter((s) => appBySlug(s)?.devOnly);

/** Is the app offered on this server? (all regular apps; developer apps only when enabled) */
export const isOffered = (slug: string, devApps: readonly string[]) => { const a = appBySlug(slug); return !!a && (!a.devOnly || devApps.includes(slug)); };

/** Keeps the `apps` table equal to the registry (names, dependencies, prices). Idempotent; run at boot. */
export async function syncAppCatalog(adminPool: Pool): Promise<void> {
  for (const a of APPS) {   // developer apps get a row too (subscriptions reference it); whether they are offered is decided per server
    await adminPool.query(
      `INSERT INTO apps (slug, name, depends_on, price_monthly_inr, trial_days, is_active) VALUES ($1,$2,$3,$4,$5,true)
       ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, depends_on=EXCLUDED.depends_on, price_monthly_inr=EXCLUDED.price_monthly_inr,
         trial_days=EXCLUDED.trial_days, is_active=true, updated_at=now()
       WHERE (apps.name, apps.depends_on, apps.price_monthly_inr, apps.trial_days, apps.is_active) IS DISTINCT FROM
             (EXCLUDED.name, EXCLUDED.depends_on, EXCLUDED.price_monthly_inr, EXCLUDED.trial_days, true)`,
      [a.slug, a.name, a.dependsOn, a.priceMonthlyInr, a.trialDays]);
  }
}

/**
 * For business rules inside a data transaction (e.g. orders reserve stock only with Inventory): is this app on?
 * Reads the profile mirror in the same database as the data, so it works for tenants on their own database too.
 * A workspace whose mirror has no list predates apps and keeps everything on.
 */
export async function appOn(c: PoolClient, tenantId: string, slug: string): Promise<boolean> {
  const r = await c.query<{ settings: unknown }>('SELECT settings FROM tenants WHERE id=$1', [tenantId]);
  const list = (r.rows[0]?.settings as { plugins?: unknown } | null)?.plugins;
  return !Array.isArray(list) || list.includes(slug);
}

/** N1b: every visibility module the apps declare (or only those of the given installed apps), in registry order. */
export function visibilityModules(installed?: ReadonlySet<string>): { key: string; label: string; app: string; switches: { key: string; label: string }[] }[] {
  return [...APPS.filter((a) => !installed || installed.has(a.slug)).flatMap((a) => (a.visibility ?? []).map((m) => ({ key: m.key, label: m.label, app: a.slug, switches: m.switches ?? [] }))),
    ...CORE_VISIBILITY];
}
/** N12: core's own modules (always offered): phone calls synced by the One Team app (a person always sees their own). */
const CORE_VISIBILITY = [{ key: 'calls', label: 'Phone calls from the One Team app (their own, their team\'s, everyone below them, or all)', app: 'core', switches: [] as { key: string; label: string }[] }];
