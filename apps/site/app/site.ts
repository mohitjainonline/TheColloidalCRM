/**
 * Everything the public website says about the company, in one place. Fill in the [bracketed] values before the site goes
 * live on thecolloidal.com: Meta (WhatsApp), Razorpay and the DPDP Act all expect real contact details.
 */
export const SITE = {
  product: 'One',
  byline: 'by The Colloidal',
  company: 'The Colloidal',                        // the business behind the product; use the registered name as on GST if it differs
  address: '[Registered address, city, state, PIN]',
  email: '[support email]',
  phone: '[support phone, +91 ...]',
  grievanceOfficer: '[Name of the Grievance Officer]',
  grievanceEmail: '[grievance email]',
  jurisdictionCity: '[city]',                     // courts for disputes (Terms)
  appUrl: 'https://crm.thecolloidal.com',          // where people sign up and log in
  hosting: 'Hetzner Online GmbH (data centre in Helsinki, Finland)',
  updated: '28 November 2026'
};

export const APPS = [
  { icon: '👥', name: 'Customers', text: 'Every business you sell to: groups, contacts, addresses, credit limits and notes.' },
  { icon: '🏷️', name: 'Products', text: 'Your catalogue with GST rates, price lists and special prices for each customer or group.' },
  { icon: '🧾', name: 'Orders', text: 'Orders priced automatically for each customer, with approvals over the credit limit and a full status history.' },
  { icon: '💰', name: 'Invoices & ledger', text: 'GST invoices as PDF, payments recorded against invoices, and what every customer owes.' },
  { icon: '📦', name: 'Inventory', text: 'Stock for every product; orders reserve stock and you are warned before you oversell.' },
  { icon: '💬', name: 'WhatsApp Business', text: 'Customers message your own WhatsApp number and can place orders by chat. You reply from the CRM.' },
  { icon: '💳', name: 'Online payments', text: 'Payment links for any invoice through your own Razorpay account; payments are recorded automatically.' },
  { icon: '✨', name: 'AI assistant', text: 'Bring your own AI key. Ask "Sharma ka balance?" or turn a customer message into an order draft.' },
  { icon: '🔌', name: 'Connect other tools', text: 'Send orders, invoices and payments to Zapier, Make, n8n or your own systems.' }
];
