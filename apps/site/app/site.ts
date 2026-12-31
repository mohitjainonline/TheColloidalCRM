/**
 * Everything the public website says about the company and the product, in one place (contact details given by the owner,
 * 2026-12-03). Meta (WhatsApp), Razorpay and the DPDP Act all expect real contact details.
 *
 * Keep it TRUE: only what is live on one.thecolloidal.com is described as available. Built-but-not-live work goes in
 * COMING_SOON. When a feature goes live (or a price changes) update APPS / COMING_SOON here; every page, the sitemap and
 * the structured data (JSON-LD) are made from these lists. See docs/site-seo.md.
 */
export const SITE = {
  product: 'One',
  byline: 'by The Colloidal',
  company: 'The Colloidal',
  proprietor: 'Himani Jain',                       // The Colloidal is a sole proprietorship registered in her name (owner, 2026-12-29)                        // registered business name (confirmed by the owner, 2026-11-28)
  address: 'C-5 and 6, Vikas Enclave, Vikas Nagar, Uttam Nagar, New Delhi, Delhi 110059, India',
  email: 'info@thecolloidal.com',
  phone: '+91 88023 06776',
  grievanceOfficer: 'Mohit Jain',
  grievanceEmail: 'admin@thecolloidal.com',
  jurisdictionCity: 'Delhi',                     // courts for disputes (Terms)
  url: 'https://www.thecolloidal.com',             // this website (canonical address; thecolloidal.com redirects here)
  appUrl: 'https://one.thecolloidal.com',          // the CRM app (One): where people sign up and log in
  hosting: 'Hetzner Online GmbH (data centre in Helsinki, Finland)',
  updated: '29 December 2026'
};

/** Shown on every page that has no description of its own, and used for search results and link previews. */
export const DEFAULT_DESCRIPTION =
  'CRM, billing and inventory for Indian distributors and wholesalers: customer prices, GST invoices, free UPI collection and WhatsApp orders. Start free.';

export const GST_NOTE = 'Prices are per month, plus 18% GST. The App Store shows the current price before you pay.';

export interface SiteApp {
  slug: string; icon: string; name: string;
  /** one line, as in the App Store (registry.ts tagline) */
  tagline: string;
  /** a short paragraph for cards */
  text: string;
  /** price per month in ₹ excluding GST, and trial days: COPIED from apps/api/src/modules/marketplace/registry.ts */
  price: number; trialDays: number;
  /** what the app does today (live) */
  features: string[];
  /** live features that still wait for something outside One (e.g. Meta's approval) */
  rollingOut?: string[];
  /** apps it needs (added together in the App Store) */
  needs?: string[];
  guide?: string;
  /** search title + description for the app's own page */
  seoTitle: string; seoDescription: string;
}

/**
 * The apps in One's App Store (registry.ts, 2026-12-12). Each is a monthly subscription with a free trial.
 * The prices are the ones the App Store shows today; the owner may still change them (registry.ts calls them placeholders).
 */
export const APPS: SiteApp[] = [
  { slug: 'customers', icon: '👥', name: 'Customers', tagline: 'Everyone you sell to, in one place.', price: 199, trialDays: 14,
    text: 'Every business you sell to: groups, contacts, addresses, credit limits, payment terms and notes.',
    features: ['Kept where you choose: your own database on One, your own PostgreSQL, MySQL, SQL Server or MongoDB, or a Google Sheet; move it any time', 'Customer list with groups (for example Retail, Wholesale)', 'Contacts and addresses for each customer', 'Credit limit and payment terms per customer', 'Notes and consent records', 'Import from a CSV file'],
    seoTitle: 'Customer management for distributors and wholesalers',
    seoDescription: 'Keep every business you sell to in one place: groups, contacts, addresses, credit limits and payment terms. Part of One, the CRM for Indian B2B businesses.' },
  { slug: 'products', icon: '🏷️', name: 'Products', tagline: 'Your catalogue and your prices.', price: 199, trialDays: 14,
    text: 'Your catalogue with GST rates, price lists and special prices for each customer or group. Product photos stay in your own Google Drive.',
    features: ['Kept where you choose: your own database on One, your own PostgreSQL, MySQL, SQL Server or MongoDB, or a Google Sheet; move it any time', 'Products with GST rate and price', 'Price lists for customer groups', 'A special price for one customer', 'Every order picks the right price automatically', 'Product photos kept in your own Google Drive (One keeps no copy)'],
    seoTitle: 'Product catalogue and customer-wise price lists',
    seoDescription: 'Products with GST rates, price lists per customer group and special prices per customer, so every order is priced right. Photos stay in your own Google Drive.' },
  { slug: 'inventory', icon: '📦', name: 'Inventory', tagline: 'Orders, stock, GST invoices and payments.', price: 299, trialDays: 14, needs: ['Customers', 'Products'],
    text: 'Orders priced for each customer, GST invoices as PDF, payments, what every customer owes, and optional stock tracking.',
    features: ['Orders with each customer\'s own prices and GST worked out for you', 'Approval when an order goes over the customer\'s credit limit', 'GST invoices as PDF (CGST and SGST, or IGST)', 'Record payments against invoices; customer ledger and outstanding', 'Optional stock: orders reserve stock so you never oversell', 'Credit notes against an invoice, with GST reversed', 'GST e-invoice ready: official JSON for the free government portal, IRN and QR code on your invoice, e-way bill details (direct IRN from One: coming soon)', 'Export to Tally: invoices, credit notes and payments as Tally XML with GST ledgers, stock items and customer ledgers (automatic Tally sync: coming soon)'],
    seoTitle: 'Billing and inventory software with GST invoices',
    seoDescription: 'Take orders with the right prices, make GST invoices (PDF), record payments, see outstanding balances and track stock. Billing and inventory for Indian wholesalers.' },
  { slug: 'online-payments', icon: '💳', name: 'Online payments', tagline: 'Send payment links. Get paid faster.', price: 199, trialDays: 14, needs: ['Inventory'], guide: 'online-payments',
    text: 'Free UPI collection straight to your own UPI ID (QR, pay page, WhatsApp), or Razorpay payment links recorded automatically.',
    features: ['Free UPI to your own UPI ID: no fee, money comes straight to you', 'Up to 10 UPI IDs; choose which one each request is paid into', 'Pay page with QR code and a "Pay using UPI" button (GPay, PhonePe, Paytm)', 'Send the link or QR on WhatsApp', 'Customer sends the UTR; you check it and approve, then the invoice is paid', 'Optional: Razorpay payment links, recorded automatically'],
    seoTitle: 'UPI payment collection for invoices: free, to your own UPI ID',
    seoDescription: 'Collect invoice payments by UPI straight into your own UPI ID with a QR and pay page, no fee. Check the UTR and mark the invoice paid. Razorpay links optional.' },
  { slug: 'whatsapp', icon: '💬', name: 'WhatsApp Business', tagline: 'Take orders and chat on WhatsApp.', price: 499, trialDays: 14, needs: ['Inventory'], guide: 'whatsapp',
    text: 'Customers message your own WhatsApp Business number and place orders by chat; your team replies from One and sends approved templates (English and Hindi).',
    features: ['Your own WhatsApp Business number on Meta\'s official WhatsApp Business Platform', 'Known customers see their own prices and order by chat', 'Your team replies from the WhatsApp chats page, with live updates and notifications', 'Message templates: make them in One, send them to Meta for approval in one click; 7 ready-made templates in English and Hindi (order confirmed, dispatched, invoice with UPI pay link, payment reminder, payment received, back in stock, new product)', 'Send an approved template any time (even after WhatsApp\'s 24-hour window) from a chat, a customer, an order or an invoice; names, amounts and the pay link are filled in for you', 'A payment\'s UTR sent in chat goes straight to the UPI check'],
    rollingOut: ['One-click "Connect with Facebook" for every business: built, waiting for Meta\'s approval of our app.', 'WhatsApp catalog: your products with photos (from your own Google Drive) in WhatsApp; a cart sent from the catalog becomes an order. Waiting for Meta\'s approval of our app before every business can use it.'],
    seoTitle: 'WhatsApp order management on your own business number',
    seoDescription: 'Let customers order on WhatsApp from your own business number, with prices, stock and credit limits checked. Official WhatsApp Business Platform: chats, message templates in English and Hindi.' },
  { slug: 'ai-assistant', icon: '✨', name: 'AI assistant', tagline: 'Ask in plain words. Turn messages into orders.', price: 299, trialDays: 14, guide: 'ai-assistant',
    text: 'Connect your own AI account with one button. Ask "Sharma ka balance?" or turn a customer message into an order draft you approve.',
    features: ['Free to start: Google Gemini\'s free key (no card, one paste) or free AI models through OpenRouter (one button, 50 questions a day)', '"Connect with OpenRouter": sign in at OpenRouter and press Allow, nothing to copy or type; Claude, Gemini and OpenAI models in one account', 'Or use your own OpenAI, Claude (Anthropic), Gemini or Azure OpenAI key; the AI company bills you, we add nothing', 'Ask questions in plain words: balances, order status, overdue invoices', 'Paste a customer message and get an order draft to check and confirm', 'Nothing happens until you confirm; the AI never sees your records for questions', 'AI operator: tell One what to do in Hindi, Hinglish or English (orders, reminders, products); money and bulk messages always wait for your Yes', 'Use One from Claude or ChatGPT: add the One connector, sign in and press Allow'],
    seoTitle: 'AI assistant for orders and balances, with your own AI account',
    seoDescription: 'Ask "Sharma ka balance?" in plain words or turn a WhatsApp message into an order draft. Connect your own AI with one button (OpenRouter) or a key; nothing happens until you confirm.' },
  { slug: 'workflow', icon: '⚙️', name: 'Workflow', tagline: 'When this happens, do that — automatically.', price: 199, trialDays: 14, guide: 'workflow',
    text: 'Automate the routine: when a WhatsApp message, lead, order, invoice, payment or ticket comes in, One checks your conditions and sends the message, creates the task or tells the right person.',
    features: ['Triggers: WhatsApp message, new lead or stage change, order created or updated, invoice due or overdue, payment received, ticket opened or solved, a daily or weekly time', 'Conditions: words in the message, customer group, lead stage, source or your own fields, amount, time and day', 'Actions: WhatsApp text or template, email, AI reply (your own AI key), create or update a lead or ticket, assign, notify, webhook, wait', 'Ready-made recipes: ask for a rating after delivery, payment reminders, welcome new leads, send the price list when asked', 'Safe: test without sending, limits per hour and per customer, loop protection, a log of every run'],
    rollingOut: ['Drag-and-drop builder and email templates inside workflows: later.'],
    seoTitle: 'WhatsApp and business automation for small businesses',
    seoDescription: 'Automate payment reminders, rating requests, lead follow-ups and WhatsApp replies with simple when-this-then-that workflows. Works without AI; AI replies with your own key.' },
  { slug: 'helpdesk', icon: '🎫', name: 'Helpdesk', tagline: 'Customer complaints sorted, on time, with feedback.', price: 199, trialDays: 14, needs: ['Customers'], guide: 'helpdesk',
    text: 'Every complaint or question from your customers as a ticket: from WhatsApp, email, your website or a call; given to the right person, answered on time and closed with a rating.',
    features: ['Tickets from WhatsApp (button or a keyword like "complaint"), email, a website form or by hand, linked to the customer, order or invoice', 'Categories with response and resolve times; late tickets flagged and escalated to the manager', 'Reply by WhatsApp, email or a call from the ticket page; team notes; AI drafts', 'Rating on WhatsApp after a ticket is solved or an order is delivered; a bad rating opens a new ticket', 'Dashboard: open, late, on-time %, ratings and an AI summary of what customers complain about', 'Each person sees the tickets their role allows'],
    rollingOut: ['Customer portal (customers log in to see their tickets): later.', 'Returns and credit notes from a ticket: later (today in Inventory by hand).'],
    seoTitle: 'Helpdesk and complaint management on WhatsApp and email',
    seoDescription: 'Turn WhatsApp messages, emails and calls into tickets, answer on time with SLAs and collect ratings on WhatsApp. Helpdesk for Indian businesses.' },
  { slug: 'leads', icon: '🎯', name: 'Leads', tagline: 'Every enquiry, from every source, followed up.', price: 299, trialDays: 14, needs: ['Customers'], guide: 'leads',
    text: 'All your enquiries in one place: IndiaMART (real time), Google Ads lead forms, missed calls, enquiry emails from portals, your website, WhatsApp, CSV and any tool by webhook; given to the right person and followed up until they buy.',
    features: ['Call, WhatsApp and email from the lead\'s page; every call, chat and mail on one timeline', 'Call from your own phone and log how it went; click-to-call through Exotel (your number stays hidden)', 'Sources: IndiaMART real-time, Google Ads lead forms, missed calls (Exotel, MyOperator, Knowlarity, Servetel), JustDial, Typeform, enquiry emails from IndiaMART, JustDial, 99acres, MagicBricks, Housing.com and more', 'Your own pipeline stages (list and board); a lost lead asks why', 'Same phone or email again: no duplicate, the old lead shows "came again"', 'Rules give each lead to a team or people: in turn, or to whoever has fewest', 'Follow-up reminders; a missed follow-up goes up to the manager', 'Your own lead fields and a web form for your website (spam-protected)', 'Lead sources: webhook link, CSV, WhatsApp unknown numbers, email, IndiaMART (your own key)', 'Won: becomes a customer in one click', 'AI on your own key: lead summary, next step, follow-up draft, hot / warm / cold', 'Each person sees their own leads, a team lead their team, managers everyone (you decide)'],
    rollingOut: ['Facebook and Instagram lead ads: built, waiting for Meta\'s approval of our app.', 'TradeIndia, Sulekha, LinkedIn and property portals: connect today through the webhook link or their enquiry emails; direct connectors later.', 'Call recordings and logs synced from your Android phone: later.'],
    seoTitle: 'Lead management for Indian businesses: IndiaMART, website, WhatsApp',
    seoDescription: 'Collect enquiries from IndiaMART, Google Ads, missed calls, portal emails, your website and WhatsApp; assign them automatically, call, WhatsApp and email from one page and follow up until they buy.' },
  { slug: 'marketing', icon: '📣', name: 'Marketing', tagline: 'Campaigns on WhatsApp and email, to the right customers and leads.', price: 299, trialDays: 14, needs: ['Customers'], guide: 'marketing',
    text: 'Pick the right people (customers or leads) with simple rules, send a WhatsApp or email campaign, and see how many orders and won leads it brought. AI on your own key writes the text.',
    features: ['Segments of customers (group, salesperson, team, days since last order, orders, total bought, amount due, product or category bought) or of leads (stage, source, product, city, score, days since last contact, your own fields), with a live count', 'WhatsApp campaigns with your approved templates; offers only to customers who have written to you, never to anyone who said STOP', 'Email campaigns from your business mailbox, with an unsubscribe link in every mail; unsubscribed people never get another one', 'Send now or later, at a steady pace; big campaigns wait for the owner\'s or admin\'s approval', 'Results: orders and money from the people reached, leads won or moved on; A/B test two texts', 'AI on your own key: WhatsApp template drafts (Hindi, English, Hinglish) sent to Meta for approval, email drafts, a segment from plain words, festival ideas (India calendar), Facebook / Instagram captions, a summary of the replies', 'Everyone sees only the customers and leads they are allowed to see'],
    rollingOut: ['An offer code is text in the message for now; it does not change prices in an order yet.', 'Automatic messages (thank-you after an order, a reminder after X days without an order) and SMS: later.'],
    seoTitle: 'WhatsApp and email marketing for distributors and wholesalers',
    seoDescription: 'Send WhatsApp and email campaigns to the right customers and leads, with consent and unsubscribe built in, and see the orders they bring. AI writes the text in Hindi or English.' },
  { slug: 'email', icon: '✉️', name: 'Email', tagline: 'Your business mailbox in One, with AI replies.', price: 199, trialDays: 14, needs: ['Customers'], guide: 'email',
    text: 'Connect your business mailbox (Gmail, Google Workspace, Zoho, Outlook, Hostinger, GoDaddy or any other) and read, reply and send from One, next to your customers.',
    features: ['Inbox, folders, threads, search, attachments; mail stays on your mail server (One keeps only the list)', 'Reply, reply all, forward, Cc/Bcc, signature, send later', 'Mail is linked to the customer by email address; a Mail button on each customer', 'Templates with your customer\'s name, invoice, amount due and UPI pay link filled in', 'AI on your own key: reply draft in English, Hindi or Hinglish, summary, order draft from a mail, template writing', 'The owner sees the whole mailbox; each person the mail of their own customers', 'Safe display: scripts removed, outside images off until you allow them'],
    rollingOut: ['One-click Gmail / Outlook connect: later; today you connect with an app password (the guide shows how).'],
    seoTitle: 'Business email inside your CRM, with AI replies',
    seoDescription: 'Read and reply to your business mail next to your customers, with templates that fill in invoices and UPI pay links, and AI reply drafts on your own key.' },
  { slug: 'field-sales', icon: '🛵', name: 'Field sales', tagline: 'Beats, shop visits, orders and collections from the salesman\'s phone.', price: 299, trialDays: 14, needs: ['Customers', 'Inventory'], guide: 'fieldsales',
    text: 'Plan beats for your salesmen. They start the day, check in at each shop with their location, take orders at the shop\'s own prices and collect payments; you see it all live.',
    features: ['Beats: shops in visiting order for each salesman and day', 'Attendance: start and end of day with location', 'Check in at a shop with location; far-away check-ins are flagged', 'Take an order at the customer\'s own prices, collect cash, UPI or cheque', 'Monthly targets, today\'s achievement and a leaderboard', 'Manager view with map links (OpenStreetMap, no extra cost), missed visits and CSV reports', 'Coming soon: photo at check-in, offline use'],
    seoTitle: 'Field sales app for distributors: beats, visits, orders',
    seoDescription: 'Salesman beat planning, shop check-in with location, orders at customer prices, payment collection, targets and live manager view. Field force app for Indian distributors.' },
  { slug: 'accounts', icon: '📒', name: 'Accounts', tagline: 'Books, GST returns and reports, from your invoices automatically.', price: 399, trialDays: 14, guide: 'accounts',
    text: 'Double-entry books that fill themselves from your invoices, credit notes and payments. Add expenses and vendor bills; get P&L, balance sheet, GSTR-1 and GSTR-3B.',
    features: ['Indian chart of accounts with GST ledgers; financial year April to March', 'Journal entries made automatically from invoices, credit notes and payments', 'Expenses and vendor bills with GST input credit; vendor payments and ageing', 'Cash and bank books, journals; corrections by reversal; month lock', 'Trial balance, profit and loss, balance sheet, ledger statements', 'GSTR-1 file for the GST offline tool and a GSTR-3B summary (check with your CA before filing)', 'Tally XML export and a read-only role for your CA'],
    seoTitle: 'Accounting software with GSTR-1 and Tally export',
    seoDescription: 'Automatic double-entry books from your GST invoices and payments, expenses with input credit, P&L, balance sheet, GSTR-1 and GSTR-3B, Tally export. For Indian small businesses.' },
  { slug: 'connect-other-tools', icon: '🔌', name: 'Connect other tools', tagline: 'Send events to Zapier, Make, n8n or your own server.', price: 199, trialDays: 14, guide: 'connect-other-tools',
    text: 'Send orders, invoices, payments, customers and products to Zapier, Make, n8n or your own systems.',
    features: ['Signed webhooks to any web address', 'Events: orders, invoices, payments, customers, products', 'Works with Zapier, Make and n8n (and from there Google Sheets, Zoho, Tally, Slack and more)', 'Delivery log with retries'],
    seoTitle: 'Webhooks to Zapier, Make and n8n',
    seoDescription: 'Send orders, invoices, payments, customers and products from One to Zapier, Make, n8n or your own server as signed webhooks.' }
];

/** Where the data is kept: not an app, a choice for every app (docs/guides/your-database.md, google-sheets.md). */
export const DATA_CHOICES = [
  { icon: '🔒', name: 'Kept for you', text: 'By default each app keeps its data in a private database on our server, separate from every other business.' },
  { icon: '🗄️', name: 'Your own database', text: 'Or an app keeps its data in your own PostgreSQL, MySQL 8, SQL Server or MongoDB database: one choice for the whole business, or per app.' },
  { icon: '📊', name: 'Google Sheet', text: 'Small shops can keep an app\'s data in a Google Sheet in their own Google Drive.' },
  { icon: '🔁', name: 'Move any time', text: 'Move all your data to another database, or back to us, later; every row is checked before the switch.' }
];

/** Built (or being built) but NOT live yet: never described as available. Remove from here when it goes live. */
export const COMING_SOON = [
  { icon: '☁️', name: 'Hosted database add-on', text: 'A PostgreSQL database we run for you, with backups and export.' }
];

export const FAQ: [string, string][] = [
  ['What is One?', 'One is a CRM for Indian distributors, wholesalers and manufacturers: customers and their prices, orders, GST invoices, payments, stock and WhatsApp ordering, in one place. You start with a free, empty workspace and add only the apps you need.'],
  ['What does it cost?', 'The workspace is free. Each app is a monthly subscription (₹199 to ₹499 a month plus GST) and starts with a 14-day free trial. No card is needed to start.'],
  ['Can my staff use One?', 'Yes, in every workspace at no extra cost. Add each person with a role (for example Salesperson or Accounts) that decides what they can see and do; make your own roles too. Staff with email get an invite link; staff without email log in with an employee code and PIN. One account can run several businesses, and a team member can work in more than one of your businesses. Set who reports to whom and put people in teams (for example by product or area); for each role you choose what it sees: only their own customers and orders, their team\'s, everyone below them, or all. Removing someone only switches them off: their history stays.'],
  ['Where is my data kept?', 'By default in a private database on our server (Hetzner, Helsinki), separate from every other business. You can instead keep your data in your own PostgreSQL, MySQL, SQL Server or MongoDB database, or in a Google Sheet in your own Drive. Product photos stay in your own Google Drive. You can export or move your data at any time.'],
  ['Is it the official WhatsApp API?', 'Yes. One uses Meta\'s WhatsApp Business Platform (Cloud API) with your own WhatsApp Business number. Meta bills you directly for WhatsApp conversations.'],
  ['Does UPI collection cost anything?', 'No fee from us or a payment gateway: customers pay straight into your own UPI ID. You confirm each payment by its UTR. If you want payments confirmed automatically, connect your own Razorpay account (Razorpay charges its own fee).'],
  ['Do I need my own AI key?', 'Yes, the AI assistant uses your own AI account (OpenAI, Claude, Gemini or Azure). The AI company bills you directly and we add nothing.'],
  ['Kya ye Hindi / Hinglish samajhta hai?', 'Haan. AI assistant se aap "Sharma ka balance?" jaise sawaal pooch sakte hain, aur customer ka WhatsApp message ("2 blue widget aur 5 steel bolt") seedha order draft ban jaata hai.'],
  ['Can I cancel?', 'Yes, any time from the App Store. A paid app keeps working until the end of the month you paid for, and your data is never deleted when you cancel.']
];
